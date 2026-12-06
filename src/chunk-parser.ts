import { ParserContext } from './context.ts';
import { ParseError } from './error.ts';
import { InputBuffer } from './input-buffer.ts';
import { finishPartial, tokenize } from './tokenize.ts';
import { ParserState } from './types.ts';

// Runs of elements and members must be within a buffer to be parsed natively.
const DEFAULT_MIN_JOINED_LENGTH = 64 * 1024;

interface ChunkParserOptions {
  /** Chunks are joined until they have at least this many bytes. */
  minJoinedLength?: number;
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
  private readonly inputBuffer = new InputBuffer();
  private readonly minJoinedLength: number;

  constructor({
    minJoinedLength = DEFAULT_MIN_JOINED_LENGTH,
    allowByteOrderMark = true,
  }: ChunkParserOptions = {}) {
    this.minJoinedLength = minJoinedLength;
    if (!allowByteOrderMark) {
      this.ctx.state = ParserState.ExpectValue;
    }
  }

  /** Copies what it keeps of `chunk`, so the caller can overwrite it. */
  push(chunk: Uint8Array): void {
    if (this.inputBuffer.length + chunk.length < this.minJoinedLength) {
      this.inputBuffer.push(chunk);
      return;
    }
    if (chunk.length >= this.minJoinedLength) {
      // Empties the buffer where possible, so a huge chunk isn't copied into it
      this.feedBufferedBytes();
    }
    this.feedChunk(chunk);
  }

  finish<T>(): T {
    if (this.ctx.state === ParserState.ExpectByteOrderMarkOrValue) {
      // The whole document is in the buffer
      try {
        return parseNatively(this.inputBuffer);
      } catch {
        // An error from `JSON.parse` lacks the byte offset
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

  // Tokenizes directly from `chunk` when no bytes are buffered, so the input
  // isn't copied into `inputBuffer`. Only the unconsumed tail (partial escapes
  // or numbers) is buffered.
  private feedChunk(chunk: Uint8Array): void {
    if (this.inputBuffer.length === 0) {
      const consumed = tokenize(this.ctx, chunk, chunk.length);
      this.ctx.chunkBaseOffset += consumed;
      if (consumed < chunk.length) {
        this.inputBuffer.push(chunk.subarray(consumed));
      }
    } else {
      this.inputBuffer.push(chunk);
      this.feedBufferedBytes();
    }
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

export const parseNatively = <T>(inputBuffer: InputBuffer): T =>
  JSON.parse(
    new TextDecoder().decode(inputBuffer.bytes.subarray(0, inputBuffer.length)),
  );
