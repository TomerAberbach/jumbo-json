export const Byte = {
  LeftBrace: 0x7b, // {
  RightBrace: 0x7d, // }
  LeftBracket: 0x5b, // [
  RightBracket: 0x5d, // ]
  Colon: 0x3a, // :
  Comma: 0x2c, // ,

  // String delimiters / Escape
  Quote: 0x22, // "
  Backslash: 0x5c, // \
  Solidus: 0x2f, // /

  // Whitespace (RFC 8259 sec 2)
  Space: 0x20,
  Tab: 0x09, // \t
  Newline: 0x0a, // \n
  CarriageReturn: 0x0d, // \r

  // Number
  Minus: 0x2d, // -
  Plus: 0x2b, // +
  Dot: 0x2e, // .
  Zero: 0x30, // 0
  Nine: 0x39, // 9
  LowerE: 0x65, // e
  UpperE: 0x45, // E

  // Hex digits
  LowerA: 0x61, // a
  UpperA: 0x41, // A
  UpperF: 0x46, // F

  // Keyword leads
  LowerT: 0x74, // t in true
  LowerF: 0x66, // f in false
  LowerN: 0x6e, // n in null

  // Escape continuations after backslash
  LowerB: 0x62, // b -> backspace
  LowerR: 0x72, // r -> CR
  LowerU: 0x75, // u -> unicode escape
} as const;

export const SimpleEscapeSequence: Record<number, string | undefined> = {
  [Byte.Quote]: '"',
  [Byte.Backslash]: '\\',
  [Byte.Solidus]: '/',
  [Byte.LowerB]: '\b',
  [Byte.LowerF]: '\f',
  [Byte.LowerN]: '\n',
  [Byte.LowerR]: '\r',
  [Byte.LowerT]: '\t',
};

export interface Literal {
  text: string;
  value: boolean | null;
}

/** Indexed by first byte. */
export const Literals: Record<number, Literal | undefined> = {
  [Byte.LowerT]: { text: 'true', value: true },
  [Byte.LowerF]: { text: 'false', value: false },
  [Byte.LowerN]: { text: 'null', value: null },
};
