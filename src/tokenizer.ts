import { Byte, Literals, SimpleEscapeSequence } from './constants.ts';
import type { Literal } from './constants.ts';
import { ParserContext } from './context.ts';
import { characterAt, completeUtf8End, decodeUtf8Slice } from './decode.ts';
import { ParseError } from './error.ts';
import { RunParser } from './run-parser.ts';
import { ParserState } from './types.ts';
import type { PartialResult } from './types.ts';
import { skipWhitespace } from './whitespace.ts';

const asciiSlice = decodeUtf8Slice;

/** Parses a JSON document from consecutive buffers of its bytes. */
export class Tokenizer {
  private readonly ctx = new ParserContext();
  private readonly runParser = new RunParser();

  constructor({ allowByteOrderMark }: { allowByteOrderMark: boolean }) {
    if (!allowByteOrderMark) {
      this.ctx.state = ParserState.ExpectValue;
    }
  }

  /** The number of bytes consumed from every buffer. */
  get offset(): number {
    return this.ctx.chunkBaseOffset;
  }

  /**
   * Parses the bytes of `buf`.
   *
   * Returns the index of the first byte that wasn't consumed. The next buffer
   * must start with that byte.
   */
  tokenize(buf: Uint8Array): number {
    const consumed = tokenize(this.ctx, this.runParser, buf);
    this.ctx.chunkBaseOffset += consumed;
    return consumed;
  }

  /**
   * Returns the document's value.
   *
   * @param unconsumed Bytes that {@link tokenize} left unconsumed
   * @throws {ParseError} When the document is incomplete.
   */
  finish(unconsumed: Uint8Array): unknown {
    const { ctx } = this;
    // Only the end of the input shows that a root number has no more digits
    if (ctx.state === ParserState.Number) {
      commitNumber(ctx, ctx.getNumberSoFar());
    }

    if (ctx.state !== ParserState.Done) {
      throw ParseError.unexpectedEndOfInput(
        ctx.chunkBaseOffset + unconsumed.length,
      );
    }

    return ctx.rootValue;
  }

  /**
   * Returns the value of the document so far.
   *
   * @param unconsumed Bytes that {@link tokenize} left unconsumed
   */
  finishPartial<T>(unconsumed: Uint8Array): PartialResult<T> {
    const { ctx } = this;
    // Completing a cut off literal also reaches the done state
    const complete = ctx.state === ParserState.Done;
    commitPartialLeaf(ctx, unconsumed);
    ctx.endContainers();
    return { complete, value: ctx.rootValue as T };
  }
}

const tokenize = (
  ctx: ParserContext,
  runParser: RunParser,
  buf: Uint8Array,
): number => {
  const end = buf.length;
  runParser.startBuffer();

  let consumed = 0;
  while (consumed < end) {
    switch (ctx.state) {
      case ParserState.ExpectByteOrderMarkOrValue: {
        const length = byteOrderMarkPrefixLength(buf, end);
        const isTruncated = length === end && length < BYTE_ORDER_MARK.length;
        if (isTruncated) {
          return consumed;
        }
        if (length === BYTE_ORDER_MARK.length) {
          consumed += length;
        }
        ctx.state = ParserState.ExpectValue;
        continue;
      }

      case ParserState.Done: {
        consumed = skipWhitespace(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }

        throw ParseError.expectedEndOfInput(ctx.chunkBaseOffset + consumed);
      }

      case ParserState.ExpectValueOrClose:
      case ParserState.ExpectValue: {
        consumed = skipWhitespace(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }

        if (ctx.isInArray) {
          const runEnd = runParser.parse(ctx, buf, consumed, end);
          if (runEnd > consumed) {
            consumed = runEnd;
            continue;
          }
        }

        const char = buf[consumed]!;
        if (char === Byte.Quote) {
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
          ctx.endContainer();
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

        const literal = Literals[char];
        if (literal !== undefined) {
          const next = parseLiteral(ctx, buf, consumed, end, literal);
          if (next === consumed) return consumed;
          consumed = next;
          continue;
        }
        break;
      }

      case ParserState.ExpectKeyOrClose:
      case ParserState.ExpectKey: {
        consumed = skipWhitespace(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }
        const runEnd = runParser.parse(ctx, buf, consumed, end);
        if (runEnd > consumed) {
          consumed = runEnd;
          continue;
        }

        const char = buf[consumed]!;
        if (char === Byte.Quote) {
          consumed += 1;
          ctx.startObjectKey();
        } else if (
          char === Byte.RightBrace &&
          ctx.state === ParserState.ExpectKeyOrClose
        ) {
          ctx.endContainer();
          consumed += 1;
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
        consumed = skipWhitespace(buf, consumed, end);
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
        consumed = skipWhitespace(buf, consumed, end);
        if (consumed >= end) {
          return consumed;
        }

        const char = buf[consumed]!;
        const { isInArray } = ctx;
        const close = isInArray ? Byte.RightBracket : Byte.RightBrace;
        if (char === Byte.Comma) {
          consumed += 1;
          ctx.state = isInArray
            ? ParserState.ExpectValue
            : ParserState.ExpectKey;
        } else if (char === close) {
          ctx.endContainer();
          consumed += 1;
        } else {
          throw ParseError.expected(
            ctx.chunkBaseOffset + consumed,
            close,
            characterAt(buf, consumed, end),
          );
        }
        continue;
      }

      case ParserState.Number: {
        let i = consumed;
        while (i < end && isNumberChar(buf[i]!)) {
          i++;
        }

        if (i < end) {
          const str = ctx.getNumberSoFar() + asciiSlice(buf, consumed, i);
          commitNumber(ctx, str);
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
};

/** Commits the leaf that the input ends in, if its value is already certain. */
const commitPartialLeaf = (
  ctx: ParserContext,
  unconsumed: Uint8Array,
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
      if (unconsumed.length === 0) break;

      // In these states, only the start of a literal is left unconsumed
      ctx.commit(Literals[unconsumed[0]!]!.value);
      break;
    }
  }
};

/**
 * Commits the literal at `start`.
 *
 * Returns the index after the literal, or `start` when more bytes are needed.
 */
const parseLiteral = (
  ctx: ParserContext,
  buf: Uint8Array,
  start: number,
  end: number,
  { text, value }: Literal,
): number => {
  const literalEnd = start + text.length;
  const availableEnd = Math.min(literalEnd, end);
  for (let i = start; i < availableEnd; i++) {
    if (buf[i] !== text.charCodeAt(i - start)) {
      throw ParseError.expected(
        ctx.chunkBaseOffset + start,
        text,
        decodeUtf8Slice(buf, start, completeUtf8End(buf, start, availableEnd)),
      );
    }
  }
  if (literalEnd > end) return start;

  ctx.commit(value);
  return literalEnd;
};

const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

const commitNumber = (ctx: ParserContext, str: string): void => {
  if (!NUMBER_RE.test(str)) {
    throw ParseError.expected(ctx.numberOffset, 'valid number', str);
  }
  ctx.commit(Number(str));
};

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
