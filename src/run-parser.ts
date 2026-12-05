import { Byte } from './constants.ts';
import type { ParserContext } from './context.ts';
import { decodeUtf8Slice } from './decode.ts';

// `JSON.parse` has a fixed per-call overhead, so the tokenizer parses shorter
// runs.
const MIN_RUN_LENGTH = 256;

// Few elements end in a shorter buffer, so a scan rarely finds a run.
const MIN_SCAN_LENGTH = 1024;

// Keeps a run below the engine's string size limit at any chunk size.
const MAX_RUN_LENGTH = 64 * 1024;

// Bounds the bytes scanned to a multiple of the buffer's length, because nested
// containers can each scan the same bytes.
const MAX_SCANS_PER_BYTE = 4;

/**
 * Parses runs of complete array elements or object members with `JSON.parse`.
 */
export class RunParser {
  private scannedBytes = 0;
  private resumeIndex = 0;

  /** Call before parsing from a buffer whose indices differ from the last's. */
  startBuffer(): void {
    this.scannedBytes = 0;
    this.resumeIndex = 0;
  }

  /**
   * Commits the run at `start` to the current array or object.
   *
   * Returns the index after the run, or `start` when no run was committed.
   */
  parse(
    ctx: ParserContext,
    buf: Uint8Array,
    start: number,
    end: number,
  ): number {
    const runEnd = this.findRun(buf, start, end);
    if (runEnd === start) {
      return start;
    }

    const run = decodeUtf8Slice(buf, start, runEnd);
    const { isInArray } = ctx;
    let values;
    try {
      values = JSON.parse(isInArray ? `[${run}]` : `{${run}}`);
    } catch {
      // An error from `JSON.parse` lacks the byte offset, so the tokenizer parses
      // the run instead.
      this.resumeIndex = runEnd;
      return start;
    }

    if (isInArray) {
      ctx.commitElements(values);
    } else {
      ctx.commitMembers(values);
    }
    return runEnd;
  }

  /** Returns the index after the run, or `start` when no run is worth parsing. */
  private findRun(buf: Uint8Array, start: number, end: number): number {
    if (end - start < MIN_SCAN_LENGTH || start < this.resumeIndex) {
      return start;
    }

    const scanEnd = Math.min(end, start + MAX_RUN_LENGTH);
    if (this.scannedBytes >= scanEnd * MAX_SCANS_PER_BYTE) {
      return start;
    }

    const runEnd = findRunEnd(buf, start, scanEnd);
    const scanStoppedAtRunEnd =
      buf[runEnd] === Byte.RightBracket || buf[runEnd] === Byte.RightBrace;
    this.scannedBytes += (scanStoppedAtRunEnd ? runEnd : scanEnd) - start;
    if (runEnd - start < MIN_RUN_LENGTH) {
      this.resumeIndex = runEnd;
      return start;
    }

    return runEnd;
  }
}

/**
 * Returns the index of the last comma that separates two elements or members
 * of the container at `start`, or the index of the container's closing bracket.
 *
 * Returns `start` when neither is before `end`.
 */
const findRunEnd = (buf: Uint8Array, start: number, end: number): number => {
  let runEnd = start;
  let depth = 0;
  for (let i = start; i < end; i++) {
    const char = buf[i]!;
    if (char === Byte.Quote) {
      for (i++; i < end; i++) {
        const stringChar = buf[i]!;
        if (stringChar === Byte.Quote) break;
        if (stringChar === Byte.Backslash) i++;
      }
    } else if (char === Byte.Comma) {
      if (depth === 0) runEnd = i;
    } else if (char === Byte.LeftBracket || char === Byte.LeftBrace) {
      depth++;
    } else if (char === Byte.RightBracket || char === Byte.RightBrace) {
      if (depth === 0) return i;
      depth--;
    }
  }
  return runEnd;
};
