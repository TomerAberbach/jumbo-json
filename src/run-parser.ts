import { Byte } from './constants.ts';
import type { ParserContext } from './context.ts';
import { decodeUtf8Slice } from './decode.ts';
import { skipWhitespace } from './whitespace.ts';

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

// A longer element is found by scanning instead.
const MAX_GUESS_LENGTH = 16 * 1024;

// Distinguishes an array's elements from the objects nested in them.
const MAX_ELEMENT_PREFIX_LENGTH = 32;

// The number of runs that must be parsed at a depth, after a wrong guess, before
// the next guess. A wrong guess wastes a call to `JSON.parse`.
const RUNS_PER_WRONG_GUESS = 8;

/**
 * Parses runs of complete array elements or object members with `JSON.parse`.
 */
export class RunParser {
  private scannedBytes = 0;
  // Bounded separately, so wrong guesses never prevent scanning
  private guessedBytes = 0;
  private resumeIndex = 0;
  // Indexed by depth, because arrays at the same depth tend to be alike
  private readonly runsUntilGuess: number[] = [];

  /** Call before parsing from a buffer whose indices differ from the last's. */
  startBuffer(): void {
    this.scannedBytes = 0;
    this.guessedBytes = 0;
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
    if (end - start < MIN_SCAN_LENGTH || start < this.resumeIndex) {
      return start;
    }

    const scanEnd = Math.min(end, start + MAX_RUN_LENGTH);
    if (this.scannedBytes >= scanEnd * MAX_SCANS_PER_BYTE) {
      return start;
    }

    const depth = ctx.frames.length;
    const runsUntilGuess = this.runsUntilGuess[depth] ?? 0;
    if (ctx.isInArray && runsUntilGuess === 0) {
      const guess = this.parseGuessedRun(ctx, buf, start, scanEnd);
      if (guess !== start) {
        return guess;
      }
    }

    const runEnd = this.findRun(buf, start, scanEnd);
    if (runEnd === start) {
      return start;
    }
    if (!tryCommitRun(ctx, buf, start, runEnd)) {
      // An error from `JSON.parse` lacks the byte offset, so the tokenizer parses
      // the run instead.
      this.resumeIndex = runEnd;
      return start;
    }
    if (runsUntilGuess > 0) {
      this.runsUntilGuess[depth] = runsUntilGuess - 1;
    }
    return runEnd;
  }

  /** Returns the index after the run, or `start` when no run was committed. */
  private parseGuessedRun(
    ctx: ParserContext,
    buf: Uint8Array,
    start: number,
    scanEnd: number,
  ): number {
    const isEmptyArray = buf[start] === Byte.RightBracket;
    if (isEmptyArray || this.guessedBytes >= scanEnd) {
      return start;
    }

    const guess = guessRunEnd(buf, start, scanEnd);
    if (guess === start) {
      this.guessedBytes += Math.min(scanEnd - start, MAX_GUESS_LENGTH);
      return start;
    }
    if (!tryCommitRun(ctx, buf, start, guess)) {
      this.runsUntilGuess[ctx.frames.length] = RUNS_PER_WRONG_GUESS;
      this.guessedBytes += guess - start;
      return start;
    }
    return guess;
  }

  /** Returns the index after the run, or `start` when no run is worth parsing. */
  private findRun(buf: Uint8Array, start: number, scanEnd: number): number {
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

/** Returns false, without committing, when the run is invalid. */
const tryCommitRun = (
  ctx: ParserContext,
  buf: Uint8Array,
  start: number,
  end: number,
): boolean => {
  const run = decodeUtf8Slice(buf, start, end);
  const { isInArray } = ctx;
  let values;
  try {
    values = JSON.parse(isInArray ? `[${run}]` : `{${run}}`);
  } catch {
    return false;
  }

  if (isInArray) {
    ctx.commitElements(values);
  } else {
    ctx.commitMembers(values);
  }
  return true;
};

/**
 * Returns the index of the last comma that seems to separate two elements of the
 * array at `start`, or `start` when there is none.
 *
 * The guess is right if `JSON.parse` accepts the elements before it, because a
 * comma inside an element would leave that element incomplete.
 */
const guessRunEnd = (buf: Uint8Array, start: number, end: number): number => {
  const prefixLength = elementPrefixLength(buf, start, end);
  const last = end - 1;
  const first = Math.max(start + MIN_RUN_LENGTH, last - MAX_GUESS_LENGTH);
  for (let i = last; i >= first; i--) {
    if (buf[i] !== Byte.Comma) continue;

    const next = skipWhitespace(buf, i + 1, end);
    if (next + prefixLength > end) continue;

    let matched = 0;
    while (
      matched < prefixLength &&
      buf[next + matched] === buf[start + matched]
    ) {
      matched++;
    }
    if (matched === prefixLength) return i;
  }
  return start;
};

/**
 * Returns the length of the part of the element at `start` that the array's other
 * elements are likely to start with.
 */
const elementPrefixLength = (
  buf: Uint8Array,
  start: number,
  end: number,
): number => {
  const char = buf[start];
  if (char === Byte.Quote || char === Byte.LeftBracket) return 1;
  if (char !== Byte.LeftBrace) return 0;

  const maxEnd = Math.min(end, start + MAX_ELEMENT_PREFIX_LENGTH);
  for (let i = start; i < maxEnd; i++) {
    if (buf[i] === Byte.Colon) return i + 1 - start;
  }
  return 1;
};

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
