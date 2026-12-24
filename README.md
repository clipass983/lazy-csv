# lazy-csv

[日本語](README.ja.md)

lazy-csv reads and edits rows in a large UTF-8 CSV or TSV without loading the whole file into memory. Opening a file reads no data. The first access scans up to the requested row and builds a sparse index; later accesses use the index to jump directly, including backwards. Rows can be replaced, inserted, or deleted, and the result written out as a stream or a new file.

For a single sequential pass, a forward-only parser is simpler. For a small file whose cells are used repeatedly, loading everything into an array is faster.

Node.js 22+ and browsers · ESM · No runtime dependencies · [Live demo](https://clipass983.github.io/lazy-csv/) · MIT

## Install

`npm install lazy-csv`

### Node.js

Run each example as a separate ES module, in order, in an empty directory. If a filename is taken, pick a new one.

```js
import { writeFile } from 'node:fs/promises'
import { withCsv } from 'lazy-csv'

await writeFile('large.csv', 'city,value\nTokyo,1\n', { flag: 'wx' })
await withCsv('large.csv', async table => {
  const { id, cells } = await table.getRow(1)
  console.log(cells)
  table.insertBefore(id, ['Osaka', '3'])
  table.replaceRow(id, ['Tokyo', '2'])
  table.appendRow(['Kyoto', '7'])
  await table.save('edited.csv')
})
```

After the insert, Tokyo moves from row 1 to row 2. Its ID still points to Tokyo, even for `deleteRow(id)`.

`withCsv(path, fn, options?)` returns what `fn` returns and closes the table even if `fn` throws. Await all I/O inside `fn`. With `openCsv`, you close the table yourself.

Node’s `save(path)` snapshots the table when called and leaves it open. `close()` waits for saves already started. Await each save to catch its own errors. A save writes a temporary file in the destination directory, then creates a hard link at the requested path. This requires hard links and never overwrites a file, including the input. A crash or failed cleanup can leave a temporary directory. Cleanup failures emit a Node warning and leave the save result unchanged.

On Node with `await using` support, `await using table = await openCsv(path)` calls `close()` on scope exit. Finish or cancel streams first.

Node’s `openCsv` and `withCsv` accept `checkFileChanges: true` in their options (`FileOptions`). This adds a stat call after each file read and rejects if the open file’s size or modification time differs from when it was opened. It is off by default. Cached reads, path replacements and changes with matching metadata can go undetected. Keep the input immutable.

`openCsv` rejects directory paths with `EISDIR`.

## Browser

Your bundler must resolve `lazy-csv/browser`. `openBlob` takes a File or Blob and returns immediately. Here `destination` is a `WritableStream<Uint8Array>`.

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

`BlobSource` slices only requested ranges. You can also use `new LazyTable(new BlobSource(file), options)`. Output is pulled on demand. Cancel the reader if stopping early.

## Search up to 100 rows after the header

I stop at the first Tokyo row and cap each source row at 8 MiB. Both entry points export `RowTooLargeError`, `CsvSyntaxError` and the types `Options`, `Source`, `RowId`, `Row`, `RowRange` and `CsvErrorCode`.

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

- After cancellation, retry with a fresh signal or omit it. Completed scan blocks retain confirmed row boundaries. An unfinished long record may need another scan.
- `getRow(n)` uses zero-based positions after edits, including the header. Out-of-range requests reject with RangeError. Pass the issued ID object back to the same table. Compare original rows by `id.start` and inserted rows by `id.added`. Do not clone IDs.
- Pass an optional AbortSignal with `getRow(n, { signal })`. Cancellation rejects with `signal.reason` when checked at dequeue, between reads, before retry or before returning a row. It cannot skip the queue or interrupt a pending read or synchronous parsing.
- Edits are synchronous and take one or more string cells. Both insertion methods return editable, deletable IDs. `insertBefore` inherits the anchor group’s line ending, falling back to LF. Replacement preserves the original terminator.
- `appendRow` works on empty files and performs no reads. Looking up an appended row by number requires finding the original EOF. Append keeps the original final LF or CRLF style. Without a final newline, new rows are separated with LF and the last stays unterminated. After a literal trailing CR the separator is CRLF to preserve that CR.
- `stream()` captures a snapshot at call time and returns a Node Readable or a browser `ReadableStream<Uint8Array>`. Unedited ranges retain their bytes. Saving requires writing the whole result to a separate destination. Keep the input immutable. Row reads are serialized. If edits shift the requested position during a seek, `getRow` resolves it again. Await reads before editing for predictable ordering. Finish or cancel streams before calling `await table.close()`. Closing drains accepted row requests and active input reads, and rejects new row requests, edits and streams.

## Delimiters and validation

Both entry points default to comma. Set `delimiter` explicitly for TSV (`'\t'`) or semicolon-separated files (`';'`). The filename has no effect. Indexing, reading and writing use the same delimiter, either a tab or one printable ASCII character (space through tilde) except `"`.

```js
import { writeFile } from 'node:fs/promises'
import { openCsv, CsvSyntaxError } from 'lazy-csv'

await writeFile('data.tsv', 'city\tvalue\nTokyo\t1\n', { flag: 'wx' })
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

- **Default** (`strict: false`). LF and CRLF end records. Only a double quote at the exact start of a field opens a quoted field. Quotes in `12"` and ` "x"` are literal. A suffix after a closing quote and a lone CR are data. An unclosed quoted field throws during a seek to EOF. Malformed UTF-8 is decoded with replacement characters. Raw streaming preserves the original bytes. In edited cells, unpaired UTF-16 surrogates become U+FFFD on export. With appended rows, the stream rejects an unclosed quote at EOF before emitting the append.
- **Strict** (`strict: true`). Check UTF-8 and CSV syntax while locating rows, including any skipped records. Reject bare quotes, any suffix after a closing quote, and lone CR outside quotes. Reject unpaired UTF-16 surrogates in edits with TypeError. Both modes preserve whitespace, embedded newlines in quotes, and the initial UTF-8 BOM. Doubled quotes inside quotes decode to one. A BOM-only file has zero records. If prefix deletion exposes a literal U+FEFF, output adds a BOM to protect that character. Column counts can vary.
- **Preflight**. `await table.validate({ signal })` or `await table.validate()` performs strict RFC 4180 and UTF-8 validation of the entire original input regardless of the opening `strict` option and returns its original row count, excluding edits. It does not materialize rows or enforce `maxRowBytes`. In strict mode it extends the verified index to EOF. In default mode each call scans separately from byte zero without changing the regular index. Cancellation follows the same rules as `rows()`.
- **Output**. Strict streams check the remaining unverified input as it is consumed. An error can arrive after earlier chunks have been delivered. If malformed input must be caught before writing, call `validate()` first and keep the input immutable. Stream checks do not advance the index.
- **Diagnostics**. Both entry points export `CsvSyntaxError` and the type `CsvErrorCode`. The first detected issue reports a zero-based original logical `rowIndex` and absolute `byteOffset` including any BOM. Codes are `BARE_QUOTE`, `AFTER_QUOTE`, `BARE_CR`, `INVALID_UTF8` and `UNCLOSED_QUOTE`. The offset identifies the offending byte (the CR for a lone CR), or the file size for an incomplete sequence or missing closing quote at EOF.

## Memory and custom sources

Defaults are `indexBudgetBytes = 8388608`, `cacheBytes = 65536`, `recentRows = 0`.

Use nonnegative safe integers for sizes and counts. Keep `cacheBytes` positive. A smaller index can mean more rescanning between checkpoints.

- `indexBudgetBytes` limits resident index arrays. Both this limit and `stats().indexBytes` exclude temporary buffers, including the extra checkpoint used by `validate()` in default mode. The minimum budget remains 24 bytes plus 24 bytes per requested recent row. After reserving space for recent rows, each fixed checkpoint costs 17 bytes. Checkpoints are at least 64 bytes apart. Recent entries are capped by file size in bytes. `stats()` reports actual index array bytes, bytes read, bytes scanned and original rows indexed. The cache holds up to 16 blocks totaling at most 1 MiB or one larger block. Below 4 KiB it holds one block. For `cacheBytes` from 4 KiB to below 1 MiB, `validate()` caches one additional 1 MiB block. On cache misses, reads use blocks of at most 4 KiB when rescanning indexed data with a stride of at most 2 KiB or decoding a source row of at most 4 KiB.
- Individual rows, edit history retained for output, snapshots and temporary buffers need additional memory. An AVL tree tracks structural edits. Replacement looks up inserted and appended rows directly by ID. Each group stores added rows in blocks of up to 256. Interior insertions and deletions move rows locally and update subsequent block offsets. A single huge row can exceed array or string limits. No persistent index or concurrent input changes.
- For custom input use `new LazyTable(source, options)`. Source must remain immutable. Reads reject detected changes to `size`. Source supplies a safe integer `size`, async `read(offset, length)` returning up to length bytes as Uint8Array, and optional async `close()`. Short reads are retried. Zero bytes before EOF raise an error. Concurrent use requires independent positional reads.

## What a jump costs

I timed opening the file and jumping to the last row together. That first lookup scans the whole file. Later reads reuse the index until close.

On a 256 MiB variable-length ASCII file, opening and fetching the last row took **620 ms**. Subsequent random reads took **39 µs** per lookup. Peak process RSS was **123 MiB**, including checks. These are medians across three fresh Node.js 24.22.1 processes on Linux, with 256 random reads per run (median of run medians), shared CPU and likely warm OS cache. Results depend on hardware and row shape. A single 16 MiB ASCII row took 33,221 µs even on repeated reads.

To reproduce from a checkout, run `npm ci` then `node bench-compare.mjs`. Allow disk space for a 1 GiB test file.
