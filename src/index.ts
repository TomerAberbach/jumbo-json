import { ChunkParser } from './chunk-parser.ts';
import type { ChunkParserOptions } from './chunk-parser.ts';
import { parseCompleteNatively } from './native.ts';
import type { PartialResult } from './types.ts';

export type { PartialResult };

// V8's maximum string length
const DEFAULT_NATIVE_THRESHOLD = 512 * 1024 * 1024 - 24;

export interface ParseOptions {
  /** Byte length of an `Iterable` or stream, when known ahead of time. Used to decide whether to fall back to native `JSON.parse`. Ignored for a `Uint8Array`, array, or `Blob`, whose size is known. */
  sizeHint?: number;
  /** Inputs at or below this byte size are parsed with native `JSON.parse` instead of the streaming parser. Whatever the threshold, `parse` and `parseAsync` may do the same for a short `Iterable` or stream, and `parse` does for every string. `parsePartial` compares a string's `length` instead of its byte size. Defaults to V8's maximum string length, 24 bytes under 512 MiB. */
  streamingThreshold?: number;
}

const totalLength = (chunks: Uint8Array[]): number =>
  chunks.reduce((length, chunk) => length + chunk.length, 0);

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

const joinOptions = (
  sizeHint: number | undefined,
  streamingThreshold: number,
): ChunkParserOptions =>
  sizeHint !== undefined && sizeHint <= streamingThreshold
    ? { minFirstJoinedLength: streamingThreshold + 1, capacity: sizeHint }
    : {};

const pushChunks = (
  input: Uint8Array | Iterable<Uint8Array>,
  options?: ChunkParserOptions,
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
const parse = <T = unknown>(
  input: string | Uint8Array | Iterable<Uint8Array>,
  {
    sizeHint,
    streamingThreshold = DEFAULT_NATIVE_THRESHOLD,
  }: ParseOptions = {},
): T => {
  if (typeof input === 'string') {
    return JSON.parse(input);
  }

  if (ArrayBuffer.isView(input)) {
    return input.byteLength <= streamingThreshold
      ? JSON.parse(new TextDecoder().decode(input))
      : pushChunks(input).finish();
  }

  const size = Array.isArray(input) ? totalLength(input) : sizeHint;
  return pushChunks(input, joinOptions(size, streamingThreshold)).finish();
};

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
const parseAsync = async <T = unknown>(
  input: Blob | ReadableStream<Uint8Array>,
  {
    sizeHint,
    streamingThreshold = DEFAULT_NATIVE_THRESHOLD,
  }: ParseOptions = {},
): Promise<T> => {
  if (input instanceof Blob) {
    if (input.size <= streamingThreshold) {
      return JSON.parse(await input.text());
    }
    sizeHint = input.size;
    input = input.stream();
  }

  const parser = new ChunkParser(joinOptions(sizeHint, streamingThreshold));
  await forEachChunk(input, (chunk) => parser.push(chunk));
  return parser.finish();
};

/**
 * Parses the start of a JSON document from a synchronous source.
 *
 * Keeps incomplete arrays and objects, and drops an incomplete string. Drops a
 * number that the input ends in, because more digits could follow. Completes
 * `true`, `false`, and `null` from their first letter.
 *
 * A document that is only a number is complete once whitespace follows it.
 *
 * Like `parse`, hands inputs at or below `streamingThreshold` off to native
 * `JSON.parse`, and parses them again when they are not a complete document.
 *
 * @throws {SyntaxError} When no continuation would make the document valid.
 */
const parsePartial = <T = unknown>(
  input: string | Uint8Array | Iterable<Uint8Array>,
  {
    sizeHint,
    streamingThreshold = DEFAULT_NATIVE_THRESHOLD,
  }: ParseOptions = {},
): PartialResult<T> => {
  if (typeof input === 'string') {
    const result = parseCompleteNatively<T>(input, streamingThreshold);
    if (result !== undefined) {
      return result;
    }

    const bytes = new TextEncoder().encode(escapeLoneSurrogates(input));
    // As in `JSON.parse`, only bytes can start with a byte order mark
    return pushChunks(bytes, { allowByteOrderMark: false }).finishPartial(
      streamingThreshold,
    );
  }

  if (ArrayBuffer.isView(input)) {
    return (
      parseCompleteNatively<T>(input, streamingThreshold) ??
      pushChunks(input).finishPartial(streamingThreshold)
    );
  }

  const size = Array.isArray(input) ? totalLength(input) : sizeHint;
  return pushChunks(input, joinOptions(size, streamingThreshold)).finishPartial(
    streamingThreshold,
  );
};

/**
 * Parses the start of a JSON document from an asynchronous source.
 *
 * Resolves when the source ends, to the same result as `parsePartial`. Rejects if
 * the source errors. Delays an error in the document as `parseAsync` does.
 */
const parsePartialAsync = async <T = unknown>(
  input: Blob | ReadableStream<Uint8Array>,
  {
    sizeHint,
    streamingThreshold = DEFAULT_NATIVE_THRESHOLD,
  }: ParseOptions = {},
): Promise<PartialResult<T>> => {
  if (input instanceof Blob) {
    if (input.size <= streamingThreshold) {
      const bytes = new Uint8Array(await input.arrayBuffer());
      return parsePartial(bytes, { streamingThreshold });
    }
    sizeHint = input.size;
    input = input.stream();
  }

  const parser = new ChunkParser(joinOptions(sizeHint, streamingThreshold));
  await forEachChunk(input, (chunk) => parser.push(chunk));
  return parser.finishPartial(streamingThreshold);
};

export const JumboJSON = {
  parse,
  parseAsync,
  parsePartial,
  parsePartialAsync,
};
