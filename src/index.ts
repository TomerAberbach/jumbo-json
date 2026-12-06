import { InputBuffer } from './input-buffer.ts';
import { ParserState } from './types.ts';
import { finishPartial, tokenize } from './tokenize.ts';
import { ParseError } from './error.ts';
import { ParserContext } from './context.ts';

// V8's maximum string length
const DEFAULT_NATIVE_THRESHOLD = 512 * 1024 * 1024 - 24;

export interface ParseOptions {
  /** Byte length of the stream, when known ahead of time. Used to decide whether to fall back to native `JSON.parse`. */
  sizeHint?: number;
  /** Inputs at or below this byte size are parsed with native `JSON.parse` instead of the streaming parser. A short `Iterable` may be too, whatever its threshold. Defaults to V8's maximum string length, 24 bytes under 512 MiB. */
  streamingThreshold?: number;
}

export type PartialResult<T> =
  /** Only whitespace could follow the input. */
  | { complete: true; value: T }
  /** `value` is `undefined` when the document has no value yet. */
  | { complete: false; value: unknown };

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  const concatenated = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    concatenated.set(chunk, offset);
    offset += chunk.length;
  }
  return concatenated;
}

const parseNatively = <T>(inputBuffer: InputBuffer): T =>
  JSON.parse(
    new TextDecoder().decode(inputBuffer.bytes.subarray(0, inputBuffer.length)),
  );

const forEachChunk = async (
  stream: ReadableStream<Uint8Array>,
  callback: (chunk: Uint8Array) => void,
): Promise<void> => {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      callback(value);
    }
  } catch (error) {
    // A failure to cancel must not delay or replace `error`
    reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
};

// Tokenizes directly from `chunk` when no bytes are buffered — the common
// case — so the input isn't copied into `inputBuffer`. Only the unconsumed
// tail (partial escapes or numbers) is buffered.
const feedChunk = (
  ctx: ParserContext,
  inputBuffer: InputBuffer,
  chunk: Uint8Array,
): void => {
  if (inputBuffer.length === 0) {
    const consumed = tokenize(ctx, chunk, chunk.length);
    ctx.chunkBaseOffset += consumed;
    if (consumed < chunk.length) {
      inputBuffer.push(chunk.subarray(consumed));
    }
  } else {
    inputBuffer.push(chunk);
    feedBufferedBytes(ctx, inputBuffer);
  }
};

const feedBufferedBytes = (
  ctx: ParserContext,
  inputBuffer: InputBuffer,
): void => {
  const consumed = tokenize(ctx, inputBuffer.bytes, inputBuffer.length);
  ctx.chunkBaseOffset += consumed;
  inputBuffer.shift(consumed);
};

// Runs of elements and members must be within a buffer to be parsed natively.
const MIN_JOINED_LENGTH = 64 * 1024;

/**
 * Leaves up to {@link MIN_JOINED_LENGTH} bytes in `inputBuffer`.
 *
 * Delays an error until enough chunks arrive.
 */
const joinAndFeedChunks = (
  ctx: ParserContext,
  inputBuffer: InputBuffer,
  chunks: Iterable<Uint8Array>,
): void => {
  for (const chunk of chunks) {
    if (inputBuffer.length + chunk.length < MIN_JOINED_LENGTH) {
      inputBuffer.push(chunk);
      continue;
    }
    if (chunk.length >= MIN_JOINED_LENGTH) {
      // Empties the buffer where possible, so a huge chunk isn't copied into it
      feedBufferedBytes(ctx, inputBuffer);
    }
    feedChunk(ctx, inputBuffer, chunk);
  }
};

const finishParse = <T>(ctx: ParserContext, inputBuffer: InputBuffer): T => {
  const consumed = tokenize(ctx, inputBuffer.bytes, inputBuffer.length, true);
  ctx.chunkBaseOffset += consumed;
  inputBuffer.shift(consumed);
  if (inputBuffer.length > 0) {
    throw ParseError.truncatedInput(ctx.chunkBaseOffset);
  }

  if (ctx.state !== ParserState.Done) {
    throw ParseError.unexpectedEndOfInput(ctx.chunkBaseOffset);
  }

  if (ctx.frames.length !== 1) {
    throw new Error(
      `Expected to have a single root frame, found ${ctx.frames.length}`,
    );
  }

  return ctx.frames[0]!.value as T;
};

const finishPartialParse = <T>(
  ctx: ParserContext,
  inputBuffer: InputBuffer,
): PartialResult<T> => {
  // Completing a cut off literal also reaches the done state
  const complete = ctx.state === ParserState.Done;
  finishPartial(ctx, inputBuffer.bytes, inputBuffer.length);
  ctx.endContainers();
  return { complete, value: ctx.frames[0]!.value as T };
};

// UTF-8 cannot encode a lone surrogate. One after a backslash stays, because it
// must remain an invalid escape.
const escapeLoneSurrogates = (text: string): string =>
  /\p{Surrogate}/u.test(text)
    ? text.replace(/\\[^]|\p{Surrogate}/gu, (match) =>
        match.length === 1 ? `\\u${match.charCodeAt(0).toString(16)}` : match,
      )
    : text;

/**
 * Parses a JSON document from a synchronous source.
 *
 * Reads up to 64 KiB of an `Iterable` before parsing it, so an error in the
 * document may be thrown later than the chunk that contains it.
 *
 * For large inputs, a custom streaming parser is used to avoid materializing
 * the entire document in memory at once. Inputs at or below `streamingThreshold`
 * (default just under 512 MiB) are handed off to native `JSON.parse` for better performance.
 */
