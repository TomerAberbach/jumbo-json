import { Byte, SimpleEscapeSequence, StringBytes } from './constants.ts';
import { ParserContext } from './context.ts';
import { decodeUtf8Slice } from './decode.ts';
import { ParseError } from './error.ts';
import { ParserState } from './types.ts';

const readUInt32LE = (buf: Uint8Array, index: number): number =>
  (buf[index]! |
    (buf[index + 1]! << 8) |
    (buf[index + 2]! << 16) |
    (buf[index + 3]! << 24)) >>>
  0;

const asciiSlice = decodeUtf8Slice;

/**
 * Returns the index of the first byte that wasn't consumed
 * @param ctx Current parser state
 * @param buf Buffer to read from
 * @param end Length of the buffer or subset of buffer to be read
 */
export function tokenize(
  ctx: ParserContext,
  buf: Uint8Array,
  end: number,
  isLastChunk: boolean = false,
): number {
  // Numbers end implicitly at EOF. When the final tokenize call arrives with
  // an empty buffer, the while loop below won't run, so we finalize here
  if (isLastChunk && end === 0 && ctx.state === ParserState.Number) {
    const str = ctx.getNumberSoFar();
    if (!NUMBER_RE.test(str)) {
      throw ParseError.expected(ctx.numberOffset, 'valid number', str);
    }
    ctx.commit(Number(str));
    return 0;
  }

  ctx.runParser.startBuffer();

  let consumed = 0;
  while (consumed < end) {
    switch (ctx.state) {
      case ParserState.ExpectByteOrderMarkOrValue: {
        const length = byteOrderMarkPrefixLength(buf, end);
        const isTruncated = length === end && length < BYTE_ORDER_MARK.length;
        if (isTruncated && !isLastChunk) {
          return consumed;
        }
        if (length === BYTE_ORDER_MARK.length) {
          consumed += length;
        }
        ctx.state = ParserState.ExpectValue;
        continue;
      }

      case ParserState.Done: {
        consumed = ws(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }

        throw ParseError.expectedEndOfInput(ctx.chunkBaseOffset + consumed);
      }

      case ParserState.ExpectValueOrClose:
      case ParserState.ExpectValue: {
        consumed = ws(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }

        if (ctx.isInArray) {
          const runEnd = ctx.runParser.parse(ctx, buf, consumed, end);
          if (runEnd > consumed) {
            consumed = runEnd;
            continue;
          }
        }

        const char = buf[consumed]!;
        if (char === Byte.LowerN) {
          const next = parseNull(ctx, buf, consumed, end, isLastChunk);
          if (next === null) return consumed;
          consumed = next;
          ctx.commit(null);
          continue;
        } else if (char === Byte.LowerF) {
          const next = parseFalse(ctx, buf, consumed, end, isLastChunk);
          if (next === null) return consumed;
          consumed = next;
          ctx.commit(false);
          continue;
        } else if (char === Byte.LowerT) {
          const next = parseTrue(ctx, buf, consumed, end, isLastChunk);
          if (next === null) return consumed;
          consumed = next;
          ctx.commit(true);
          continue;
        } else if (char === Byte.Quote) {
          consumed += 1;
          ctx.startString();
          continue;
        } else if (char === Byte.LeftBracket) {
          ctx.startArray();
          consumed += 1;
          continue;
        } else if (
          char === Byte.RightBracket &&
          ctx.state === ParserState.ExpectValueOrClose
        ) {
          ctx.endArray();
          consumed += 1;
          continue;
        } else if (char === Byte.LeftBrace) {
          ctx.startObject();
          consumed += 1;
          continue;
        } else if (
          char === Byte.Minus ||
          (char >= Byte.Zero && char <= Byte.Nine)
        ) {
          ctx.startNumber(ctx.chunkBaseOffset + consumed);
          continue;
        }
        break;
      }

      case ParserState.ExpectKeyOrClose: {
        consumed = ws(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }
        const runEnd = ctx.runParser.parse(ctx, buf, consumed, end);
        if (runEnd > consumed) {
          consumed = runEnd;
          continue;
        }

        const char = buf[consumed]!;
        if (char === Byte.RightBrace) {
          ctx.endObject();
          consumed += 1;
        } else if (char === Byte.Quote) {
          consumed += 1;
          ctx.startObjectKey();
        } else {
          throw ParseError.expected(
            ctx.chunkBaseOffset + consumed,
            '"',
            characterAt(buf, consumed, end),
          );
        }
        continue;
      }

      case ParserState.ExpectKey: {
        consumed = ws(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }
        const runEnd = ctx.runParser.parse(ctx, buf, consumed, end);
        if (runEnd > consumed) {
          consumed = runEnd;
          continue;
        }

        const char = buf[consumed]!;
        if (char === Byte.Quote) {
          consumed += 1;
          ctx.startObjectKey();
        } else {
          throw ParseError.expected(
            ctx.chunkBaseOffset + consumed,
            '"',
            characterAt(buf, consumed, end),
          );
        }
        continue;
      }

      case ParserState.ExpectColon: {
        consumed = ws(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }
        const char = buf[consumed]!;
        if (char !== Byte.Colon) {
          throw ParseError.expected(
            ctx.chunkBaseOffset + consumed,
            ':',
            characterAt(buf, consumed, end),
          );
        }
        consumed += 1;
        ctx.state = ParserState.ExpectValue;
        continue;
      }

      case ParserState.ExpectCommaOrClose: {
        consumed = ws(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }

        const char = buf[consumed]!;
        if (char === Byte.Comma) {
          consumed += 1;
          ctx.state = ctx.isInArray
            ? ParserState.ExpectValue
            : ParserState.ExpectKey;
        } else if (ctx.isInArray) {
          if (char === Byte.RightBracket) {
            ctx.endArray();
            consumed += 1;
          } else {
            throw ParseError.expected(
              ctx.chunkBaseOffset + consumed,
              ']',
              characterAt(buf, consumed, end),
            );
          }
        } else if (ctx.isInObject) {
          if (char === Byte.RightBrace) {
            ctx.endObject();
            consumed += 1;
          } else {
            throw ParseError.expected(
              ctx.chunkBaseOffset + consumed,
              '}',
              characterAt(buf, consumed, end),
            );
          }
        } else {
          throw new Error('Unreachable');
        }
        continue;
      }

      case ParserState.Number: {
        let i = consumed;
        while (i < end && isNumberChar(buf[i]!)) {
          i++;
        }

        if (i < end || isLastChunk) {
          const str = ctx.getNumberSoFar() + asciiSlice(buf, consumed, i);
          if (!NUMBER_RE.test(str)) {
            throw ParseError.expected(ctx.numberOffset, 'valid number', str);
          }
          ctx.commit(Number(str));
          consumed = i;
        } else {
          ctx.addNumberChunk(asciiSlice(buf, consumed, i));
          return i;
        }
        continue;
      }

      case ParserState.String: {
        let chunkStart = consumed;
        let i = consumed;
        let stringClosed = false;
        for (; i < end; i++) {
          const char = buf[i]!;
          if (char === Byte.Backslash) {
            // Need at least one more byte to know the escape type
            if (i + 1 >= end) {
              if (i > chunkStart) {
                ctx.addStringChunk(decodeUtf8Slice(buf, chunkStart, i));
              }
              return i;
            }
            const nextChar = buf[i + 1]!;
            const simple = SimpleEscapeSequence[nextChar];
            if (simple !== undefined) {
              if (i > chunkStart) {
                ctx.addStringChunk(decodeUtf8Slice(buf, chunkStart, i));
              }
              ctx.addStringChunk(simple);
              i += 1;
              chunkStart = i + 1;
            } else if (nextChar === Byte.LowerU) {
              for (let j = i + 2; j < Math.min(i + 6, end); j++) {
                if (!isHexDigit(buf[j]!)) {
                  throw ParseError.expected(
                    ctx.chunkBaseOffset + j,
                    'hex digit',
                    characterAt(buf, j, end),
                  );
                }
              }
              // \uXXXX — need 6 bytes total (\, u, 4 hex digits)
              if (i + 6 > end) {
                if (i > chunkStart) {
                  ctx.addStringChunk(decodeUtf8Slice(buf, chunkStart, i));
                }
                return i;
              }
              const hex = asciiSlice(buf, i + 2, i + 6);
              if (i > chunkStart) {
                ctx.addStringChunk(decodeUtf8Slice(buf, chunkStart, i));
              }
              // Concatenating the two halves of a surrogate pair forms the pair
              ctx.addStringChunk(String.fromCharCode(parseInt(hex, 16)));
              i += 5;
              chunkStart = i + 1;
            } else {
              throw ParseError.expected(
                ctx.chunkBaseOffset + i + 1,
                'valid escape character',
                characterAt(buf, i + 1, end),
              );
            }
          } else if (char === Byte.Quote) {
            ctx.endString(buf, chunkStart, i);
            consumed = i + 1;
            stringClosed = true;
            break;
          } else if (char < 0x20) {
            throw ParseError.expected(
              ctx.chunkBaseOffset + i,
              'valid string character',
              characterAt(buf, i, end),
            );
          }
        }

        if (!stringClosed) {
          if (isLastChunk) {
            throw ParseError.unexpectedEndOfInput(ctx.chunkBaseOffset + i);
          }
          const charEnd = completeUtf8End(buf, chunkStart, i);
          if (charEnd > chunkStart) {
            ctx.addStringChunk(decodeUtf8Slice(buf, chunkStart, charEnd));
          }
          return charEnd;
        }
        continue;
      }
    }
    throw ParseError.expected(
      ctx.chunkBaseOffset + consumed,
      'valid JSON character',
      characterAt(buf, consumed, end),
    );
  }
  return consumed;
}

