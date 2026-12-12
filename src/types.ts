export const FrameKind = {
  Root: 0,
  Array: 1,
  Object: 2,
} as const;
export type FrameKind = typeof FrameKind;

export type Frame =
  | {
      kind: FrameKind['Root'];
      value: unknown;
    }
  | {
      kind: FrameKind['Array'];
      value: unknown[];
    }
  | {
      kind: FrameKind['Object'];
      value: Record<string, unknown>;
      pendingKey: string;
    };

export const ParserState = {
  ExpectValue: 0,
  ExpectKeyOrClose: 1,
  ExpectKey: 2,
  ExpectColon: 3,
  ExpectCommaOrClose: 4,
  Number: 5,
  String: 6,
  Done: 7,
  ExpectValueOrClose: 8,
  ExpectByteOrderMarkOrValue: 9,
} as const;
export type ParserState = typeof ParserState;

export type PartialResult<T> =
  /** Only whitespace could follow the input. */
  | { complete: true; value: T }
  | {
      complete: false;
      /** `undefined` when the document has no value yet. */
      value: unknown;
      /**
       * The keys and indexes from `value` to the innermost array or object that
       * has not ended. Every array and object outside this path is complete.
       *
       * Empty when that is `value` itself, or when no array or object is open.
       */
      path: (string | number)[];
    };
