import { constants } from 'node:buffer';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { JumboJSON } from '../src/index.ts';
import type { ParseOptions } from '../src/index.ts';
import { corruptedJsonText, jsonText } from './arbitraries.ts';
import {
  parseInChunks,
  parsePartialInChunks,
  strToIterable,
} from './chunks.ts';
import { outcomeOf } from './outcome.ts';

const encoder = new TextEncoder();

const strToStream = (
  text: string,
  chunkSize: number = 4,
): ReadableStream<Uint8Array> => {
  const encoded = encoder.encode(text);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= encoded.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoded.subarray(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
};

/** Decodes as the native path does, ignoring a byte order mark. */
const roundTripUtf8 = (text: string): string =>
  new TextDecoder().decode(encoder.encode(text));

const errorOffsetOf = (parse: () => unknown): number | undefined => {
  try {
    parse();
    return undefined;
  } catch (error) {
    return (error as { offset: number }).offset;
  }
};

/** Overwrites and yields the same buffer for every chunk. */
function* strToReusedBuffer(text: string): Iterable<Buffer> {
  const buffer = Buffer.alloc(4);
  for (const chunk of strToIterable(text, buffer.length)) {
    buffer.set(chunk);
    yield buffer.subarray(0, chunk.length);
  }
}

const strToReusedBufferStream = (text: string): ReadableStream<Uint8Array> => {
  const chunks = strToReusedBuffer(text)[Symbol.iterator]();
  return new ReadableStream(
    {
      pull: (controller) => {
        const { done, value } = chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
    },
    // Without a queue, the stream overwrites the buffer only on the next read
    { highWaterMark: 0 },
  );
};

const multiMethodTest = (
  testName: string,
  input: string | string[],
  testFn: (parse: () => Promise<unknown>, input: string) => Promise<unknown>,
) => {
  const inputs = typeof input === 'string' ? [input] : input;
  const makeName = (i: string) => {
    if (typeof input === 'string') return testName;
    return `${testName} (${i})`;
  };

  for (const i of inputs) {
    test(makeName(i), async () => {
      await testFn(async () => JumboJSON.parse(i), i);
      await testFn(
        async () => JumboJSON.parse(i, { streamingThreshold: 0 }),
        i,
      );
      await testFn(async () => JumboJSON.parse(encoder.encode(i)), i);
      await testFn(
        async () =>
          JumboJSON.parse(encoder.encode(i), { streamingThreshold: 0 }),
        i,
      );
      await testFn(async () => JumboJSON.parse([...strToIterable(i)]), i);
      await testFn(
        async () =>
          JumboJSON.parse([...strToIterable(i)], { streamingThreshold: 0 }),
        i,
      );
      await testFn(async () => JumboJSON.parse(strToIterable(i)), i);
      await testFn(() => JumboJSON.parseAsync(new Blob([i])), i);
      await testFn(
        () => JumboJSON.parseAsync(new Blob([i]), { streamingThreshold: 0 }),
        i,
      );
      await testFn(() => JumboJSON.parseAsync(strToStream(i)), i);
      await testFn(async () => parseInChunks(i), i);
    });
  }
};

describe('null', () => {
  multiMethodTest(
    'parses null',
    ['null', '  null', 'null  ', ' null '],
    async (parse) => {
      assert.equal(await parse(), null);
    },
  );

  multiMethodTest('truncated null throws', 'nul', async (parse) => {
    await assert.rejects(parse(), /Unexpected end of( JSON)? input/i);
  });
});

describe('booleans', () => {
  multiMethodTest(
    'true',
    ['true', ' true', 'true ', ' true '],
    async (parse) => {
      assert.equal(await parse(), true);
    },
  );

  multiMethodTest(
    'false',
    ['false', ' false', 'false ', ' false '],
    async (parse) => {
      assert.equal(await parse(), false);
    },
  );
});

describe('strings', () => {
  multiMethodTest(
    'basic strings',
    [
      JSON.stringify(''),
      JSON.stringify('a'),
      JSON.stringify(' a'),
      JSON.stringify('abcdef'),
      JSON.stringify('"'),
      JSON.stringify(' "'),
      JSON.stringify('" '),
      JSON.stringify(' " '),
      JSON.stringify('\n'),
    ],
    async (parse, input) => {
      const value = await parse();
      assert.equal(typeof value, 'string');
      assert.equal(JSON.stringify(value), input);
    },
  );

  multiMethodTest(
    'simple escape sequences',
    [
      JSON.stringify('"'),
      JSON.stringify('\\'),
      JSON.stringify('/'),
      JSON.stringify('\b'),
      JSON.stringify('\f'),
      JSON.stringify('\n'),
      JSON.stringify('\r'),
      JSON.stringify('\t'),
    ],
    async (parse, input) => {
      const value = await parse();
      assert.equal(typeof value, 'string');
      assert.equal(JSON.stringify(value), input);
    },
  );

  multiMethodTest(
    'multiple escape sequences',
    [
      JSON.stringify('\n\t\r'),
      JSON.stringify('\\"\\"\\"'),
      JSON.stringify('a\nb\tc'),
    ],
    async (parse, input) => {
      const value = await parse();
      assert.equal(typeof value, 'string');
      assert.equal(value, JSON.parse(input));
    },
  );

  multiMethodTest(
    'unicode escape sequences',
    [
      '"\\u0041"',
      '"\\u00e9"',
      '"\\u4e2d"',
      '"\\u0000"',
      '"\\uFFFF"',
      '"a\\u0041b"',
    ],
    async (parse, input) => {
      const value = await parse();
      assert.equal(typeof value, 'string');
      assert.equal(value, JSON.parse(input));
    },
  );

  multiMethodTest(
    'unicode surrogate pairs',
    ['"\\uD83D\\uDE00"', '"\\uD83C\\uDF08"'],
    async (parse, input) => {
      const value = await parse();
      assert.equal(typeof value, 'string');
      assert.equal(value, JSON.parse(input));
    },
  );

  multiMethodTest(
    'lone surrogates',
    [
      '"\\uD83D"',
      '["\\uD83D"]',
      '"\\uD83D\\n"',
      '"\\uD83D\\u0041"',
      '"\\uDE00"',
    ],
    async (parse, input) => {
      assert.deepEqual(await parse(), JSON.parse(input));
    },
  );

  test('unicode escape spanning chunk boundary', () => {
    for (let chunkSize = 1; chunkSize <= 7; chunkSize++) {
      const value = parseInChunks('"\\u0041"', chunkSize);
      assert.equal(value, 'A', `failed at chunkSize=${chunkSize}`);
    }
  });

  test('surrogate pair spanning chunk boundary', () => {
    for (let chunkSize = 1; chunkSize <= 11; chunkSize++) {
      const value = parseInChunks('"\\uD83D\\uDE00"', chunkSize);
      assert.equal(value, '😀', `failed at chunkSize=${chunkSize}`);
    }
  });

  for (const char of ['é', '日', '😀']) {
    for (const chunkSize of [1, 2, 3, 4]) {
      test(`${char} spanning ${chunkSize}-byte chunks is preserved`, () => {
        const value = parseInChunks(`"a${char}b"`, chunkSize);

        assert.equal(value, `a${char}b`);
      });
    }
  }

  multiMethodTest(
    'leading byte order mark in a string is preserved',
    '"\uFEFFa"',
    async (parse) => {
      assert.equal(await parse(), '\uFEFFa');
    },
  );

  multiMethodTest(
    'unescaped control character throws',
    ['"\x01"', '"\x09"', '"\x1f"'],
    async (parse) => {
      await assert.rejects(
        parse(),
        /valid string character|Bad control character/i,
      );
    },
  );

  multiMethodTest(
    'unterminated string throws',
    ['"hello', '"hello\\n'],
    async (parse) => {
      await assert.rejects(
        parse(),
        /Unexpected end of input|Unterminated string/i,
      );
    },
  );

  for (const [text, offset] of [
    ['"\\uG234"', 3],
    ['"\\u12G4"', 5],
    ['"\\u123G"', 6],
    ['"\\u12é"', 5],
    ['"\\u1"', 4],
    ['"\\uG"', 3],
  ] as const) {
    test(`invalid unicode escape in ${text} throws with its first invalid digit`, () => {
      assert.throws(() => parseInChunks(text), { offset });
    });
  }

  multiMethodTest('invalid escape sequence throws', '"\\q"', async (parse) => {
    await assert.rejects(
      parse(),
      /valid escape character|Bad escaped character/i,
    );
  });
});

describe('literals', () => {
  multiMethodTest(
    'cannot have multiple sequential literals',
    'true true',
    async (parse) => {
      await assert.rejects(
        parse(),
        /Expected input to end at byte|non-whitespace character after JSON/,
      );
    },
  );
});

describe('numbers', () => {
  multiMethodTest(
    'integers',
    ['0', '1', '-1', '123', '-456', '9007199254740991', '-9007199254740991'],
    async (parse, input) => {
      assert.equal(await parse(), JSON.parse(input));
    },
  );

  multiMethodTest(
    'floats',
    ['0.0', '0.5', '-1.5', '3.14159', '-0.001'],
    async (parse, input) => {
      assert.equal(await parse(), JSON.parse(input));
    },
  );

  multiMethodTest(
    'scientific notation',
    ['1e10', '1E10', '1e+10', '1e-10', '-1.5e+3', '2.5E-4'],
    async (parse, input) => {
      assert.equal(await parse(), JSON.parse(input));
    },
  );

  multiMethodTest('negative zero', ['-0', '-0.0'], async (parse) => {
    const value = await parse();
    assert.ok(Object.is(value, -0), 'expected -0');
  });

  test('number spanning chunk boundary', () => {
    for (let chunkSize = 1; chunkSize <= 6; chunkSize++) {
      const value = parseInChunks('123.45', chunkSize);
      assert.equal(value, 123.45, `failed at chunkSize=${chunkSize}`);
    }
  });

  for (const [text, offset] of [
    ['[12345.]', 1],
    ['12345.', 0],
  ] as const) {
    for (const chunkSize of [1, 3, 8]) {
      test(`invalid number in ${text} in ${chunkSize}-byte chunks throws with its start`, () => {
        assert.throws(() => parseInChunks(text, chunkSize), {
          offset,
        });
      });
    }
  }

  multiMethodTest('leading zero is invalid', ['01', '01.5'], async (parse) => {
    await assert.rejects(parse(), /valid number|Unexpected number in JSON/i);
  });

  multiMethodTest('leading dot is invalid', '.5', async (parse) => {
    await assert.rejects(parse(), /valid JSON/i);
  });

  multiMethodTest('trailing dot is invalid', ['1.', '-1.'], async (parse) => {
    await assert.rejects(parse(), /valid number|Unterminated fractional/i);
  });

  multiMethodTest(
    'bare exponent is invalid',
    ['1e', '1e+', '1e-'],
    async (parse) => {
      await assert.rejects(parse(), /valid number|Exponent part is missing/i);
    },
  );

  multiMethodTest('double minus is invalid', '--1', async (parse) => {
    await assert.rejects(parse(), /valid number|No number after minus/i);
  });
});

describe('objects', () => {
  multiMethodTest(
    'empty object',
    ['{}', '{ }', ' {}', '{} '],
    async (parse) => {
      const value = await parse();
      assert.deepEqual(value, {});
    },
  );

  multiMethodTest(
    'single key-value pair',
    ['{"a":1}', '{ "a" : 1 }', '{"key":"value"}'],
    async (parse, input) => {
      assert.deepEqual(await parse(), JSON.parse(input));
    },
  );

  multiMethodTest(
    'multiple key-value pairs',
    ['{"a":1,"b":2,"c":3}', '{"x":true,"y":false,"z":null}'],
    async (parse, input) => {
      assert.deepEqual(await parse(), JSON.parse(input));
    },
  );

  multiMethodTest(
    'nested objects',
    ['{"a":{"b":{"c":1}}}', '{"outer":{"inner":{}}}'],
    async (parse, input) => {
      assert.deepEqual(await parse(), JSON.parse(input));
    },
  );

  multiMethodTest(
    'mixed value types',
    ['{"s":"hello","n":42,"f":3.14,"b":true,"nil":null,"arr":[1,2]}'],
    async (parse, input) => {
      assert.deepEqual(await parse(), JSON.parse(input));
    },
  );

  multiMethodTest(
    'objects inside arrays',
    ['[{"a":1},{"b":2}]', '[{},[{}]]'],
    async (parse, input) => {
      assert.deepEqual(await parse(), JSON.parse(input));
    },
  );

  multiMethodTest(
    'escaped characters in keys',
    ['{"key\\nwith\\nnewlines":1}', '{"\\u0041":2}'],
    async (parse, input) => {
      assert.deepEqual(await parse(), JSON.parse(input));
    },
  );

  multiMethodTest('missing colon throws', '{"a" 1}', async (parse) => {
    await assert.rejects(parse(), /':'/);
  });

  multiMethodTest(
    'missing key quotes throws',
    ['{a:1}', '{1:2}'],
    async (parse) => {
      await assert.rejects(parse(), /'"'|property name/i);
    },
  );

  multiMethodTest('trailing comma throws', '{"a":1,}', async (parse) => {
    await assert.rejects(parse(), /'"'|property name/i);
  });

  multiMethodTest('missing closing brace throws', '{"a":1', async (parse) => {
    await assert.rejects(
      parse(),
      /Unexpected end of input|Expected ',' or '}'/i,
    );
  });

  multiMethodTest(
    'does not have prototype pollution',
    '{"__proto__":null}',
    async (parse) => {
      const value = await parse();

      assert.equal(Object.getPrototypeOf(value), Object.prototype);
    },
  );
});

describe('keys defined on Object.prototype', () => {
  for (const [name, descriptor] of [
    ['read-only property', { value: 0, writable: false }],
    ['setter', { set: () => {} }],
  ] as const) {
    test(`${name} is shadowed by an own property`, (t) => {
      t.after(() => Reflect.deleteProperty(Object.prototype, 'inherited'));
      Object.defineProperty(Object.prototype, 'inherited', {
        ...descriptor,
        configurable: true,
      });

      const value = JumboJSON.parse(encoder.encode('{"inherited":1}'), {
        streamingThreshold: 0,
      });

      assert.deepEqual(Object.entries(value as object), [['inherited', 1]]);
    });
  }
});

test('key is an own property when Object.prototype has a get property', (t) => {
  t.after(() => Reflect.deleteProperty(Object.prototype, 'get'));
  Object.assign(Object.prototype, { get: () => {} });

  const value = JumboJSON.parse(encoder.encode('{"get":1}'), {
    streamingThreshold: 0,
  });

  assert.deepEqual(Object.entries(value as object), [['get', 1]]);
});

describe('arrays', () => {
  multiMethodTest('empty array', ['[]', '[ ]', ' []', '[] '], async (parse) => {
    const value = await parse();
    if (!Array.isArray(value)) {
      throw new Error(`Expected array, found ${JSON.stringify(value)}`);
    }
    assert.equal(JSON.stringify(value), '[]');
  });

  multiMethodTest('single element array', '[ true ]', async (parse) => {
    const value = await parse();
    if (!Array.isArray(value)) {
      throw new Error(`Expected array, found ${JSON.stringify(value)}`);
    }
    assert.equal(JSON.stringify(value), '[true]');
  });

  multiMethodTest(
    'multi element array',
    '[ true, false, null ]',
    async (parse) => {
      const value = await parse();
      if (!Array.isArray(value)) {
        throw new Error(`Expected array, found ${JSON.stringify(value)}`);
      }
      assert.equal(JSON.stringify(value), '[true,false,null]');
    },
  );

  multiMethodTest(
    'nested arrays',
    '[ [true, [false, [null]] ] ]',
    async (parse) => {
      const value = await parse();
      if (!Array.isArray(value)) {
        throw new Error(`Expected array, found ${JSON.stringify(value)}`);
      }
      assert.equal(JSON.stringify(value), '[[true,[false,[null]]]]');
    },
  );

  multiMethodTest(
    'closing bracket in place of a value throws',
    ['[1,]', '[1, ]', '[[1,],2]', '{"a":]', '[{"a":]', ']'],
    async (parse) => {
      await assert.rejects(parse(), /valid JSON/i);
    },
  );
});

describe('errors', () => {
  multiMethodTest('are syntax errors', '[1,]', async (parse) => {
    await assert.rejects(parse(), SyntaxError);
  });
});

describe('unexpected non-ASCII characters', () => {
  for (const [text, char] of [
    ['é', 'é'],
    ['日', '日'],
    ['😀', '😀'],
    [' \uFEFF', '\uFEFF'],
    ['{é', 'é'],
    ['{"a":1,é', 'é'],
    ['{"a"é', 'é'],
    ['{"a":1é', 'é'],
    ['[1é', 'é'],
    ['"\\é"', 'é'],
    ['"\\u12é"', 'é'],
  ] as const) {
    test(`error for ${text} contains the whole character`, async () => {
      const stream = strToStream(text, 16);

      await assert.rejects(JumboJSON.parseAsync(stream), {
        message: new RegExp(`found '${char}'$`),
      });
    });
  }
});

test('error for a long run of invalid UTF-8 contains at most four bytes of it', () => {
  const bytes = new Uint8Array(1000).fill(0x80);

  assert.throws(() => JumboJSON.parse(bytes, { streamingThreshold: 0 }), {
    message: /found '\uFFFD{1,4}'$/,
  });
});

for (const text of ['"ab\\', '"ab\\u00', '[tru', '[1,']) {
  test(`incomplete document ${text} throws with the offset of its end`, () => {
    assert.throws(() => parseInChunks(text), { offset: text.length });
  });
}

describe('byte order mark', () => {
  for (const chunkSize of [1, 2, 3, 4]) {
    test(`at the start of a document in ${chunkSize}-byte chunks is ignored`, () => {
      const value = parseInChunks('\uFEFF[1]', chunkSize);

      assert.deepEqual(value, [1]);
    });
  }

  test('counts toward the offset of a later error', () => {
    assert.throws(() => parseInChunks('\uFEFF?'), {
      offset: 3,
    });
  });

  for (const text of ['\uFEFF', '\uFEFF\uFEFF1', ' \uFEFF1', '1\uFEFF']) {
    test(`document ${encodeURI(text)} throws`, () => {
      assert.throws(() => parseInChunks(text));
    });
  }

  for (const [bytes, offset] of [
    [[0xef], 1],
    [[0xef, 0xbb], 2],
    [[0xef, 0xbb, 0x31], 0],
  ] as const) {
    test(`incomplete as bytes ${bytes} throws`, () => {
      assert.throws(() => JumboJSON.parse([Uint8Array.from(bytes)].values()), {
        offset,
      });
    });
  }
});

describe('invalid stream', () => {
  // Long enough to be parsed before the stream ends
  const invalidChunk = encoder.encode('?'.padEnd(64 * 1024));

  for (const [name, parse] of [
    ['parseAsync', JumboJSON.parseAsync],
    ['parsePartialAsync', JumboJSON.parsePartialAsync],
  ] as const) {
    test(`${name} cancels the stream with the error`, async (t) => {
      const cancel = t.mock.fn();
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(invalidChunk),
        cancel,
      });

      const error = await parse(stream).catch((error: unknown) => error);

      assert.ok(error instanceof SyntaxError);
      assert.deepEqual(
        cancel.mock.calls.map((call) => call.arguments),
        [[error]],
      );
    });

    test(`${name} rejects with the parse error when cancelling fails`, async () => {
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(invalidChunk),
        cancel: () => Promise.reject(new Error('cancel failed')),
      });

      await assert.rejects(parse(stream), SyntaxError);
    });

    test(`${name} rejects without waiting for the stream to cancel`, async () => {
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(invalidChunk),
        cancel: () => new Promise(() => {}),
      });

      await assert.rejects(parse(stream), SyntaxError);
    });
  }
});

