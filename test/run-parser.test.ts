import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { JumboJSON } from '../src/index.ts';
import { corruptedJsonText } from './arbitraries.ts';
import { outcomeOf } from './outcome.ts';

const encoder = new TextEncoder();

const parseInChunks = (text: string, chunkSize: number): unknown => {
  const bytes = encoder.encode(text);
  return JumboJSON.parse(
    (function* () {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        yield bytes.subarray(i, i + chunkSize);
      }
    })(),
  );
};

// Long enough for the tokenizer to pass the values around it to JSON.parse.
const padding = JSON.stringify('x'.repeat(1100));

describe('runs', () => {
  for (const [name, container] of [
    ['array', fc.array(fc.jsonValue(), { size: 'large' })],
    ['object', fc.dictionary(fc.string(), fc.jsonValue(), { size: 'large' })],
  ] as const) {
    test(`large ${name} parses the same as JSON.parse at any chunk size`, () => {
      fc.assert(
        fc.property(
          container,
          fc.constantFrom(undefined, 2),
          fc.integer({ min: 1, max: 4096 }),
          (value, indent, chunkSize) => {
            const text = JSON.stringify(value, undefined, indent);

            const result = parseInChunks(text, chunkSize);

            assert.deepStrictEqual(result, JSON.parse(text));
          },
        ),
      );
    });
  }

  for (const [name, wrap] of [
    ['element', (text: string) => `[${text},${padding},${text}]`],
    ['member', (text: string) => `{"a":${text},"b":${padding},"c":${text}}`],
  ] as const) {
    test(`corrupted ${name} has the same outcome as JSON.parse`, () => {
      fc.assert(
        fc.property(corruptedJsonText, (corrupted) => {
          const text = wrap(corrupted);

          const outcome = outcomeOf(() => parseInChunks(text, Infinity));

          assert.deepStrictEqual(
            outcome,
            outcomeOf(() => JSON.parse(text)),
          );
        }),
        { numRuns: 1000 },
      );
    });
  }

  test('array larger than a run parses from a single chunk', () => {
    const text = JSON.stringify(
      Array.from({ length: 20_000 }, (_, id) => ({ id, name: `name ${id}` })),
    );

    const result = JumboJSON.parse(encoder.encode(text), {
      streamingThreshold: 0,
    });

    assert.deepStrictEqual(result, JSON.parse(text));
  });

  test('deeply nested containers with siblings at every level parse', () => {
    const depth = 1000;
    const text = `[${padding},`.repeat(depth) + '1' + ']'.repeat(depth);

    const result = parseInChunks(text, 64 * 1024);

    assert.equal(JSON.stringify(result), text);
  });

  test('__proto__ key is an own property', () => {
    const text = `{"a":${padding},"__proto__":{"polluted":true},"b":1}`;

    const result = parseInChunks(text, text.length);

    assert.equal(Object.getPrototypeOf(result), Object.prototype);
    assert.deepStrictEqual(
      Object.getOwnPropertyDescriptor(result, '__proto__')?.value,
      { polluted: true },
    );
  });

  test('last duplicate key wins across chunks', () => {
    const text = `{"a":1,"b":${padding},"a":2,"c":${padding},"a":3}`;

    const result = parseInChunks(text, 1130);

    assert.deepStrictEqual(result, JSON.parse(text));
  });

  for (const [name, text, offset] of [
    ['array element', `[${padding},nope,1]`, 1104],
    ['object key', `{"a":${padding},nope:1}`, 1108],
    ['closing bracket', `[${padding},1}`, 1105],
  ] as const) {
    test(`invalid ${name} throws with its byte offset`, () => {
      assert.throws(() => parseInChunks(text, text.length), { offset });
    });
  }
});
