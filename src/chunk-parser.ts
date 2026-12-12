import { isContinuationByte } from './decode.ts';
import { InputBuffer } from './input-buffer.ts';
import { parseCompleteNatively, parseNatively } from './native.ts';
import { Tokenizer } from './tokenizer.ts';
import type { PartialResult } from './types.ts';

// Runs of elements and members must be within a buffer to be parsed natively.
const DEFAULT_MIN_JOINED_LENGTH = 64 * 1024;

// Must exceed the length of any incomplete token that `Tokenizer` leaves.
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

/**
 * Parses a JSON document from its chunks.
 *
 * Throws an error for an invalid document only once enough chunks to join, or
 * the end of the document, follow it.
 */
export class ChunkParser {
  private readonly tokenizer: Tokenizer;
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
    this.tokenizer = new Tokenizer({ allowByteOrderMark });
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
    if (this.tokenizer.offset === 0) {
      // The whole document is in the buffer. An error from `JSON.parse` lacks the
      // byte offset, so the tokenizer parses a rejected document again.
      const value = parseNatively(this.inputBuffer.bytes);
      if (value !== undefined) {
        return value as T;
      }
    }

    this.feedBufferedBytes();
    return this.tokenizer.finish(this.inputBuffer.bytes) as T;
  }

  /** Tries `JSON.parse` only for an input of at most `maxNativeLength` bytes. */
  finishPartial<T>(maxNativeLength: number): PartialResult<T> {
    if (this.tokenizer.offset === 0) {
      // The whole input is in the buffer
      const result = parseCompleteNatively<T>(
        this.inputBuffer.bytes,
        maxNativeLength,
      );
      if (result !== undefined) {
        return result;
      }
    }

    this.feedBufferedBytes();
    return this.tokenizer.finishPartial(this.inputBuffer.bytes);
  }

  // Tokenizes directly from `chunk`, so it isn't copied into `inputBuffer`. Only
  // the incomplete token it ends in is buffered.
  private feedLargeChunk(chunk: Uint8Array): void {
    const start = this.completeBufferedToken(chunk);
    const rest = chunk.subarray(start);
    const consumed = this.tokenizer.tokenize(rest);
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

  private feedBufferedBytes(): void {
    const { inputBuffer } = this;
    inputBuffer.shift(this.tokenizer.tokenize(inputBuffer.bytes));
  }
}
