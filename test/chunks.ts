import { ChunkParser } from '../src/chunk-parser.ts';

const encoder = new TextEncoder();

export function* strToIterable(
  text: string,
  chunkSize: number = 4,
): Iterable<Uint8Array> {
  const encoded = encoder.encode(text);
  for (let i = 0; i < encoded.length; i += chunkSize) {
    yield encoded.subarray(i, i + chunkSize);
  }
}

const pushChunks = (text: string, chunkSize?: number): ChunkParser => {
  // Joining would keep values from spanning chunks
  const parser = new ChunkParser({ minJoinedLength: 0 });
  for (const chunk of strToIterable(text, chunkSize)) {
    parser.push(chunk);
  }
  return parser;
};

export const parseInChunks = (text: string, chunkSize?: number): unknown =>
  pushChunks(text, chunkSize).finish();

export const parsePartialInChunks = (
  text: string,
  chunkSize?: number,
): unknown => pushChunks(text, chunkSize).finishPartial(Infinity);
