export type Outcome = { value: unknown } | 'threw';

export const outcomeOf = async (parse: () => unknown): Promise<Outcome> => {
  try {
    return { value: await parse() };
  } catch {
    return 'threw';
  }
};
