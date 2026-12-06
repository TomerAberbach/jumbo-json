import { InputBuffer } from './input-buffer.ts';
import { ParserState } from './types.ts';
import { tokenize } from './tokenize.ts';
import { ParseError } from './error.ts';
import { ParserContext } from './context.ts';

// V8's maximum string length
const DEFAULT_NATIVE_THRESHOLD = 512 * 1024 * 1024 - 24;

export interface ParseOptions {
  /** Byte length of the stream, when known ahead of time. Used to decide whether to fall back to native `JSON.parse`. */
  sizeHint?: number;
  /** Inputs at or below this byte size are parsed with native `JSON.parse` instead of the streaming parser. Defaults to V8's maximum string length, 24 bytes under 512 MiB. */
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
    const consumed = tokenize(ctx, inputBuffer.bytes, inputBuffer.length);
    ctx.chunkBaseOffset += consumed;
    inputBuffer.shift(consumed);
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

/**
 * Parses a JSON document from a synchronous source.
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

  const chunks = ArrayBuffer.isView(input) ? [input] : input;
  for (const chunk of chunks) {
    feedChunk(ctx, inputBuffer, chunk);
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

export const JumboJSON = {
  parse,
  parseAsync,
};
