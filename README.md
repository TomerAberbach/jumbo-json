# jumbo-json

Do you ever find yourself needing to load in some JSON which is just plain too
big? Then you try using a streaming parser and it becomes a headache
trying to find the pieces you need and stitch them together?

Try 🎉`jumbo-json`🎉! The only\* JSON library that will load in
arbitrarily\*\* large JSON files entirely in to memory for you to use without
any headache.

## When should I use this?

V8's string size cap (~512 MB) means `JSON.parse` throws a `RangeError` on
large inputs before it even starts parsing. jumbo-json reads straight from bytes
so that limit doesn't apply.

jumbo-json passes the document to `JSON.parse` in pieces, so it is nearly as fast
as `JSON.parse` when the pieces are large. When the input size is known and small
enough, jumbo-json passes the whole document to `JSON.parse` instead.

## Usage

jumbo-json exposes these methods:

- **`JumboJSON.parse`**: synchronous, accepts a `string`, `Uint8Array`, or `Iterable<Uint8Array>`
- **`JumboJSON.parseAsync`**:
  asynchronous, accepts a [`ReadableStream<Uint8Array>`](https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream) or [`Blob`](https://developer.mozilla.org/en-US/docs/Web/API/Blob)
- **`JumboJSON.parsePartial`** and **`JumboJSON.parsePartialAsync`**: the same, for [incomplete documents](#parse-an-incomplete-document)

Passing a `Blob` to `parseAsync` is preferred over a stream because [its size is known](https://developer.mozilla.org/en-US/docs/Web/API/Blob/size) ahead of time.

### Parse from a file (Node.js, zero-copy)

Use [`openAsBlob`](https://nodejs.org/api/fs.html#fsopenasblobpath-options) with `parseAsync`:

```js
import { JumboJSON } from 'jumbo-json';
import { openAsBlob } from 'node:fs';

const blob = await openAsBlob('/path/to/huge.json');
const data = await JumboJSON.parseAsync(blob);
```

Or use `readFileSync` with the synchronous `parse`:

```js
import { JumboJSON } from 'jumbo-json';
import { readFileSync } from 'node:fs';

const bytes = readFileSync('/path/to/huge.json');
const data = JumboJSON.parse(bytes);
```

### Parse from a fetch response (browser / edge)

```js
import { JumboJSON } from 'jumbo-json';

const response = await fetch('/path/to/data.json');
const data = await JumboJSON.parseAsync(response.body);
```

### Automatic fallback to `JSON.parse`

When the input size is at or below `streamingThreshold` (default: just under 512 MiB),
`jumbo-json` buffers the input and delegates to `JSON.parse` automatically —
so you can use a single code path regardless of payload size.

If you know the size ahead of time but can't create a `Blob`, pass a `sizeHint`:

```js
import { JumboJSON } from 'jumbo-json';
import { open, stat } from 'node:fs/promises';

const { size } = await stat('/path/to/data.json');
const handle = await open('/path/to/data.json');
try {
  const data = await JumboJSON.parseAsync(handle.readableWebStream(), {
    sizeHint: size,
  });
} finally {
  await handle.close();
}
```

Override `streamingThreshold` to change the cutoff:

```js
// Always use the native parser (never stream)
const data = await JumboJSON.parseAsync(stream, {
  sizeHint: payloadBytes,
  streamingThreshold: Infinity,
});
```

The same `sizeHint` and `streamingThreshold` options work with the synchronous `parse` when passing an `Iterable<Uint8Array>`:

```js
const data = JumboJSON.parse(iterableOfChunks, {
  sizeHint: totalBytes,
  streamingThreshold: Infinity,
});
```

### Parse an incomplete document

Use `parsePartial`, or `parsePartialAsync` for a `Blob` or stream, when the
document may be cut off:

```js
JumboJSON.parsePartial('{"users":[{"id":1,"name":"Al');
// { complete: false, value: { users: [{ id: 1 }] }, path: ['users', 0] }

JumboJSON.parsePartial('{"users":[{"id":1,"name":"Al"}]}');
// { complete: true, value: { users: [{ id: 1, name: 'Al' }] } }
```

`complete` is whether the document has ended, so that only whitespace could follow
it.

`path` contains the keys and indexes from `value` to the innermost array or object
that has not ended. Here `users[0]` is missing at least its `name`. The path of
`{"users":[{"id":1},` is `['users']`, because every user in it is complete. The
path is empty when only `value` itself has not ended.

Incomplete arrays and objects are kept. An incomplete string or number is
dropped, and an incomplete `true`, `false`, or `null` is completed:

| Input     | `value`     | Reason                                |
| --------- | ----------- | ------------------------------------- |
| `[1,2,3`  | `[1,2]`     | `3` could become `32`                 |
| `[1,2,3,` | `[1,2,3]`   | The comma ends the number             |
| `["ab`    | `[]`        | The string could have more characters |
| `[tru`    | `[true]`    | Only `true` starts with `tru`         |
| `{"a":`   | `{}`        | The key has no value yet              |
| `12`      | `undefined` | `12` could become `123`               |

Input that no continuation would make valid, such as `[1,]`, throws a
`SyntaxError`. `parsePartialAsync` also rejects if the stream errors, such as when
a connection drops.

Both methods [fall back to `JSON.parse`](#automatic-fallback-to-jsonparse) with the
same `sizeHint` and `streamingThreshold` options, so a complete document parses
nearly as fast as with `parse`. An incomplete document is parsed twice and takes
more memory. Set `streamingThreshold` to `0` when most documents are incomplete.

### Parse from a stream

```js
import { JumboJSON } from 'jumbo-json';

const stream = new ReadableStream({
  /* ... */
});
const data = await JumboJSON.parseAsync(stream);
```

---

\* - there's probably others out there

\*\* - within reason. I didn't invent infinite memory
