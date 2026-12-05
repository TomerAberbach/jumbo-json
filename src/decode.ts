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
