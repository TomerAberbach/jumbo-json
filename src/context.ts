import type { Frame } from './types.ts';
import { decodeUtf8Slice } from './decode.ts';
import { FrameKind, ParserState } from './types.ts';

export class ParserContext {
  chunkBaseOffset: number;
  numberOffset: number;
  frames: Frame[];
  state: ParserState[keyof ParserState];
  private stringChunks: string[];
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

  get rootValue(): unknown {
    return this.frames[0]!.value;
  }

  get isInArray() {
    return this.frames[this.frames.length - 1]?.kind === FrameKind.Array;
  }

  /** The keys and indexes from the root value to the current array or object. */
  get path(): (string | number)[] {
    const path: (string | number)[] = [];
    // The last frame has no unfinished child
    for (let i = 1; i < this.frames.length - 1; i++) {
      const frame = this.frames[i]!;
      if (frame.kind === FrameKind.Array) {
        // A child is pushed once it ends
        path.push(frame.value.length);
      } else if (frame.kind === FrameKind.Object) {
        path.push(frame.pendingKey);
      }
    }
    return path;
  }

  startArray() {
    this.frames.push({ kind: FrameKind.Array, value: [] });
    this.state = ParserState.ExpectValueOrClose;
  }

  startObject() {
    this.frames.push({ kind: FrameKind.Object, value: {}, pendingKey: '' });
    this.state = ParserState.ExpectKeyOrClose;
  }

  endContainer() {
    this.commit(this.frames.pop()!.value);
  }

  endContainers() {
    while (this.frames.length > 1) {
      this.endContainer();
    }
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

  addStringChunk(chunk: string) {
    this.stringChunks.push(chunk);
  }

  endString(buf: Uint8Array, start: number, end: number) {
    let result: string;
    if (this.stringChunks.length === 0) {
      result = decodeUtf8Slice(buf, start, end);
    } else {
      result = '';
      for (const c of this.stringChunks) {
        result += c;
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
  if (key in Object.prototype) {
    // Assignment would call an inherited setter, such as that of `__proto__`,
    // or throw for an inherited read-only property.
    Object.defineProperty(object, key, {
      // A descriptor must not inherit `get` or `set` from `Object.prototype`
      __proto__: null,
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    } as PropertyDescriptor);
  } else {
    object[key] = value;
  }
};
