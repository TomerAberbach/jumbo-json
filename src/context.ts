import type { Frame } from './types.ts';
import { decodeUtf8Slice } from './decode.ts';
import { RunParser } from './run-parser.ts';
import { FrameKind, ParserState } from './types.ts';

export class ParserContext {
  chunkBaseOffset: number;
  readonly runParser = new RunParser();
  numberOffset: number;
  frames: Frame[];
  state: ParserState[keyof ParserState];
  private stringChunks: (Uint8Array | string)[];
  private numberChunks: string[];
  private parsingObjectKey: boolean;

  constructor() {
    this.chunkBaseOffset = 0;
    this.numberOffset = 0;
    this.frames = [{ kind: FrameKind.Root, value: undefined }];
    this.state = ParserState.ExpectByteOrderMarkOrValue;
    this.stringChunks = [];
    this.numberChunks = [];
    this.parsingObjectKey = false;
  }

  get isNotInRoot() {
    return this.frames[this.frames.length - 1]?.kind !== FrameKind.Root;
  }

  get isInObject() {
    return this.frames[this.frames.length - 1]?.kind === FrameKind.Object;
  }

  get isInArray() {
    return this.frames[this.frames.length - 1]?.kind === FrameKind.Array;
  }

  startArray() {
    this.frames.push({ kind: FrameKind.Array, value: [] });
    this.state = ParserState.ExpectValueOrClose;
  }

  endArray() {
    this.commit(this.frames.pop()!.value);
  }

  startObject() {
    this.frames.push({ kind: FrameKind.Object, value: {}, pendingKey: '' });
    this.state = ParserState.ExpectKeyOrClose;
  }

  endObject() {
    this.commit(this.frames.pop()!.value);
  }

  startNumber(offset: number) {
    this.numberOffset = offset;
    this.numberChunks = [];
    this.state = ParserState.Number;
  }

  addNumberChunk(chunk: string) {
    this.numberChunks.push(chunk);
  }

  getNumberSoFar(): string {
    return this.numberChunks.join('');
  }

  startObjectKey() {
    this.parsingObjectKey = true;
    this.stringChunks = [];
    this.state = ParserState.String;
  }

  startString() {
    this.stringChunks = [];
    this.state = ParserState.String;
  }

  addStringChunk(chunk: string | Uint8Array) {
    this.stringChunks.push(chunk);
  }

  endString(buf: Uint8Array, start: number, end: number) {
    let result: string;
    if (this.stringChunks.length === 0) {
      result = decodeUtf8Slice(buf, start, end);
    } else {
      result = '';
      for (const c of this.stringChunks) {
        result += typeof c === 'string' ? c : decodeUtf8Slice(c, 0, c.length);
      }
      result += decodeUtf8Slice(buf, start, end);
    }
    if (this.parsingObjectKey) {
      this.parsingObjectKey = false;
      const frame = this.frames[this.frames.length - 1]!;
      (frame as Extract<Frame, { kind: FrameKind['Object'] }>).pendingKey =
        result;
      this.state = ParserState.ExpectColon;
    } else {
      this.commit(result);
    }
  }

  /** The current frame must be an array. */
  commitElements(elements: unknown[]) {
    const frame = this.frames[this.frames.length - 1]!;
    const array = (frame as Extract<Frame, { kind: FrameKind['Array'] }>).value;
    for (const element of elements) {
      array.push(element);
    }
    this.state = ParserState.ExpectCommaOrClose;
  }

  /** The current frame must be an object. */
  commitMembers(members: Record<string, unknown>) {
    const frame = this.frames[this.frames.length - 1]!;
    const object = (frame as Extract<Frame, { kind: FrameKind['Object'] }>)
      .value;
    for (const key of Object.keys(members)) {
      setOwnProperty(object, key, members[key]);
    }
    this.state = ParserState.ExpectCommaOrClose;
  }

  commit(value: unknown) {
    const frame = this.frames[this.frames.length - 1]!;
    switch (frame.kind) {
      case FrameKind.Root:
        frame.value = value;
        this.state = ParserState.Done;
        break;

      case FrameKind.Array:
        frame.value.push(value);
        this.state = ParserState.ExpectCommaOrClose;
        break;

      case FrameKind.Object:
        setOwnProperty(frame.value, frame.pendingKey, value);
        this.state = ParserState.ExpectCommaOrClose;
        break;
    }
  }
}

const setOwnProperty = (
  object: Record<string, unknown>,
  key: string,
  value: unknown,
): void => {
  if (key === '__proto__') {
    // Assigning `__proto__` via normal assignment would modify the
    // protoype instead of adding an own property.
    Object.defineProperty(object, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    object[key] = value;
  }
};
