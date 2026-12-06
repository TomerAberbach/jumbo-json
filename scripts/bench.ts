import { Session } from 'node:inspector/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { JumboJSON } from '../src/index.ts';

const encoder = new TextEncoder();

function* toChunks(bytes: Uint8Array, chunkSize: number): Iterable<Uint8Array> {
  for (let i = 0; i < bytes.length; i += chunkSize) {
    yield bytes.subarray(i, i + chunkSize);
  }
}

const toStream = (chunks: Iterable<Uint8Array>): ReadableStream<Uint8Array> => {
  const iterator = chunks[Symbol.iterator]();
  return new ReadableStream({
    pull: (controller) => {
      const { done, value } = iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
  });
};

type Document = { bytes: Uint8Array; chunkSize: number };

/** Many small documents in tiny chunks, where most keys are unique. */
const randomDocuments = (): Document[] =>
  fc.sample(
    fc
      .tuple(
        fc.jsonValue({ depthSize: 'xlarge' }),
        fc.integer({ min: 1, max: 50 }),
      )
      .map(([value, chunkSize]) => ({
        bytes: encoder.encode(JSON.stringify(value)),
        chunkSize,
      })),
    { seed: 42, numRuns: 5_000 },
  );

/** One large array of same-shaped records, in the chunk size of a file stream. */
const recordDocuments = (): Document[] => {
  const word = fc.constantFrom(
    ...'lorem ipsum dolor sit amet café naïve 日本語 "quoted" line\nbreak'.split(
      ' ',
    ),
  );
  const words = (maxLength: number) =>
    fc
      .array(word, { minLength: 1, maxLength, size: 'max' })
      .map((parts) => parts.join(' '));
  const record = fc.record({
    id: fc.nat(),
    uuid: fc.uuid(),
    name: words(3),
    active: fc.boolean(),
    score: fc.double({ min: 0, max: 100 }),
    parent: fc.option(fc.nat()),
    createdAt: fc.nat().map((seconds) => new Date(seconds * 1000)),
    tags: fc.array(word, { maxLength: 4 }),
    address: fc.record({
      street: words(4),
      zip: fc.nat(99_999).map(String),
      location: fc.record({
        latitude: fc.double({ min: -90, max: 90 }),
        longitude: fc.double({ min: -180, max: 180 }),
      }),
    }),
    bio: words(30),
    history: fc.array(
      fc.record({ timestamp: fc.nat(), type: word, amount: fc.nat(10_000) }),
      { maxLength: 4 },
    ),
  });
  const records = fc.sample(record, { seed: 42, numRuns: 60_000 });
  const document = {
    bytes: encoder.encode(JSON.stringify(records)),
    chunkSize: 64 * 1024,
  };
  return [document, document, document, document];
};

/**
 * Rows of many short values and one long string, in the chunk size of a network
 * packet.
 */
const packetDocuments = (): Document[] => {
  const row = [...Array<number>(90).fill(1), 'x'.repeat(1200)];
  const document = {
    bytes: encoder.encode(JSON.stringify(Array<unknown>(4_000).fill(row))),
    chunkSize: 1400,
  };
  return Array<Document>(10).fill(document);
};

const workloads: Record<string, () => Document[]> = {
  random: randomDocuments,
  records: recordDocuments,
  packets: packetDocuments,
};

const workloadName = process.argv[2] ?? 'random';
const workload = workloads[workloadName];
if (workload === undefined) {
  throw new Error(
    `Expected one of ${Object.keys(workloads).join(', ')}, found ${workloadName}`,
  );
}

const parsers: Record<string, (document: Document) => unknown> = {
  jumbo: ({ bytes, chunkSize }) => JumboJSON.parse(toChunks(bytes, chunkSize)),
  stream: ({ bytes, chunkSize }) =>
    JumboJSON.parseAsync(toStream(toChunks(bytes, chunkSize))),
  native: ({ bytes }) => JSON.parse(new TextDecoder().decode(bytes)),
};

const parserName = process.argv[3] ?? 'jumbo';
const parse = parsers[parserName];
if (parse === undefined) {
  throw new Error(
    `Expected one of ${Object.keys(parsers).join(', ')}, found ${parserName}`,
  );
}

const documents = workload();

const session = new Session();
session.connect();
await session.post('Profiler.enable');
await session.post('Profiler.start');

for (const document of documents) {
  await parse(document);
}

const { profile } = await session.post('Profiler.stop');
session.disconnect();

mkdirSync('profiles', { recursive: true });
writeFileSync('profiles/bench.cpuprofile', JSON.stringify(profile));