describe('joined chunks', () => {
  const text = JSON.stringify(
    Array.from({ length: 10_000 }, (_, id) => ({ id, name: `é ${id}` })),
  );

  for (const [source, parse, parsePartial] of [
    [
      'generator',
      async (text: string, chunkSize: number) =>
        JumboJSON.parse(strToIterable(text, chunkSize)),
      async (text: string, chunkSize: number) =>
        JumboJSON.parsePartial(strToIterable(text, chunkSize)),
    ],
    [
      'stream',
      (text: string, chunkSize: number) =>
        JumboJSON.parseAsync(strToStream(text, chunkSize)),
      (text: string, chunkSize: number) =>
        JumboJSON.parsePartialAsync(strToStream(text, chunkSize)),
    ],
  ] as const) {
    for (const chunkSize of [7, 1400, 40_000, 64 * 1024, Infinity]) {
      test(`large document from a ${source} in ${chunkSize}-byte chunks parses`, async () => {
        const value = await parse(text, chunkSize);

        assert.deepStrictEqual(value, JSON.parse(text));
      });

      test(`cut off document from a ${source} in ${chunkSize}-byte chunks partially parses`, async () => {
        const result = await parsePartial(text.slice(0, -1), chunkSize);

        assert.deepStrictEqual(result, {
          complete: false,
          value: JSON.parse(text),
          path: [],
        });
      });

      test(`error from a ${source} in ${chunkSize}-byte chunks has its offset`, async () => {
        await assert.rejects(parse(`${text}?`, chunkSize), {
          offset: Buffer.byteLength(text),
        });
      });
    }
  }
});