/**
 * Commits the leaf that the input ends in, if its value is already certain.
 * @param ctx Current parser state
 * @param buf Buffer of the bytes that {@link tokenize} left unconsumed
 * @param end Length of the buffer or subset of buffer to be read
 */
export const finishPartial = (
  ctx: ParserContext,
  buf: Uint8Array,
  end: number,
): void => {
  switch (ctx.state) {
    case ParserState.Number: {
      const str = ctx.getNumberSoFar();
      // A digit completes every incomplete number
      if (!NUMBER_RE.test(str) && !NUMBER_RE.test(`${str}0`)) {
        throw ParseError.expected(ctx.numberOffset, 'valid number', str);
      }
      break;
    }

    case ParserState.ExpectValue:
    case ParserState.ExpectValueOrClose: {
      if (end === 0) break;

      // In these states, only a literal is left unconsumed
      const str = decodeUtf8Slice(buf, 0, end);
      const [text, value] = LITERALS.find(([text]) => text[0] === str[0])!;
      if (!text.startsWith(str)) {
        throw ParseError.expected(ctx.chunkBaseOffset, text, str);
      }
      ctx.commit(value);
      break;
    }
  }
};

const LITERALS = [
  ['true', true],
  ['false', false],
  ['null', null],
] as const;

/**
 * Returns the new index or null if more bytes are needed.
 */
