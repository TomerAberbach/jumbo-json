import type { PartialResult } from './types.ts';

/** Returns `undefined` when `JSON.parse` rejects `input`. */
export const parseNatively = (input: string | Uint8Array): unknown => {
  try {
    return JSON.parse(
      typeof input === 'string' ? input : new TextDecoder().decode(input),
    );
  } catch {
    // The input is incomplete or invalid, or exceeds the engine's string size
    // limit.
    return undefined;
  }
};

/**
 * Returns `undefined` when `input` is longer than `maxLength`, or when
 * `JSON.parse` cannot tell that it is complete.
 */
export const parseCompleteNatively = <T>(
  input: string | Uint8Array,
  maxLength: number,
): PartialResult<T> | undefined => {
  if (input.length > maxLength) {
    return undefined;
  }

  const value = parseNatively(input);
  // More digits could follow a number
  return value === undefined || typeof value === 'number'
    ? undefined
    : { complete: true, value: value as T };
};