describe('reused buffer', () => {
  const text = '["abcdefghij\\nklmnop",123456789]';
  const expected = ['abcdefghij\nklmnop', 123456789];

  test('streams without corrupting values that span chunks', () => {
    const value = JumboJSON.parse(strToReusedBuffer(text));

    assert.deepEqual(value, expected);
  });

  test('with a size hint parses', () => {
    const value = JumboJSON.parse(strToReusedBuffer(text), {
      sizeHint: text.length,
    });

    assert.deepEqual(value, expected);
  });

  test('from a stream parses', async () => {
    const value = await JumboJSON.parseAsync(strToReusedBufferStream(text));

    assert.deepEqual(value, expected);
  });

  test('from a stream with a size hint parses', async () => {
    const stream = strToReusedBufferStream(text);

    const value = await JumboJSON.parseAsync(stream, {
      sizeHint: text.length,
    });

    assert.deepEqual(value, expected);
  });
});

test('array of chunks too large for one buffer is parsed chunk by chunk', () => {
  const invalidChunk = encoder.encode('?'.repeat(64 * 1024));
  const largeChunk = new Uint8Array(64 * 1024 * 1024);
  const chunks = Array<Uint8Array>(100_000).fill(largeChunk);

  assert.throws(() => JumboJSON.parse([invalidChunk, ...chunks]), SyntaxError);
});

