export type Outcome = { value: unknown } | 'threw';

export const outcomeOf = (parse: () => unknown): Outcome => {
  try {
    return { value: parse() };
  } catch {
    return 'threw';
  }
};
