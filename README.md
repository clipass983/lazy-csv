# lazy-csv

[日本語](README.ja.md)

**[Live demo](https://clipass983.github.io/lazy-csv/)** — generate a million-row CSV in your browser and jump around it.

Read and edit UTF-8 CSV by byte range on Node.js 22+ or via the browser API. ESM, no runtime dependencies. MIT © 2026 clipasu.

## Quick start

Run `npm install lazy-csv`. The defaults work for typical files. For browsers, use `lazy-csv/browser` as shown below.

### Node.js

```js
import { withCsv } from 'lazy-csv'

await withCsv('large.csv', async table => {
  table.appendRow(['Kyoto', '7'])
  await table.save('edited.csv')
})
```

`withCsv(path, fn, options?)` returns the callback result and closes the table even on error. Await all I/O inside the callback. Use `openCsv` for manual lifetime control.

Node-only `save(path)` saves a snapshot taken at call time and leaves the table open. It never overwrites an existing path, including the input. It writes a temporary file in the destination directory and publishes it only when complete, requiring hard-link support. A crash or cleanup failure can leave a temporary directory. Cleanup errors reject the promise even if publication succeeded.

`openCsv` rejects directory paths with `EISDIR`.

## Browser entry point

Use `lazy-csv/browser` with a tool that resolves package subpaths. The synchronous `openBlob` accepts a File or Blob. Pass a `WritableStream<Uint8Array>` as the destination.

```js
import { openBlob } from 'lazy-csv/browser'

export async function edit(file, destination) {
  const table = openBlob(file)
  try {
    table.appendRow(['Kyoto', '7'])
    await table.stream().pipeTo(destination)
  } finally {
    await table.close()
  }
}
```

`BlobSource` slices only requested ranges. You can also use `new LazyTable(new BlobSource(file), options)`. Output is pulled on demand. Cancel the reader if stopping early. **Tested with File, Blob and Web Streams on Node.js. Bundled with Bun for the browser target. All 8 real-browser checks passed.**

## From a checkout

```sh
npm ci
npm test
npm run example
```

The prepare script runs `npm run build` for source and Git installs. Keep dev dependencies and lifecycle scripts enabled for this step.

## Read a range and cap source row size

Both entry points export the types `Options`, `Source`, `RowId`, `Row`, `RowRange`, `CsvErrorCode` and the error classes `RowTooLargeError` and `CsvSyntaxError`. This example searches up to 100 rows after the header and stops at the first match.

```js
import { openCsv, RowTooLargeError } from 'lazy-csv'

const table = await openCsv('large.csv', { maxRowBytes: 8 * 1024 * 1024 })
try {
  for await (const { id, cells } of table.rows({ start: 1, end: 101 })) {
    if (cells[0] === 'Tokyo') {
      console.log(id, cells)
      break
    }
  }
} catch (error) {
  if (!(error instanceof RowTooLargeError)) throw error
  console.warn(error.id, error.bytes, error.limit)
} finally {
  await table.close()
}
```

- `rows({ start, end, signal })` is a lazy async iterator over visible rows. Defaults are 0 and EOF. The end is exclusive. Bounds must be nonnegative safe integers with start ≤ end. An empty range reads nothing. Reaching EOF ends iteration, even if start is beyond EOF.
- Iteration starts on the first pull. Replacements are allowed between pulls. Insert, append or delete invalidates the iterator and the next attempt to fetch a row throws. Restart with the desired positions. Use `break` to stop, or pass an AbortSignal. Aborting is cooperative between reads and rows. It cannot interrupt an in-flight read or synchronous work.
- `maxRowBytes` is an optional nonnegative safe integer. By default there is no extra cap. Before allocating a whole original row for decoding, `getRow` and `rows` compare its byte length (including the first BOM and LF or CRLF) against the limit. A larger row throws `RowTooLargeError`, ending that iteration. Its `id` can be used to replace or delete the row. Indexing still scans for boundaries, so later rows remain accessible. This limit does not cover edited cells, cache blocks, output or total process memory.

## Rows and output

- `getRow(n)` uses zero-based positions after edits, including the header. Out-of-range requests reject with RangeError. Pass the issued ID object back to the same table. Compare original rows by `id.start` and inserted rows by `id.added`. Do not clone IDs.
- Pass an optional AbortSignal with `getRow(n, { signal })`. Cancellation rejects with `signal.reason` when checked at dequeue, between reads, before retry or before returning a row. It cannot skip the queue or interrupt a pending read or synchronous parsing.
- Edits are synchronous and take one or more string cells. Both insertion methods return editable, deletable IDs. `insertBefore` inherits the anchor group’s line ending, falling back to LF. Replacement preserves the original terminator.
- `appendRow` works on empty files and performs no reads. Looking up an appended row by number requires finding the original EOF. Append keeps the original final LF or CRLF style. Without a final newline, new rows are separated with LF and the last stays unterminated. After a literal trailing CR the separator is CRLF to preserve that CR.
- `stream()` captures a snapshot at call time and returns a Node Readable or a browser `ReadableStream<Uint8Array>`. Unedited ranges retain their bytes. Saving requires writing the whole result to a separate destination. Keep the input immutable. Row reads are serialized. If edits shift the requested position during a seek, `getRow` resolves it again. Await reads before editing for predictable ordering. Finish or cancel streams before calling `await table.close()`. Closing drains accepted row requests and active input reads, and rejects new row requests, edits and streams.

## Delimiters and input validation

Both entry points accept `delimiter` and `strict`. The default delimiter is a comma. Use `'\t'` for tab-separated data or `';'` for a semicolon. A delimiter must be one tab or one printable ASCII character (space through tilde) other than a double quote. The same delimiter applies to indexing, reading and writing edited cells. No delimiter is inferred from the file name.

```js
import { openCsv, CsvSyntaxError } from 'lazy-csv'

const table = await openCsv('data.tsv', { delimiter: '\t', strict: true })
try {
  const originalRows = await table.validate()
  console.log(originalRows)
  if (originalRows) console.log((await table.getRow(0)).cells)
} catch (error) {
  if (!(error instanceof CsvSyntaxError)) throw error
  console.error(error.code, error.rowIndex, error.byteOffset)
} finally {
  await table.close()
}
```

- **Default** (`strict: false`). LF and CRLF end records. Only a double quote at the exact start of a field opens a quoted field. Quotes in `12"` and ` "x"` are literal. A suffix after a closing quote and a lone CR are data. An unclosed quoted field throws during a seek to EOF. Malformed UTF-8 is decoded with replacement characters. Raw streaming preserves the original bytes. With appended rows, the stream rejects an unclosed quote at EOF before emitting the append.
- **Strict** (`strict: true`). Check UTF-8 and CSV syntax while locating rows, including any skipped records. Reject bare quotes, any suffix after a closing quote, and lone CR outside quotes. Reject unpaired UTF-16 surrogates in edits with TypeError. Both modes preserve whitespace, embedded newlines in quotes, and the initial UTF-8 BOM. Doubled quotes inside quotes decode to one. A BOM-only file has zero records. If prefix deletion exposes a literal U+FEFF, output adds a BOM to protect that character. Column counts can vary.
- **Preflight**. `await table.validate({ signal })` or `await table.validate()` strictly checks the entire original input and returns its original row count, excluding edits. It does not materialize rows or enforce `maxRowBytes`. In strict mode it extends the verified index to EOF. In default mode each call scans separately from byte zero without changing the regular index. Cancellation follows the same rules as `rows()`.
- **Output**. Strict streams check the remaining unverified input as it is consumed. An error can arrive after earlier chunks have been delivered. If malformed input must be caught before writing, call `validate()` first and keep the input immutable. Stream checks do not advance the index.
- **Diagnostics**. Both entry points export `CsvSyntaxError` and the type `CsvErrorCode`. The first detected issue reports a zero-based original logical `rowIndex` and absolute `byteOffset` including any BOM. Codes are `BARE_QUOTE`, `AFTER_QUOTE`, `BARE_CR`, `INVALID_UTF8` and `UNCLOSED_QUOTE`. The offset identifies the offending byte (the CR for a lone CR), or the file size for an incomplete sequence or missing closing quote at EOF.

## Resources and limits

Defaults are `indexBudgetBytes = 8388608`, `cacheBytes = 65536`, `recentRows = 0`.

- `indexBudgetBytes` is a ceiling. Reserve at least one 24-byte fixed checkpoint plus 24 bytes per requested recent row. Each fixed checkpoint uses 17 bytes of array storage within its 24-byte budget. Checkpoints are at least 64 bytes apart. Recent entries are capped by file size in bytes. `stats()` reports actual index array bytes, bytes read, bytes scanned and original rows indexed. One block of at most `cacheBytes` is cached. On cache misses, reads use blocks of at most 4 KiB when rescanning indexed data with a stride of at most 2 KiB or decoding a source row of at most 4 KiB.
- Individual rows, edit history retained for output, snapshots and temporary buffers need additional memory. An AVL tree tracks structural edits. Replacement looks up inserted and appended rows directly by ID. Each group stores added rows in blocks of up to 256. Interior insertions and deletions move rows locally and update subsequent block offsets. A single huge row can exceed array or string limits. No persistent index or concurrent input changes.
- For custom input use `new LazyTable(source, options)`. Source must remain immutable. Reads reject detected changes to `size`. Source supplies a safe integer `size`, async `read(offset, length)` returning up to length bytes as Uint8Array, and optional async `close()`. Short reads are retried. Zero bytes before EOF raise an error. Concurrent use requires independent positional reads.

## Benchmarks in the repository

Use `npm run bench:dialect` for a 32 MiB comparison of default reads, strict reads and validation. Use `npm run bench:range` for 50,000 appends, 2,000 replacements and sequential reads from an 8 MiB file. Run `npm run bench:final` for interleaved edits, 50,000 appends and a 64 MiB real file. Use `npm run review` for in-memory scanning and 20,000 edits. `npm run bench` temporarily creates up to 10 GiB in the working directory. Set one variable to 1 to select a subset.

- `SMALL_ONLY` — 64 MiB export and access patterns
- `EXPORT_ONLY` — 64 MiB export
- `PREFIX_ONLY` — 10 GiB first edit
- `FULL_ONLY` — 10 GiB last row and complete export