describe('sizeHint', () => {
  test('generator at or below the streaming threshold parses', () => {
    const value = JumboJSON.parse(strToIterable('[1,2,3]'), { sizeHint: 7 });

    assert.deepEqual(value, [1, 2, 3]);
  });

  for (const sizeHint of [-1, 0]) {
    test(`of ${sizeHint} parses`, () => {
      const value = JumboJSON.parse(strToIterable('[1,2,3]'), { sizeHint });

      assert.deepEqual(value, [1, 2, 3]);
    });
  }

  test('above the maximum string length streams by default', () => {
    const sizeHint = constants.MAX_STRING_LENGTH + 1;
    const chunks = function* () {
      yield encoder.encode('?'.repeat(64 * 1024));
      assert.fail('read past the invalid chunk');
    };

    assert.throws(() => JumboJSON.parse(chunks(), { sizeHint }), { offset: 0 });
  });

  test('at or below the streaming threshold throws with the byte offset', () => {
    assert.throws(() => JumboJSON.parse(strToIterable('[?'), { sizeHint: 2 }), {
      offset: 1,
    });
  });

  test('below the size of bytes is ignored', () => {
    const options = { sizeHint: 0, streamingThreshold: 0 };

    // Only streaming errors have an offset
    assert.throws(() => JumboJSON.parse(encoder.encode('?'), options), {
      offset: 0,
    });
  });

  test('below the size of a generator streams past the streaming threshold', () => {
    const chunks = function* () {
      yield encoder.encode('?'.repeat(64 * 1024));
      assert.fail('read past the invalid chunk');
    };
    const options = { sizeHint: 1, streamingThreshold: 1024 };

    assert.throws(() => JumboJSON.parse(chunks(), options), { offset: 0 });
  });
});

