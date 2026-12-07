import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChunkParser } from '../src/chunk-parser.ts';

const encoder = new TextEncoder();

test('large chunk after an incomplete token is parsed without being copied', () => {
  const parser = new ChunkParser();
  parser.push(encoder.encode('[tru'));
  const chunk = encoder.encode(`e${' '.repeat(16 * 1024 * 1024)}]`);
  const bytesBefore = process.memoryUsage().arrayBuffers;

  parser.push(chunk);

  const allocatedBytes = process.memoryUsage().arrayBuffers - bytesBefore;
  assert.ok(allocatedBytes < chunk.length / 2, `allocated ${allocatedBytes}`);
  assert.deepEqual(parser.finish(), [true]);
});

test('error in a large chunk after an incomplete token contains the whole character', () => {
  const parser = new ChunkParser();
  parser.push(encoder.encode('[tru'));
  const spaces = ' '.repeat(14);
  const chunk = encoder.encode(`e${spaces}é`.padEnd(64 * 1024));

  assert.throws(() => parser.push(chunk), { message: /found 'é'$/ });
});
