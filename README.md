# LazyTable

[日本語](README.ja.md)

Read and edit UTF-8 CSV by byte range on Node.js 22+ or via the browser API. ESM, no runtime dependencies. MIT © 2026 clipasu.

## From a checkout

```sh
npm ci
npm test
npm run example
```

The prepare script runs `npm run build` for source and Git installs. Keep dev dependencies and lifecycle scripts enabled for this step.

## Node.js example with default settings

```js
import { openCsv } from 'lazytable'
import { pipeline } from 'node:stream/promises'
import { createWriteStream } from 'node:fs'

const table = await openCsv('large.csv', {
  indexBudgetBytes: 8 * 1024 * 1024,
  cacheBytes: 65536,
  recentRows: 0
})
try {
  const row = await table.getRow(10)
  table.replaceRow(row.id, ['Tokyo', '42'])
  const extra = table.insertBefore(row.id, ['大阪', '3'])
  table.deleteRow(extra)
  table.appendRow(['Kyoto', '7'])
  await pipeline(table.stream(), createWriteStream('edited.csv', { flags: 'wx' }))
} finally {
  await table.close()
}
```

## Browser entry point

Use `lazytable/browser` with a tool that resolves package subpaths. The synchronous `openBlob` accepts a File or Blob. Pass a `WritableStream<Uint8Array>` as the destination.

```js
import { openBlob } from 'lazytable/browser'

export async function edit(file, destination) {
  const table = openBlob(file, { cacheBytes: 65536 })
  try {
    table.appendRow(['Kyoto', '7'])
    await table.stream().pipeTo(destination)
  } finally {
    await table.close()
  }
}
```

`BlobSource` slices only requested ranges. You can also use `new LazyTable(new BlobSource(file), options)`. Output is pulled on demand. Cancel the reader if stopping early. **Tested with File, Blob and Web Streams on Node.js. Bundled with Bun for the browser target. Real browsers remain untested.**

## Read a range and cap source row size

Both entry points export `Row`, `RowRange` and `RowTooLargeError`. This example searches up to 100 rows after the header and stops at the first match.

```js
import { openCsv, RowTooLargeError } from 'lazytable'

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
- Edits are synchronous and take one or more string cells. Both insertion methods return editable, deletable IDs. `insertBefore` inherits the anchor group’s line ending, falling back to LF. Replacement preserves the original terminator.
- `appendRow` works on empty files and performs no reads. Looking up an appended row by number requires finding the original EOF. Append keeps the original final LF or CRLF style. Without a final newline, new rows are separated with LF and the last stays unterminated. After a literal trailing CR the separator is CRLF to preserve that CR.
- `stream()` captures a snapshot at call time and returns a Node Readable or a browser `ReadableStream<Uint8Array>`. Unedited ranges retain their bytes. Saving requires writing the whole result to a separate destination. Keep the input immutable. Reads are serialized. Await them before editing. Finish or cancel streams before calling `await table.close()`. Closing drains accepted row requests and active input reads, and rejects new row requests, edits and streams.

## CSV rules

Comma delimiter, LF or CRLF. Only a double quote at the exact start of a field opens a quoted field. In `12"` and ` "x"` quotes are literal. Spaces and tabs are never trimmed. Inside quotes, doubled quotes decode to one quote and newlines remain data. Text after a closing quote is retained until the comma or record end. Unclosed quoted fields throw on scanning to EOF. A leading UTF-8 BOM is preserved on output. BOM-only input has zero rows. If deleting a prefix exposes a literal U+FEFF at byte zero, a BOM is added to preserve that character on reload. This is not a strict validator.

## Resources and limits

- `indexBudgetBytes` is a ceiling. Reserve at least one 24-byte fixed checkpoint plus 24 bytes per requested recent row. Checkpoints are at least 64 bytes apart. Recent entries are capped by file size in bytes. `stats()` reports actual index array bytes, bytes read, bytes scanned and original rows indexed. One block of at most `cacheBytes` is cached. Short indexed seeks use blocks of at most 4 KiB.
- Individual rows, edit history retained for output, snapshots and temporary buffers need additional memory. An AVL tree tracks structural edits. Replacing an appended row uses a direct ID lookup. Inserting or deleting inside a group and replacing an insertion before an original row can take linear time. A single huge row can exceed array or string limits. No persistent index or concurrent input changes.
- For custom input use `new LazyTable(source, options)`. Source supplies a safe integer `size`, async `read(offset, length)` returning up to length bytes as Uint8Array, and optional async `close()`. Short reads are retried. Zero bytes before EOF raise an error. Concurrent use requires independent positional reads.

## Benchmarks in the repository

Use `npm run bench:range` for 50,000 appends, 2,000 replacements and sequential reads from an 8 MiB file. Run `npm run bench:final` for interleaved edits, 50,000 appends and a 64 MiB real file. Use `npm run review` for in-memory scanning and 20,000 edits. `npm run bench` temporarily creates up to 10 GiB in the working directory. Set one variable to 1 to select a subset. See ASTRA_REPORT.md for measurements.

- `SMALL_ONLY` — 64 MiB export and access patterns
- `EXPORT_ONLY` — 64 MiB export
- `PREFIX_ONLY` — 10 GiB first edit
- `FULL_ONLY` — 10 GiB last row and complete export