describe('partial', () => {
  for (const [text, expected] of [
    ['', { complete: false, value: undefined, path: [] }],
    [' ', { complete: false, value: undefined, path: [] }],
    ['1', { complete: false, value: undefined, path: [] }],
    ['1 ', { complete: true, value: 1 }],
    ['-', { complete: false, value: undefined, path: [] }],
    ['"a', { complete: false, value: undefined, path: [] }],
    ['"a"', { complete: true, value: 'a' }],
    ['t', { complete: false, value: true, path: [] }],
    ['tru', { complete: false, value: true, path: [] }],
    ['true', { complete: true, value: true }],
    ['true ', { complete: true, value: true }],
    [' [] ', { complete: true, value: [] }],
    ['[]', { complete: true, value: [] }],
    ['[', { complete: false, value: [], path: [] }],
    ['[1', { complete: false, value: [], path: [] }],
    ['[1,2,3', { complete: false, value: [1, 2], path: [] }],
    ['[1,2,3,', { complete: false, value: [1, 2, 3], path: [] }],
    ['[1,2,3 ', { complete: false, value: [1, 2, 3], path: [] }],
    ['[1,2,3]', { complete: true, value: [1, 2, 3] }],
    ['[1.', { complete: false, value: [], path: [] }],
    ['[1e', { complete: false, value: [], path: [] }],
    ['[1e+', { complete: false, value: [], path: [] }],
    ['[0', { complete: false, value: [], path: [] }],
    ['["a', { complete: false, value: [], path: [] }],
    ['["a\\', { complete: false, value: [], path: [] }],
    ['["a\\u00', { complete: false, value: [], path: [] }],
    ['["a"', { complete: false, value: ['a'], path: [] }],
    ['[t', { complete: false, value: [true], path: [] }],
    ['[tru', { complete: false, value: [true], path: [] }],
    ['[true', { complete: false, value: [true], path: [] }],
    ['[f', { complete: false, value: [false], path: [] }],
    ['[fals', { complete: false, value: [false], path: [] }],
    ['[n', { complete: false, value: [null], path: [] }],
    ['[1,nul', { complete: false, value: [1, null], path: [] }],
    ['[[1,[2,', { complete: false, value: [[1, [2]]], path: [0, 1] }],
    ['{', { complete: false, value: {}, path: [] }],
    ['{"a', { complete: false, value: {}, path: [] }],
    ['{"a"', { complete: false, value: {}, path: [] }],
    ['{"a":', { complete: false, value: {}, path: [] }],
    ['{"a":1', { complete: false, value: {}, path: [] }],
    ['{"a":1,', { complete: false, value: { a: 1 }, path: [] }],
    ['{"a":1,"b', { complete: false, value: { a: 1 }, path: [] }],
    ['{"a":f', { complete: false, value: { a: false }, path: [] }],
    ['{"a":[', { complete: false, value: { a: [] }, path: ['a'] }],
    [
      '{"a":{"b":[{"c":"d',
      { complete: false, value: { a: { b: [{}] } }, path: ['a', 'b', 0] },
    ],
    ['{"a":1,"a":2', { complete: false, value: { a: 1 }, path: [] }],
    ['[{},', { complete: false, value: [{}], path: [] }],
    ['[{},{', { complete: false, value: [{}, {}], path: [1] }],
    ['[[],[]', { complete: false, value: [[], []], path: [] }],
    [
      '{"a":{},"b":{"c":[[1],[',
      {
        complete: false,
        value: { a: {}, b: { c: [[1], []] } },
        path: ['b', 'c', 1],
      },
    ],
    ['{"a":{"b"', { complete: false, value: { a: {} }, path: ['a'] }],
  ] as const) {
    test(`${text} parses to ${JSON.stringify(expected)}`, async () => {
      const results = [
        JumboJSON.parsePartial(text),
        JumboJSON.parsePartial(encoder.encode(text)),
        JumboJSON.parsePartial(strToIterable(text, 1)),
        await JumboJSON.parsePartialAsync(new Blob([text])),
        await JumboJSON.parsePartialAsync(strToStream(text, 1)),
        parsePartialInChunks(text, 1),
      ];

      assert.deepStrictEqual(results, Array(6).fill(expected));
    });
  }

  for (const [text, offset] of [
    ['[1,]', 3],
    ['[trx', 1],
    ['[t]', 1],
    ['[1,n,', 3],
    ['[01', 1],
    ['[1.e', 1],
    ['[--', 1],
    ['["\\q', 3],
    ['["\\uG', 4],
    ['{1', 1],
    ['{"a":1,}', 7],
    ['[]]', 2],
    ['1 2', 2],
  ] as const) {
    for (const chunkSize of [1, 16]) {
      test(`${text} in ${chunkSize}-byte chunks throws with its offset`, () => {
        assert.throws(() => parsePartialInChunks(text, chunkSize), {
          name: 'SyntaxError',
          offset,
        });
      });
    }
  }

  describe('native parsing', () => {
    const text = JSON.stringify(Array(40_000).fill('ab'));
    const bytes = encoder.encode(text);

    const isParsedNatively = async (
      t: TestContext,
      parsePartial: () => unknown,
    ): Promise<boolean> => {
      const parse = t.mock.method(JSON, 'parse');
      await parsePartial();
      return parse.mock.calls.some((call) => call.arguments[0] === text);
    };

    for (const [source, parsePartial] of [
      ['string', (options) => JumboJSON.parsePartial(text, options)],
      ['Uint8Array', (options) => JumboJSON.parsePartial(bytes, options)],
      ['array', (options) => JumboJSON.parsePartial([bytes], options)],
      [
        'iterable',
        (options) => JumboJSON.parsePartial(strToIterable(text, 1000), options),
      ],
      [
        'Blob',
        (options) => JumboJSON.parsePartialAsync(new Blob([text]), options),
      ],
      [
        'stream',
        (options) =>
          JumboJSON.parsePartialAsync(strToStream(text, 1000), options),
      ],
    ] as [string, (options: ParseOptions) => unknown][]) {
      for (const [streamingThreshold, expected] of [
        [bytes.length, true],
        [bytes.length - 1, false],
      ] as const) {
        test(`${source} of ${bytes.length} bytes with a threshold of ${streamingThreshold} is ${expected ? '' : 'not '}parsed natively`, async (t) => {
          const options = { sizeHint: bytes.length, streamingThreshold };

          const isNative = await isParsedNatively(t, () =>
            parsePartial(options),
          );

          assert.equal(isNative, expected);
        });
      }
    }

    test('short iterable over the threshold is not parsed natively', async (t) => {
      const parse = t.mock.method(JSON, 'parse');

      JumboJSON.parsePartial(strToIterable('["a"]'), { streamingThreshold: 0 });

      assert.equal(parse.mock.callCount(), 0);
    });
  });

  test('multi-byte character cut off at the end of the input is dropped', () => {
    const bytes = encoder.encode('["a","😀').subarray(0, -2);

    const { value } = JumboJSON.parsePartial(bytes);

    assert.deepStrictEqual(value, ['a']);
  });

  test('byte order mark cut off at the end of the input has no value', () => {
    const { value } = JumboJSON.parsePartial(Uint8Array.of(0xef, 0xbb));

    assert.equal(value, undefined);
  });

  test('string input that starts with a byte order mark throws', () => {
    assert.throws(() => JumboJSON.parsePartial('\uFEFF[1'), SyntaxError);
  });

  test('lone surrogate in a string input is preserved', () => {
    const { value } = JumboJSON.parsePartial('["\\\\\uD83D","a');

    assert.deepStrictEqual(value, ['\\\uD83D']);
  });

  test('lone surrogate after a backslash in a string input throws', () => {
    assert.throws(() => JumboJSON.parsePartial('["\\\uD83D"'), SyntaxError);
  });
});

