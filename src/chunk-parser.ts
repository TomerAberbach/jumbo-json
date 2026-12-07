import { ParserContext } from './context.ts';
import { ParseError } from './error.ts';
import { InputBuffer } from './input-buffer.ts';
import { finishPartial, isContinuationByte, tokenize } from './tokenize.ts';
import { ParserState } from './types.ts';

// Runs of elements and members must be within a buffer to be parsed natively.
const DEFAULT_MIN_JOINED_LENGTH = 64 * 1024;

// Must exceed the length of any incomplete token that `tokenize` leaves.
const COMPLETION_LENGTH = 16;

export interface ChunkParserOptions {
  /** Chunks are joined until they have at least this many bytes. */
  minJoinedLength?: number;
  /** Replaces `minJoinedLength` until the first chunks are joined. */
  minFirstJoinedLength?: number;
  /** The number of bytes to allocate for joining chunks ahead of time. */
  capacity?: number;
  allowByteOrderMark?: boolean;
}

export type PartialResult<T> =
  /** Only whitespace could follow the input. */
  | { complete: true; value: T }
  /** `value` is `undefined` when the document has no value yet. */
  | { complete: false; value: unknown };

/**
 * Parses a JSON document from its chunks.
 *
 * Throws an error for an invalid document only once enough chunks to join, or
 * the end of the document, follow it.
 */
export class ChunkParser {
  private readonly ctx = new ParserContext();
  private readonly inputBuffer: InputBuffer;
  private readonly minJoinedLength: number;
  private currentMinJoinedLength: number;

  constructor({
    minJoinedLength = DEFAULT_MIN_JOINED_LENGTH,
    minFirstJoinedLength = minJoinedLength,
    capacity,
    allowByteOrderMark = true,
  }: ChunkParserOptions = {}) {
    this.minJoinedLength = minJoinedLength;
    this.currentMinJoinedLength = minFirstJoinedLength;
    this.inputBuffer = new InputBuffer(capacity);
    if (!allowByteOrderMark) {
      this.ctx.state = ParserState.ExpectValue;
    }
  }

  /** Copies what it keeps of `chunk`, so the caller can overwrite it. */
  push(chunk: Uint8Array): void {
    if (this.inputBuffer.length + chunk.length < this.currentMinJoinedLength) {
      this.inputBuffer.push(chunk);
      return;
    }
    this.currentMinJoinedLength = this.minJoinedLength;
    if (chunk.length < this.minJoinedLength) {
      this.inputBuffer.push(chunk);
      this.feedBufferedBytes();
      return;
    }
    this.feedBufferedBytes();
    this.feedLargeChunk(chunk);
  }

  finish<T>(): T {
    if (this.ctx.state === ParserState.ExpectByteOrderMarkOrValue) {
      // The whole document is in the buffer
      try {
        return parseNatively(this.inputBuffer);
      } catch {
        // An error from `JSON.parse` lacks the byte offset, and the document may
        // exceed the engine's string size limit.
      }
    }

    this.feedBufferedBytes(true);
    const { ctx, inputBuffer } = this;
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
  }

  finishPartial<T>(): PartialResult<T> {
    this.feedBufferedBytes();
    // Completing a cut off literal also reaches the done state
    const complete = this.ctx.state === ParserState.Done;
    finishPartial(this.ctx, this.inputBuffer.bytes, this.inputBuffer.length);
    this.ctx.endContainers();
    return { complete, value: this.ctx.frames[0]!.value as T };
  }

  // Tokenizes directly from `chunk`, so it isn't copied into `inputBuffer`. Only
  // the incomplete token it ends in is buffered.
  private feedLargeChunk(chunk: Uint8Array): void {
    const start = this.completeBufferedToken(chunk);
    const rest = chunk.subarray(start);
    const consumed = tokenize(this.ctx, rest, rest.length);
    this.ctx.chunkBaseOffset += consumed;
    this.inputBuffer.push(rest.subarray(consumed));
  }

  /**
   * Tokenizes the buffered token, completed with the start of `chunk`.
   *
   * Returns the index in `chunk` of the first byte to tokenize next. Leaves bytes
   * in `inputBuffer` only when that is the end of `chunk`.
   */
  private completeBufferedToken(chunk: Uint8Array): number {
    const { inputBuffer } = this;
    if (inputBuffer.length === 0) {
      return 0;
    }

    let prefixLength = Math.min(COMPLETION_LENGTH, chunk.length);
    // An error for a split character would contain only part of it
    while (
      prefixLength < COMPLETION_LENGTH + 3 &&
      isContinuationByte(chunk[prefixLength]!)
    ) {
      prefixLength++;
    }
    inputBuffer.push(chunk.subarray(0, prefixLength));
    this.feedBufferedBytes();

    if (inputBuffer.length > prefixLength) {
      return prefixLength;
    }
    const index = prefixLength - inputBuffer.length;
    inputBuffer.shift(inputBuffer.length);
    return index;
  }

  private feedBufferedBytes(isLastChunk = false): void {
    const { ctx, inputBuffer } = this;
    const consumed = tokenize(
      ctx,
      inputBuffer.bytes,
      inputBuffer.length,
      isLastChunk,
    );
    ctx.chunkBaseOffset += consumed;
    inputBuffer.shift(consumed);
  }
}

const parseNatively = <T>(inputBuffer: InputBuffer): T =>
  JSON.parse(
    new TextDecoder().decode(inputBuffer.bytes.subarray(0, inputBuffer.length)),
  );
