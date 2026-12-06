import * as fc from 'fast-check';

const stringContent = fc.oneof(
  fc
    .string({ unit: 'binary', maxLength: 3 })
    .map((string) => JSON.stringify(string).slice(1, -1)),
  fc.constantFrom('\\ud83d', '\\ude00', '\\u00E9', '\\/', '﻿'),
);

const string = fc
  .array(stringContent, { maxLength: 6 })
  .map((contents) => `"${contents.join('')}"`);

const number = fc.oneof(
  fc.double({ noNaN: true, noDefaultInfinity: true }).map(String),
  fc.constantFrom('-0', '1E+2', '1.50e-3', '1e999', '9007199254740993'),
);

const whitespace = fc.constantFrom('', ' ', '\n\t', '\r\n');

/** JSON text, including forms that `JSON.stringify` never emits. */
export const jsonText: fc.Arbitrary<string> = fc.letrec<{
  value: string;
  array: string;
  object: string;
}>((tie) => ({
  value: fc
    .tuple(
      whitespace,
      fc.oneof(
        { depthSize: 'small' },
        string,
        number,
        fc.constantFrom('true', 'false', 'null'),
        tie('array'),
        tie('object'),
      ),
      whitespace,
    )
    .map((parts) => parts.join('')),
  array: fc
    .array(tie('value'), { maxLength: 5 })
    .map((elements) => `[${elements.join(',')}]`),
  object: fc
    .array(fc.tuple(whitespace, string, whitespace, tie('value')), {
      maxLength: 5,
    })
    .map(
      (members) =>
        `{${members
          .map(
            ([before, key, after, value]) => before + key + after + ':' + value,
          )
          .join(',')}}`,
    ),
})).value;

/** JSON text with one character replaced, inserted, or deleted. */
export const corruptedJsonText: fc.Arbitrary<string> = fc
  .tuple(
    jsonText,
    fc.nat(),
    fc.constantFrom('', ...',:[]{}"\\-.e0 é\n'),
    fc.constantFrom(0, 1),
  )
  .map(([text, position, inserted, deleteCount]) => {
    const chars = [...text];
    chars.splice(position % (chars.length + 1), deleteCount, inserted);
    return chars.join('');
  });
