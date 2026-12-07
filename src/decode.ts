const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

// `TextDecoder.decode` has a large fixed per-call overhead, which dominates
// for the short slices produced by keys, numbers, and escape sequences.
// Decode short ASCII-only slices manually and fall back to `TextDecoder` for
// long or non-ASCII ones.
const MAX_MANUAL_DECODE_LENGTH = 48;

export const decodeUtf8Slice = (
  buf: Uint8Array,
  start: number,
  end: number,
): string => {
  if (end - start > MAX_MANUAL_DECODE_LENGTH) {
    return decoder.decode(buf.subarray(start, end));
  }
  let result = '';
  for (let i = start; i < end; i++) {
    const byte = buf[i]!;
    if (byte >= 0x80) {
      return decoder.decode(buf.subarray(start, end));
    }
    result += String.fromCharCode(byte);
  }
  return result;
};

/**
 * Returns `end`, or the start of the UTF-8 sequence that `end` truncates.
 */
export const completeUtf8End = (
  buf: Uint8Array,
  start: number,
  end: number,
): number => {
  const earliestLead = Math.max(start, end - 3);
  for (let i = end - 1; i >= earliestLead; i--) {
    const byte = buf[i]!;
    if (isContinuationByte(byte)) continue;

    const sequenceLength =
      byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return i + sequenceLength > end ? i : end;
  }
  return end;
};

export const characterAt = (
  buf: Uint8Array,
  start: number,
  end: number,
): string => {
  const maxCharEnd = Math.min(start + 4, end);
  let charEnd = start + 1;
  while (charEnd < maxCharEnd && isContinuationByte(buf[charEnd]!)) {
    charEnd++;
  }
  return decodeUtf8Slice(buf, start, charEnd);
};

export const isContinuationByte = (byte: number): boolean =>
  byte >= 0x80 && byte < 0xc0;