describe('properties', () => {
  const chunkSize = fc.integer({ min: 1, max: 32 });

  test('terminated document partially parses to the same value as JSON.parse', () => {
    fc.assert(
      fc.property(jsonText, chunkSize, (text, chunkSize) => {
        const result = parsePartialInChunks(`${text} `, chunkSize);

        assert.deepStrictEqual(result, {
          complete: true,
          value: JSON.parse(text),
        });
      }),
      { numRuns: 1000 },
    );
  });

  test('every prefix of a document partially parses the same at any chunk size', () => {
    fc.assert(
      fc.property(jsonText, fc.nat(), chunkSize, (text, length, chunkSize) => {
        const prefix = text.slice(0, length % (text.length + 1));

        const result = parsePartialInChunks(prefix, chunkSize);

        assert.deepStrictEqual(
          result,
          JumboJSON.parsePartial(encoder.encode(prefix)),
        );
      }),
      { numRuns: 1000 },
    );
  });

  test('valid document streams to the same value as JSON.parse', () => {
    fc.assert(
      fc.property(jsonText, chunkSize, (text, chunkSize) => {
        const value = parseInChunks(text, chunkSize);

        assert.deepStrictEqual(value, JSON.parse(text));
      }),
      { numRuns: 1000 },
    );
  });

  test('corrupted document streams to the same outcome as JSON.parse', () => {
    fc.assert(
      fc.property(corruptedJsonText, chunkSize, (text, chunkSize) => {
        const outcome = outcomeOf(() => parseInChunks(text, chunkSize));

        assert.deepStrictEqual(
          outcome,
          outcomeOf(() => JSON.parse(roundTripUtf8(text))),
        );
      }),
      { numRuns: 1000 },
    );
  });

  test('error offset is the same at any chunk size', () => {
    fc.assert(
      fc.property(corruptedJsonText, chunkSize, (text, chunkSize) => {
        const offset = errorOffsetOf(() => parseInChunks(text, chunkSize));

        assert.equal(
          offset,
          errorOffsetOf(() => parseInChunks(text, Infinity)),
        );
      }),
      { numRuns: 1000 },
    );
  });
});
