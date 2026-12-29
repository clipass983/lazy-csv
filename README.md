# lazy-csv

[日本語](README.ja.md)

lazy-csv reads and edits rows in a large UTF-8 CSV or TSV without loading the whole file into memory. Opening a file reads no data. The first access scans up to the requested row and builds a sparse index; later accesses use the index to jump directly, including backwards. Rows can be replaced, inserted, or deleted, and the result streamed or saved to disk.

For a single sequential pass, a forward-only parser is simpler. For a small file whose cells are used repeatedly, loading everything into an array is faster.

Node.js 22+ and browsers · ESM · No runtime dependencies · [Live demo](https://clipass983.github.io/lazy-csv/) · MIT

[Node.js](#nodejs) · [Browser](#browser) · [Read-only](#read-only) · [TSV and validation](#delimiters-and-validation) · [Examples](examples/)

## Install

`npm install lazy-csv`

The Node.js entry (`lazy-csv`) requires `@types/node` in TypeScript projects. Install it with `npm install -D @types/node`.

[Read and edit](examples/read-and-edit.mjs) · [Browser Blob](examples/browser-blob.mjs) · [Read-only Blob](examples/read-only.mjs) · [TSV validation](examples/tsv-validate.mjs)

All four examples run on Node.js. To try the read-only example, use the command for your setup.

- In a checkout, run `npm run build` then `node examples/read-only.mjs`. On a fresh checkout, `npm ci` installs dependencies and builds the package.
- With the package installed, run `node node_modules/lazy-csv/examples/read-only.mjs`.

Try each snippet separately in a `.mjs` file. The file examples create sample files in the current directory and fail if a name is taken. Use an empty directory. Row numbers start at 0 and include the header.

## Node.js

```js
import { writeFile } from 'node:fs/promises'
import { readRow, readRows } from 'lazy-csv'

await writeFile('cities.csv', 'city,value\nTokyo,1\n', { flag: 'wx' })
console.log(await readRow('cities.csv', 1))        // ['Tokyo', '1']
console.log(await readRows('cities.csv', [0, 1]))  // [['city', 'value'], ['Tokyo', '1']]
```

Use `readRow` for one row and `readRows` for a few. Both accept `FileOptions` as a third argument and close the table even on error. `readRows` shares one index and returns rows in request order, including duplicates. It copies the positions at call time. Node.js also captures file options before opening the file. A missing row rejects the whole call with RangeError.

The delimiter is never detected from the filename or content. For TSV, pass it explicitly and check the column count. Otherwise, lines can read as a single cell and even strict validation can pass. Unknown option keys are ignored for compatibility. If the header has only one column, check for a typo such as `delimeter` instead of `delimiter`. In TypeScript, use `satisfies Options` on the options object literal to catch typos.

```js
import { writeFile } from 'node:fs/promises'
import { readRow } from 'lazy-csv'

await writeFile('cities.tsv', 'city\tvalue\nTokyo\t1\n', { flag: 'wx' })
const header = await readRow('cities.tsv', 0, { delimiter: '\t' })
if (header.length !== 2) throw new Error('expected 2 columns; check the delimiter')
console.log(header)  // ['city', 'value']
```

Use `withCsv` for edits or repeated lookups.

```js
import { writeFile } from 'node:fs/promises'
import { withCsv } from 'lazy-csv'

await writeFile('input.csv', 'city,value\nTokyo,1\n', { flag: 'wx' })
await withCsv('input.csv', async table => {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  await table.insertBeforeAt(1, ['Osaka', '3'])
  table.appendRow(['Kyoto', '7'])
  await table.save('edited.csv')
})
```

Await each `replaceRowAt(n, cells)`, `insertBeforeAt(n, cells)` or `deleteRowAt(n)` in order. Each uses `getRow` at the current position. After the insert, Tokyo is at row 2. To keep targeting the same row across shifts, pass its ID from `getRow` to `replaceRow`, `insertBefore` or `deleteRow`.

`withCsv(path, fn, options?)` returns what `fn` returns and closes the table even if `fn` throws. Await all I/O inside `fn`. With `openCsv`, you close the table yourself.

If either `fn` or `close()` fails on its own, `withCsv` rejects with the original error. If both fail, it rejects with an `AggregateError`. Its `errors[0]` and `cause` hold the callback error, and `errors[1]` holds the close error.

`save(path)` fails if the destination already exists. Use `await table.save(path, { overwrite: true })` to replace it, including the input file; existing metadata is not kept. Details: [Saving and file options](#saving-and-file-options).

## Browser

Use a bundler or import map that resolves `lazy-csv/browser` and `lazy-csv/read`. Both accept a File or Blob in `readRow`, `readRows` and `openBlob`. For edits, use `lazy-csv/browser`. Its `openBlob` returns an editable table immediately. File paths, `withCsv` and `save` are Node-only.

```js
import { openBlob } from 'lazy-csv/browser'

const blob = new Blob(['city,value\nTokyo,1\n'])
const table = openBlob(blob)
try {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  table.appendRow(['Kyoto', '7'])
  console.log(await new Response(table.stream()).text())
} finally {
  await table.close()
}
```

`text()` buffers the whole result. For large files, use `await table.stream().pipeTo(destination)` with a `WritableStream<Uint8Array>`. Output is pulled on demand. Cancel the reader if stopping early. `BlobSource` slices only requested ranges. You can also use `new LazyTable(new BlobSource(file), options)`.

## Read-only

Use `lazy-csv/read` in a browser or Node.js to read a File or Blob without loading the editor or stream writer. Both helpers close the table even on failure. `readRows` preserves request order and duplicates.

```js
import { readRow, readRows } from 'lazy-csv/read'

const blob = new Blob(['city,value\nTokyo,1\nOsaka,2\n'])
console.log(await readRow(blob, 0))           // ['city', 'value']
console.log(await readRows(blob, [2, 1, 2]))  // [['Osaka', '2'], ['Tokyo', '1'], ['Osaka', '2']]
```

To reuse the index, call `openBlob` and close the table in `finally`. It provides `getRow`, `rows`, `validate` and `stats`. For a custom source, use `new ReadTable(source, options)` from the same entry point.

## Search up to 100 rows after the header

The search stops at the first Tokyo row and caps each source row at 8 MiB. All entry points export `RowTooLargeError`, `CsvSyntaxError` and the types `Options`, `Source`, `RowId`, `Row`, `RowRange` and `CsvErrorCode`. The Node.js entry also exports the `ByteReadable` type.

```js
import { openBlob, RowTooLargeError } from 'lazy-csv/read'

const blob = new Blob(['city,value\nOsaka,2\nTokyo,1\n'])
const table = openBlob(blob, { maxRowBytes: 8 * 1024 * 1024 })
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
- `maxRowBytes` is an optional nonnegative safe integer. By default there is no extra cap. Before allocating a whole original row for decoding, `getRow` and `rows` compare its byte length (including the first BOM and LF or CRLF) against the limit. A larger row throws `RowTooLargeError`, ending that iteration. On an editable table, its `id` can be used to replace or delete the row. Indexing still scans for boundaries, so later rows remain accessible. This limit does not cover edited cells, cache blocks, output or total process memory.

## Rows and output

- After cancellation, retry with a fresh signal or omit it. Completed scan blocks retain confirmed row boundaries. An unfinished long record may need another scan.
- `getRow(n)` uses zero-based positions after edits, including the header. Out-of-range requests reject with RangeError. Pass the issued ID object back to the same table. Keep its branded `RowId` type. Narrow with `"added" in id` and compare original rows by `id.start` and inserted rows by `id.added`. Do not clone IDs; copies that slip past the type checker are rejected at runtime.
- Pass an optional AbortSignal with `getRow(n, { signal })`. Cancellation rejects with `signal.reason` when checked at dequeue, between reads, before retry or before returning a row. It cannot skip the queue or interrupt a pending read or synchronous parsing.
- ID-based edits are synchronous. Cell arrays must contain one or more strings. Insertions return editable, deletable IDs. `insertBefore` inherits the anchor group’s line ending, falling back to LF. Replacement preserves the original terminator.
- `appendRow` works on empty files and performs no reads. Looking up an appended row by number requires finding the original EOF. Append keeps the original final LF or CRLF style. Without a final newline, new rows are separated with LF and the last stays unterminated. After a literal trailing CR the separator is CRLF to preserve that CR.
- `stream()` captures a snapshot at call time and returns a Node `Readable` yielding `Uint8Array` chunks during async iteration (byte mode only: `'data'` listeners receive `Uint8Array` and `setEncoding` is a type error on it; widen to `Readable` for text) or a browser `ReadableStream<Uint8Array>`. Unedited ranges retain their bytes. Saving requires writing the whole result. Keep the input immutable. Row reads are serialized. If edits shift the requested position during a seek, `getRow` resolves it again. Await reads before editing for predictable ordering. Finish or cancel streams before calling `await table.close()`. Closing drains accepted row requests and active input reads, and rejects new row requests, edits and streams.

## Saving and file options

Node’s `save(path)` snapshots the table when called and leaves it open. `close()` waits for saves already started. Await each save to catch its own errors. A save writes a temporary file in the destination directory, then creates a hard link at the requested path. By default this requires hard links and fails if the path exists.

Use `await table.save(path, { overwrite: true })` to atomically rename the completed file over the destination, including the input. Pending and later reads on the same table keep using the original bytes with the table’s edits. On Windows, replacing the input requires space for an extra copy of the original beside the destination. The table reads from that copy until `close()` removes it, even if the rename fails. Other open handles can still block replacement. A failed overwrite leaves the destination intact. Reopen the path to read the saved bytes. This replaces a symlink itself and creates a new file with mode 0600 on POSIX (subject to umask). Existing metadata is lost. A crash or failed cleanup can leave a temporary directory. Cleanup failures emit a Node warning and leave the save result unchanged.

**Concurrent overwrites of the same path can finish out of order.** The last successful rename determines the file contents, so an earlier save can overwrite a newer snapshot with older data. To preserve the order of your edits, await each save before starting the next one.

```js
import { withCsv } from 'lazy-csv'

await withCsv('large.csv', async table => {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  await table.save('edited.csv', { overwrite: true })
  await table.replaceRowAt(1, ['Tokyo', '3'])
  await table.save('edited.csv', { overwrite: true })
})
```

On Node with `await using` support, `await using table = await openCsv(path)` calls `close()` on scope exit. Finish or cancel streams first.

Node’s `openCsv` and `withCsv` accept `checkFileChanges: true` in their options (`FileOptions`). This adds a stat call after each file read and rejects if the open file’s size or modification time differs from when it was opened. It is off by default. Cached reads, path replacements and changes with matching metadata can go undetected. Keep the input immutable.

`openCsv` rejects directory paths with `EISDIR`.

## Delimiters and validation

All entry points default to comma. Set `delimiter` explicitly for TSV (`'\t'`) or semicolon-separated files (`';'`). The filename has no effect. Indexing, reading and writing use the same delimiter, either a tab or one printable ASCII character (space through tilde) except `"`.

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

- **Default** (`strict: false`). LF and CRLF end records. Only a double quote at the exact start of a field opens a quoted field. Quotes in `12"` and ` "x"` are literal. A suffix after a closing quote and a lone CR are data. An unclosed quoted field throws `CsvSyntaxError` (code `UNCLOSED_QUOTE`, a subclass of `SyntaxError`) during a seek to EOF. Malformed UTF-8 is decoded with replacement characters. Raw streaming preserves the original bytes. In edited cells, unpaired UTF-16 surrogates become U+FFFD on export. With appended rows, the stream rejects an unclosed quote at EOF before emitting the append.
- **Strict** (`strict: true`). Check UTF-8 and CSV syntax while locating rows, including any skipped records. Reject bare quotes, any suffix after a closing quote, and lone CR outside quotes. Reject unpaired UTF-16 surrogates in edits with TypeError. Both modes preserve whitespace, embedded newlines in quotes, and the initial UTF-8 BOM. Doubled quotes inside quotes decode to one. A BOM-only file has zero records. If prefix deletion exposes a literal U+FEFF, output adds a BOM to protect that character. Column counts can vary.
- **Preflight**. `await table.validate({ signal })` or `await table.validate()` strictly validates UTF-8 and this library's CSV dialect (LF or CRLF records, the configured delimiter, varying column counts allowed) over the entire original input regardless of the opening `strict` option, and returns its original row count, excluding edits. It does not certify RFC 4180 conformance, delimiter choice or column counts. It does not materialize rows or enforce `maxRowBytes`. In strict mode it extends the verified index to EOF. In default mode each call scans separately from byte zero without changing the regular index. Cancellation follows the same rules as `rows()`.
- **Output**. Strict streams check the remaining unverified input as it is consumed. An error can arrive after earlier chunks have been delivered. If malformed input must be caught before writing, call `validate()` first and keep the input immutable. Stream checks do not advance the index.
- **Diagnostics**. All entry points export `CsvSyntaxError` and the type `CsvErrorCode`. The first detected issue reports a zero-based original logical `rowIndex` and absolute `byteOffset` including any BOM. Codes are `BARE_QUOTE`, `AFTER_QUOTE`, `BARE_CR`, `INVALID_UTF8` and `UNCLOSED_QUOTE`. The offset identifies the offending byte (the CR for a lone CR), or the file size for an incomplete sequence or missing closing quote at EOF.

## Memory and custom sources

Defaults are `indexBudgetBytes = 8388608`, `cacheBytes = 65536`, `recentRows = 0`.

Use nonnegative safe integers for sizes and counts. Keep `cacheBytes` positive. A smaller index can mean more rescanning between checkpoints.

If you keep returning to the same row, try `const table = await openCsv(path, { recentRows: 1 })`. On a Blob of 10,000 rows (9 ASCII characters plus LF, 10 bytes each), we called `getRow(9999)` once, then repeated it 100 times. With other defaults unchanged, the increase in `stats().parsedBytes` over those repeats fell from 3,200 bytes to 0. This measures rescanning, not I/O or elapsed time. Each slot reserves 24 bytes of the index budget, so the default of 0 leaves more room for checkpoints. It won't help the first lookup or a single forward pass.

- `indexBudgetBytes` limits resident index arrays. Both this limit and `stats().indexBytes` exclude temporary buffers, including the extra checkpoint used by `validate()` in default mode. The minimum budget remains 24 bytes plus 24 bytes per requested recent row. After reserving space for recent rows, each fixed checkpoint costs 17 bytes. Checkpoints are at least 64 bytes apart. Recent entries are capped by file size in bytes. `stats()` reports actual index array bytes, bytes read, bytes scanned and original rows indexed. The cache holds up to 16 blocks totaling at most 1 MiB or one larger block. Below 4 KiB it holds one block. For `cacheBytes` from 4 KiB to below 1 MiB, `validate()` caches one additional 1 MiB block. On cache misses, reads use blocks of at most 4 KiB when rescanning indexed data with a stride of at most 2 KiB or decoding a source row of at most 4 KiB.
- Individual rows, edit history retained for output, snapshots and temporary buffers need additional memory. An AVL tree tracks structural edits. Replacement looks up inserted and appended rows directly by ID. Each group stores added rows in blocks of up to 256. Interior insertions and deletions move rows locally and update subsequent block offsets. A single huge row can exceed array or string limits. No persistent index or concurrent input changes.
- For custom input use `new LazyTable(source, options)`. Source must remain immutable. Reads reject detected changes to `size`. Source supplies a safe integer `size`, async `read(offset, length)` returning up to length bytes as Uint8Array, and optional async `close()`. Short reads are retried. Zero bytes before EOF raise an error. Concurrent use requires independent positional reads.

## What a jump costs

The first timing includes opening the file and jumping to the last row. That first lookup scans the whole file. Later reads reuse the index until close.

On a 256 MiB variable-length ASCII file, opening and fetching the last row took **620 ms**. Subsequent random reads took **39 µs** per lookup. Peak process RSS was **123 MiB**, including checks. These are medians across three fresh Node.js 24.22.1 processes on Linux, with 256 random reads per run (median of run medians), shared CPU and likely warm OS cache. Results depend on hardware and row shape. A single 16 MiB ASCII row took 33,221 µs even on repeated reads.

To reproduce from a checkout, run `npm ci` then `node bench-compare.mjs`. Allow disk space for a 1 GiB test file.