const parseTrue = (
  ctx: ParserContext,
  buf: Uint8Array,
  index: number,
  end: number,
  isLastChunk: boolean,
): number | null => {
  if (index + 4 > end) {
    if (isLastChunk)
      throw ParseError.unexpectedEndOfInput(ctx.chunkBaseOffset + index);
    return null;
  }
  if (readUInt32LE(buf, index) !== StringBytes.TrueLE) {
    throw ParseError.expected(
      ctx.chunkBaseOffset + index,
      'true',
      buf.subarray(index, index + 4),
    );
  }
  return index + 4;
};

/**
 * Returns the new index or null if more bytes are needed.
 */
const parseFalse = (
  ctx: ParserContext,
  buf: Uint8Array,
  index: number,
  end: number,
  isLastChunk: boolean,
): number | null => {
  if (index + 5 > end) {
    if (isLastChunk)
      throw ParseError.unexpectedEndOfInput(ctx.chunkBaseOffset + index);
    return null;
  }
  if (
    readUInt32LE(buf, index) !== StringBytes.FalsLE ||
    buf[index + 4] !== Byte.LowerE
  ) {
    throw ParseError.expected(
      ctx.chunkBaseOffset + index,
      'false',
      buf.subarray(index, index + 5),
    );
  }
  return index + 5;
};

/**
 * Returns the new index or null if more bytes are needed.
 */
const parseNull = (
  ctx: ParserContext,
  buf: Uint8Array,
  index: number,
  end: number,
  isLastChunk: boolean,
): number | null => {
  if (index + 4 > end) {
    if (isLastChunk)
      throw ParseError.unexpectedEndOfInput(ctx.chunkBaseOffset + index);
    return null;
  }
  if (readUInt32LE(buf, index) !== StringBytes.NullLE) {
    throw ParseError.expected(
      ctx.chunkBaseOffset + index,
      'null',
      buf.subarray(index, index + 4),
    );
  }
  return index + 4;
};

const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

const isNumberChar = (char: number): boolean =>
  (char >= Byte.Zero && char <= Byte.Nine) ||
  char === Byte.Dot ||
  char === Byte.LowerE ||
  char === Byte.UpperE ||
  char === Byte.Minus ||
  char === Byte.Plus;

const isHexDigit = (char: number): boolean =>
  (char >= Byte.Zero && char <= Byte.Nine) ||
  (char >= Byte.UpperA && char <= Byte.UpperF) ||
  (char >= Byte.LowerA && char <= Byte.LowerF);

const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf];

const byteOrderMarkPrefixLength = (buf: Uint8Array, end: number): number => {
  let length = 0;
  while (
    length < end &&
    length < BYTE_ORDER_MARK.length &&
    buf[length] === BYTE_ORDER_MARK[length]
  ) {
    length++;
  }
  return length;
};

/**
 * Returns `end`, or the start of the UTF-8 sequence that `end` truncates.
 */
const completeUtf8End = (
  buf: Uint8Array,
  start: number,
  end: number,
): number => {
  const earliestLead = Math.max(start, end - 3);
  for (let i = end - 1; i >= earliestLead; i--) {
    const byte = buf[i]!;
    if (isContinuationByte(byte)) continue;

    const sequenceLength =
      byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return i + sequenceLength > end ? i : end;
  }
  return end;
};

const characterAt = (buf: Uint8Array, start: number, end: number): string => {
  const maxCharEnd = Math.min(start + 4, end);
  let charEnd = start + 1;
  while (charEnd < maxCharEnd && isContinuationByte(buf[charEnd]!)) {
    charEnd++;
  }
  return decodeUtf8Slice(buf, start, charEnd);
};

const isContinuationByte = (byte: number): boolean =>
  byte >= 0x80 && byte < 0xc0;

const ws = (buf: Uint8Array, index: number, end: number): number => {
  while (index < end) {
    const char = buf[index];
    if (
      char !== Byte.Space &&
      char !== Byte.Tab &&
      char !== Byte.Newline &&
      char !== Byte.CarriageReturn
    ) {
      return index;
    }
    index += 1;
  }
  return index;
};