function parse<T = unknown>(input: string): T;
function parse<T = unknown>(
  input: Uint8Array,
  options?: Pick<ParseOptions, 'streamingThreshold'>,
): T;
function parse<T = unknown>(
  input: Iterable<Uint8Array>,
  options?: ParseOptions,
): T;
function parse<T = unknown>(
  input: string | Uint8Array | Iterable<Uint8Array>,
  options?: ParseOptions,
): T;
function parse<T = unknown>(
  input: string | Uint8Array | Iterable<Uint8Array>,
  options?: ParseOptions,
): T {
  if (typeof input === 'string') {
    return JSON.parse(input);
  }

  // eslint-disable-next-line prefer-const
  let { sizeHint, streamingThreshold = DEFAULT_NATIVE_THRESHOLD } =
    options ?? {};

  if (sizeHint === undefined) {
    if (Array.isArray(input)) {
      input = concatUint8Arrays(input);
      sizeHint = input.byteLength;
    } else if (ArrayBuffer.isView(input)) {
      sizeHint = input.byteLength;
    }
  }

  if (sizeHint !== undefined && sizeHint <= streamingThreshold) {
    if (ArrayBuffer.isView(input)) {
      return JSON.parse(new TextDecoder().decode(input));
    }
    const inputBuffer = new InputBuffer(Math.max(sizeHint, 1));
    for (const chunk of input) {
      inputBuffer.push(chunk);
    }
    return parseNatively(inputBuffer);
  }

  const inputBuffer = new InputBuffer();
  const ctx = new ParserContext();

  if (ArrayBuffer.isView(input)) {
    feedChunk(ctx, inputBuffer, input);
    return finishParse(ctx, inputBuffer);
  }

  joinAndFeedChunks(ctx, inputBuffer, input);
  if (ctx.state === ParserState.ExpectByteOrderMarkOrValue) {
    // The whole document is in the buffer
    try {
      return parseNatively(inputBuffer);
    } catch {
      // An error from `JSON.parse` lacks the byte offset
    }
  }
  return finishParse(ctx, inputBuffer);
}

/**
 * Parses a JSON document from an asynchronous source.
 *
 * For large inputs, a custom streaming parser is used to avoid materializing
 * the entire document in memory at once. Inputs at or below `streamingThreshold`
 * (default just under 512 MiB) are handed off to native `JSON.parse` for better performance.
 */
async function parseAsync<T = unknown>(
  input: Blob,
  options?: Pick<ParseOptions, 'streamingThreshold'>,
): Promise<T>;
async function parseAsync<T = unknown>(
  input: ReadableStream<Uint8Array>,
  options?: ParseOptions,
): Promise<T>;
async function parseAsync<T = unknown>(
  input: Blob | ReadableStream<Uint8Array>,
  options?: ParseOptions,
): Promise<T>;
async function parseAsync<T = unknown>(
  input: Blob | ReadableStream<Uint8Array>,
  {
    sizeHint,
    streamingThreshold = DEFAULT_NATIVE_THRESHOLD,
  }: ParseOptions = {},
): Promise<T> {
  if (input instanceof Blob) {
    if (input.size <= streamingThreshold) {
      return JSON.parse(await input.text());
    }
    input = input.stream();
  }

  if (sizeHint !== undefined && sizeHint <= streamingThreshold) {
    const inputBuffer = new InputBuffer(Math.max(sizeHint, 1));
    await forEachChunk(input, (chunk) => inputBuffer.push(chunk));
    return parseNatively(inputBuffer);
  }

  const inputBuffer = new InputBuffer();
  const ctx = new ParserContext();
  await forEachChunk(input, (chunk) => feedChunk(ctx, inputBuffer, chunk));

  return finishParse(ctx, inputBuffer);
}

/**
 * Parses the start of a JSON document from a synchronous source.
 *
 * Keeps incomplete arrays and objects, and drops an incomplete string. Drops a
 * number that the input ends in, because more digits could follow. Completes
 * `true`, `false`, and `null` from their first letter.
 *
 * A document that is only a number is complete once whitespace follows it.
 *
 * @throws {SyntaxError} When no continuation would make the document valid.
 */
const parsePartial = <T = unknown>(
  input: string | Uint8Array | Iterable<Uint8Array>,
): PartialResult<T> => {
  const inputBuffer = new InputBuffer();
  const ctx = new ParserContext();

  if (typeof input === 'string') {
    // As in `JSON.parse`, only bytes can start with a byte order mark
    ctx.state = ParserState.ExpectValue;
    const bytes = new TextEncoder().encode(escapeLoneSurrogates(input));
    feedChunk(ctx, inputBuffer, bytes);
  } else if (ArrayBuffer.isView(input)) {
    feedChunk(ctx, inputBuffer, input);
  } else {
    joinAndFeedChunks(ctx, inputBuffer, input);
    feedBufferedBytes(ctx, inputBuffer);
  }

  return finishPartialParse(ctx, inputBuffer);
};

/**
 * Parses the start of a JSON document from an asynchronous source.
 *
 * Resolves when the source ends, to the same result as `parsePartial`. Rejects if
 * the source errors.
 */
const parsePartialAsync = async <T = unknown>(
  input: Blob | ReadableStream<Uint8Array>,
): Promise<PartialResult<T>> => {
  const inputBuffer = new InputBuffer();
  const ctx = new ParserContext();

  const stream = input instanceof Blob ? input.stream() : input;
  await forEachChunk(stream, (chunk) => feedChunk(ctx, inputBuffer, chunk));

  return finishPartialParse(ctx, inputBuffer);
};

export const JumboJSON = {
  parse,
  parseAsync,
  parsePartial,
  parsePartialAsync,
};
