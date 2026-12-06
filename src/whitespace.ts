import { Byte } from './constants.ts';

export const skipWhitespace = (
  buf: Uint8Array,
  index: number,
  end: number,
): number => {
  while (index < end) {
    const char = buf[index];
    if (
      char !== Byte.Space &&
      char !== Byte.Tab &&
      char !== Byte.Newline &&
      char !== Byte.CarriageReturn
    ) {
      return index;
    }
    index += 1;
  }
  return index;
};
