import { ChunkParser, parseNatively } from './chunk-parser.ts';
import type { PartialResult } from './chunk-parser.ts';
import { InputBuffer } from './input-buffer.ts';

export type { PartialResult };

// V8's maximum string length
const DEFAULT_NATIVE_THRESHOLD = 512 * 1024 * 1024 - 24;

export interface ParseOptions {
  /** Byte length of the stream, when known ahead of time. Used to decide whether to fall back to native `JSON.parse`. */
  sizeHint?: number;
  /** Inputs at or below this byte size are parsed with native `JSON.parse` instead of the streaming parser. A short `Iterable` or stream may be too, whatever its threshold. Defaults to V8's maximum string length, 24 bytes under 512 MiB. */
  streamingThreshold?: number;
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  const concatenated = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    concatenated.set(chunk, offset);
    offset += chunk.length;
  }
  return concatenated;
}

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

const pushChunks = (
  input: Uint8Array | Iterable<Uint8Array>,
  options?: { allowByteOrderMark: boolean },
): ChunkParser => {
  if (ArrayBuffer.isView(input)) {
    // Nothing follows to join
    const parser = new ChunkParser({ ...options, minJoinedLength: 0 });
    parser.push(input);
    return parser;
  }

  const parser = new ChunkParser(options);
  for (const chunk of input) {
    parser.push(chunk);
  }
  return parser;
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

  return pushChunks(input).finish();
}

/**
 * Parses a JSON document from an asynchronous source.
 *
 * Reads up to 64 KiB of a stream before parsing it, so the promise may reject
 * later than the chunk that contains an error. If the stream stalls first, the
 * promise stays pending. If the stream errors first, the promise rejects with
 * the stream's error.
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

  const parser = new ChunkParser();
  await forEachChunk(input, (chunk) => parser.push(chunk));
  return parser.finish();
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
  if (typeof input === 'string') {
    const bytes = new TextEncoder().encode(escapeLoneSurrogates(input));
    // As in `JSON.parse`, only bytes can start with a byte order mark
    return pushChunks(bytes, { allowByteOrderMark: false }).finishPartial();
  }

  return pushChunks(input).finishPartial();
};

/**
 * Parses the start of a JSON document from an asynchronous source.
 *
 * Resolves when the source ends, to the same result as `parsePartial`. Rejects if
 * the source errors. Delays an error in the document as `parseAsync` does.
 */
const parsePartialAsync = async <T = unknown>(
  input: Blob | ReadableStream<Uint8Array>,
): Promise<PartialResult<T>> => {
  const parser = new ChunkParser();
  const stream = input instanceof Blob ? input.stream() : input;
  await forEachChunk(stream, (chunk) => parser.push(chunk));
  return parser.finishPartial();
};

export const JumboJSON = {
  parse,
  parseAsync,
  parsePartial,
  parsePartialAsync,
};
