# lazy-csv

[![npm](https://img.shields.io/npm/v/lazy-csv?style=flat-square&color=6e7781)](https://www.npmjs.com/package/lazy-csv) [![CI](https://img.shields.io/github/actions/workflow/status/clipass983/lazy-csv/ci.yml?style=flat-square)](https://github.com/clipass983/lazy-csv/actions/workflows/ci.yml) ![license](https://img.shields.io/github/license/clipass983/lazy-csv?style=flat-square&color=6e7781)

[日本語](README.ja.md)

lazy-csv reads and edits rows in a large UTF-8 CSV or TSV without loading the whole file into memory. Opening a file reads no data. The first lookup scans up to the requested row and builds a sparse index. Later lookups can resume from nearby checkpoints, even when moving backwards. You can replace, insert or delete rows and stream or save the result.

For a single sequential pass, a forward-only parser is simpler. For a small file whose cells are used repeatedly, loading everything into an array is faster.

Node.js 22+ and browsers · ESM · No runtime dependencies · [Live demo](https://clipass983.github.io/lazy-csv/)

[API](#public-api) · [Node.js](#nodejs) · [Browser](#browser) · [Read-only](#read-only) · [TSV and validation](#delimiters-and-validation) · [Examples](examples/)

## Install

`npm install lazy-csv`

The Node.js entry (`lazy-csv`) requires `@types/node` in TypeScript projects. Install it with `npm install -D @types/node`.

[Read and edit](examples/read-and-edit.mjs) · [Browser Blob](examples/browser-blob.mjs) · [Read-only Blob](examples/read-only.mjs) · [TSV validation](examples/tsv-validate.mjs)

All four examples run on Node.js. To try the read-only example, use the command for your setup.

- In a checkout, run `npm run build` then `node examples/read-only.mjs`. On a fresh checkout, `npm ci` installs dependencies and builds the package.
- With the package installed, run `node node_modules/lazy-csv/examples/read-only.mjs`.

Try each snippet separately in a `.mjs` file in an empty directory. The snippets that use paths create their own inputs and fail if a filename is taken.

## Public API

All three ESM entry points export `readRow`, `readRows`, `CsvSyntaxError` and `RowTooLargeError`. The table lists the other runtime exports. In signatures, `?` marks an optional argument.

| Import from | Input | Open a table | Other exports |
| --- | --- | --- | --- |
| `lazy-csv` | Node.js file path | `await openCsv(path, options?)` | `withCsv`, `LazyTable` |
| `lazy-csv/browser` | File or Blob | `openBlob(blob, options?)` | `LazyTable`, `BlobSource` |
| `lazy-csv/read` | File or Blob | `openBlob(blob, options?)` | `ReadTable` |

Use `import type` for `Options`, `Source`, `RowId`, `Row`, `RowRange`, `RowIterator` and `CsvErrorCode` from any entry. Only `lazy-csv` also exports the types `FileOptions` and `ByteReadable`.

Row positions are nonnegative safe integers, starting at 0 and counting the header if present. A quoted field can span multiple lines.

- `await readRow(input, n, options?)` returns the cells of one row as `string[]`.
- `await readRows(input, positions, options?)` returns `string[][]`. It copies the positions array (`readonly number[]`) at call time, shares one index and preserves order and duplicates. Passing a non-array raises `TypeError`.
- Both helpers accept an optional `signal` in the third argument and close their table even on error. Invalid or missing positions reject the whole call with `RangeError`. If the scan detects malformed CSV before it can confirm that a position is past EOF, `CsvSyntaxError` takes precedence.

Pass an object such as `{ delimiter: '\t' }`. A bare tab string raises `TypeError`. Use booleans for `strict`, `checkFileChanges` and `overwrite`.

Unknown keys like `delimeter` are ignored at runtime. In TypeScript, check object literals for typos with `satisfies`.

- For `openCsv` and `withCsv` use `satisfies FileOptions`. For `openBlob` and custom sources use `satisfies Options`. Neither type includes `signal`. `openCsv`, `withCsv` and `openBlob` raise `TypeError` if the options object has a `signal` key, even when passed through a variable.
- For one-shot reads on any entry, use the third parameter type, e.g. `const options = { delimiter: '\t', signal } satisfies Parameters<typeof readRow>[2]`. For `readRows` use `satisfies Parameters<typeof readRows>[2]`.

## Node.js

```js
import { writeFile } from 'node:fs/promises'
import { readRow, readRows } from 'lazy-csv'

await writeFile('cities.csv', 'city,value\nTokyo,1\n', { flag: 'wx' })
console.log(await readRow('cities.csv', 1))        // ['Tokyo', '1']
console.log(await readRows('cities.csv', [0, 1]))  // [['city', 'value'], ['Tokyo', '1']]
```

`readRow` and `readRows` take `FileOptions` plus an optional `signal` as a third argument. `openCsv`, `withCsv` and both helpers capture their options before opening the file.

The delimiter is never inferred from the filename or content. For TSV, specify it and check the column count on every row. A tab-separated header followed by comma-separated data can still pass `validate()`. The [TSV example](examples/tsv-validate.mjs) checks both syntax and row width.

```js
import { writeFile } from 'node:fs/promises'
import { withCsv } from 'lazy-csv'

await writeFile('cities.tsv', 'city\tvalue\nTokyo\t1\n', { flag: 'wx' })
await withCsv('cities.tsv', async table => {
  for await (const { cells } of table.rows()) {
    if (cells.length !== 2) throw new Error('expected 2 columns; check the delimiter')
    console.log(cells)
  }
}, { delimiter: '\t', strict: true })
```

Use `withCsv` for edits or repeated lookups.

Await each positional edit in sequence.

- With `Promise.all([table.deleteRowAt(0), table.deleteRowAt(1)])`, positions can shift and the second deletion can remove the wrong row.
- In `table.deleteRowAt(0); await table.save("out.csv")`, the missing `await` lets `save` take its snapshot before the deletion.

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

Unknown option keys are ignored. `validate()` checks only the original input. `getRow()` returns a copy of the cells. To apply changes, call `replaceRow(row.id, row.cells)`.

Await each `replaceRowAt(n, cells)`, `insertBeforeAt(n, cells)` or `deleteRowAt(n)` in order. Each calls `getRow(n)` at the current position, so a missing target rejects with `RangeError`. `replaceRowAt` and `insertBeforeAt` copy `cells` when called, before looking up the row. `insertBeforeAt` resolves to the new `RowId`. After the insert, Tokyo is at position 2. To keep targeting the same row across shifts, pass its ID from `getRow` to `replaceRow`, `insertBefore` or `deleteRow`.

Delete multiple rows in descending order so earlier positions stay valid.

```js
for (const n of [3, 1]) await table.deleteRowAt(n)
```

`await withCsv(path, fn, options?)` awaits the callback result and closes the table even if `fn` throws. The callback can return a value or a promise. Passing options before `fn` raises `TypeError`. Await all I/O inside `fn`. With `await openCsv(path, options?)`, call `await table.close()` in `finally`.

If either `fn` or `close()` fails on its own, `withCsv` rejects with the original error. If both fail, it rejects with an `AggregateError`. Its `errors[0]` and `cause` hold the callback error, and `errors[1]` holds the close error.

`save(path)` fails with `code: 'EEXIST'` if the destination already exists. Use `await table.save(path, { overwrite: true })` to replace it, including the input file. Existing metadata is lost. See [Saving and file options](#saving-and-file-options).

## Browser

Use a bundler or import map that resolves `lazy-csv/browser` and `lazy-csv/read`. On both entries, `readRow`, `readRows` and `openBlob` require a File or Blob. `openBlob` accepts optional `Options`. The one-shot functions `readRow` and `readRows` accept optional `ReadOptions` (`Options` plus `signal?: AbortSignal`). A path string raises `TypeError`. For paths, `withCsv` or `save`, use `lazy-csv` on Node.js. Both versions of `openBlob` return immediately without reading bytes. For edits, use `lazy-csv/browser`.

```js
import { openBlob, readRow } from 'lazy-csv/browser'

const blob = new Blob(['city,value\nTokyo,1\n'])
const table = openBlob(blob)
try {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  table.appendRow(['Kyoto', '7'])
  const bytes = await new Response(table.stream()).arrayBuffer()
  console.log(await readRow(new Blob([bytes]), 1))  // ['Tokyo', '2']
} finally {
  await table.close()
}
```

`arrayBuffer()` preserves the raw output bytes. `Response.text()` removes a leading UTF-8 BOM when decoding. For example, deleting row 0 from `"H\n\uFEFF"` leaves one row containing U+FEFF. The stream emits six bytes (`EF BB BF EF BB BF`), a protective BOM followed by the cell value. On Node.js 24.22.1, `text()` returned `""` for these bytes. Reopen the bytes as above to read the cell. To keep both characters in a string, use `new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)`.

`arrayBuffer()` buffers the whole result. For large files, use `await table.stream().pipeTo(destination)` with a `WritableStream<Uint8Array>`. Output is pulled on demand. Cancel the reader if stopping early. `BlobSource` slices only requested ranges. You can also use `new LazyTable(new BlobSource(file), options)`.

## Read-only

Use `lazy-csv/read` to read a File or Blob without loading the editor or stream writer. Both Blob entries also accept Node.js `File` and `Blob` from `node:buffer`.

```js
import { readRow, readRows } from 'lazy-csv/read'

const blob = new Blob(['city,value\nTokyo,1\nOsaka,2\n'])
console.log(await readRow(blob, 0))           // ['city', 'value']
console.log(await readRows(blob, [2, 1, 2]))  // [['Osaka', '2'], ['Tokyo', '1'], ['Osaka', '2']]
```

To reuse the index, call `openBlob` and close the returned `ReadTable` in `finally`. It provides `getRow`, `rows`, `validate`, `stats` and `close`. It has no edit methods, `stream` or `save`. For a custom source, use `new ReadTable(source, options)` from the same entry point.

## Search up to 100 rows after the header

The search stops at the first Tokyo row and caps each source row at 8 MiB.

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

- `rows({ start, end, signal })` returns a lazy async iterator of `Row` objects. Use current zero-based row numbers for `start` and `end`. Never copy `id.start` and `id.end` into these options. They count bytes in the original input. It captures the bounds and signal reference at call time. You can still abort that signal. Defaults are 0 and EOF, with `end` exclusive. Bounds must be nonnegative safe integers with start ≤ end or the first pull rejects with `RangeError`. Empty ranges read nothing. Iteration stops at EOF even if start is beyond it.
- After the first pull, you can replace rows between pulls. Inserting, appending or deleting makes the next `next()` reject, even immediately after the last row of a bounded range. Restart at the desired position. Use `break` to stop early.
- `maxRowBytes` defaults to `Number.MAX_SAFE_INTEGER`. Before allocating a whole original row for decoding, `getRow` and `rows` compare its byte length (including the file BOM on row 0 and any LF or CRLF) against the limit. A larger row raises `RowTooLargeError` (a `RangeError` with `id`, `bytes` and `limit`), ending that iteration. Later rows remain accessible. Only the same open editable table can use the error's `id` to replace or delete the row. One-shot helpers and positional edits also use `getRow` and can hit this limit. It does not cover edited cells, cache blocks, output or total memory.

To distinguish a row that exceeds `maxRowBytes` from an out-of-range position, check `error instanceof RowTooLargeError` **before** `error instanceof RangeError`. Both checks succeed for an oversized row. An invalid position or a position confirmed to be past EOF raises a plain `RangeError`.

## Cancellation

On all entries, pass an `AbortSignal` via `readRow(input, n, { signal })` or `readRows(input, positions, { signal })`. A fourth argument causes `TypeError`. Both helpers recheck the signal after `close()`, so aborting during close rejects the whole request once it finishes.

Use `getRow(n, { signal })`, `rows({ start, end, signal })` or `validate({ signal })`. Invalid options (e.g. `null` or arrays), invalid signals and bare signals in the options slot cause `TypeError`. For `rows`, any extra argument (even `undefined`) causes `TypeError`. The first `next()` reports argument errors or cancellation even for empty ranges.

Call `table.rows({ signal }).next()`. Passing a number, an array, a signal or an object with option keys such as `start`, `end` or `signal` to `next()` rejects with `TypeError` and ends the iteration. To cancel between pulls, abort the original signal. The check also runs when the next pull would finish a bounded range.

JavaScript calls such as `getRow(0, {}, { signal })` and `validate({}, signal)` raise `TypeError` before reading. Table constructors, `openCsv`, `openBlob`, `withCsv`, edits, `stream` and `save` also reject signals and objects with a `signal` key in extra arguments. These operations do not support a `signal` option. Unknown keys in an options object are still ignored.

Operations check for cancellation when dequeued and between reads or rows, rejecting with `signal.reason`. Aborting cannot bypass the queue or interrupt a pending read or synchronous parsing. Retry with a fresh signal or omit it. Indexed rows survive cancellation. Unfinished records may need rescanning.

## Rows and output

- `await table.getRow(n)` returns a `Row` with `{ id, cells }` at the current position after edits. Invalid or missing positions reject with `RangeError`. If the scan encounters malformed CSV before it can establish that the position is past EOF, it can raise `CsvSyntaxError` first.
- An empty file has zero rows. Each blank row counts once. A final newline ends the current row, so `a\n` has one row and `a\n\n` has two.
- **`cells` is a copy.** After `const { id, cells } = await table.getRow(n)`, changing `cells[1]` only affects your copy. Call `table.replaceRow(id, cells)` to apply it.
- **`stream()` and `save()` preserve original bytes by row.** They copy untouched rows. With `replaceRow` or `replaceRowAt`, they re-encode every cell in the row. In default mode, TSV bytes `FF 09 31 0A` decode to `['\uFFFD', '1']`. Changing only `cells[1]` to `'2'` and calling `replaceRow(id, cells)` produces `EF BF BD 09 32 0A`. The unchanged first cell now uses the UTF-8 encoding of U+FFFD. `validate()` detects the original `FF` as `INVALID_UTF8`.
- Keep the branded `RowId` object for edits on the same table. Use `"added" in id` to distinguish added rows (`id.added`, a serial number) from originals (`id.index`, the original row number, and `[id.start, id.end)`, the original byte range). Copies, IDs from other tables and deleted IDs are rejected.
- For comparisons and `Map` keys **within one table**, include the row kind. Separate lookups may issue different objects for the same row, and an original byte offset can equal an added serial number. Use `const rowKey = id => 'added' in id ? 'added:' + id.added : 'original:' + id.start`. Appending `['Y']` to `"\nX"` gives distinct keys `original:1` for X and `added:1` for Y.
- On either `LazyTable`, `replaceRow(id, cells)`, `deleteRow(id)`, `insertBefore(id, cells)` and `appendRow(cells)` are synchronous. Inserts and appends return a `RowId`. Cell arrays must contain one or more strings. `insertBefore` inherits the anchor group’s line ending, falling back to LF. Replacement preserves the original terminator.
- `appendRow` works on empty files and performs no reads. Looking up an appended row by number requires finding the original EOF. Append keeps the original final LF or CRLF style. Without a final newline, new rows are separated with LF and the last stays unterminated. After a literal trailing CR the separator is CRLF to preserve that CR.
- `stream()` captures edits at call time. Browsers get a `ReadableStream<Uint8Array>`. On Node.js, `ByteReadable` delivers `Uint8Array` chunks to async iteration, `'data'` listeners and operators such as `forEach` and `reduce`. `read()` returns `Uint8Array | null`.
- **Node.js text mode affects every reference.** Given `const bytes = table.stream()` and `const text: Readable = bytes`, calling `text.setEncoding('utf8')` changes the same stream. Even `bytes` now yields strings, although TypeScript still treats it as a `ByteReadable`. Use a fresh `table.stream()` for bytes.
- Keep the input immutable. Lookups and validations are serialized. If edits shift the requested position during a seek, `getRow` resolves it again. Await reads before editing for predictable ordering.
- Finish or cancel streams before calling `await table.close()`. Node.js `destroy()` and browser `cancel()` stop further source reads for that stream, including retries after short reads. An in-flight read can still finish. Closing waits for accepted lookups, validations, saves and active input reads. New reads, edits and outputs fail once closing starts. Repeated calls return the same promise.

## Saving and file options

Node’s `save(path)` requires a path string. Convert file URLs with `fileURLToPath` from `node:url`. Each save writes a snapshot taken at call time and leaves the table open. `close()` waits for pending saves. Await each save to catch errors. By default, `save` writes a temporary file in the destination directory and hard-links it to the requested path. This fails if hard links are unsupported or the path exists.

Use `await table.save(path, { overwrite: true })` to atomically rename the completed file over the destination, including the input. Pending and later reads on the same table keep using the original bytes with the table’s edits. On Windows, replacing the input requires space for an extra copy of the original beside the destination. The table reads from that copy until `close()` removes it, even if the rename fails. Other open handles can still block replacement. A failed overwrite leaves the destination intact. Reopen the path to read the saved bytes. This replaces a symlink itself and creates a new file with mode 0600 on POSIX (subject to umask). Existing metadata is lost. A crash or failed cleanup can leave a temporary directory. Cleanup failures emit a Node warning and leave the save result unchanged.

**Concurrent overwrites of the same path can finish out of order.** The last successful rename determines the file contents, so an earlier save can overwrite a newer snapshot with older data. To preserve the order of your edits, await each save before starting the next one.

```js
import { writeFile } from 'node:fs/promises'
import { readRow, withCsv } from 'lazy-csv'

const path = 'updates.csv'
await writeFile(path, 'city,value\nTokyo,1\n', { flag: 'wx' })
await withCsv(path, async table => {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  await table.save(path, { overwrite: true })
  await table.replaceRowAt(1, ['Tokyo', '3'])
  await table.save(path, { overwrite: true })
})
console.log(await readRow(path, 1))  // ['Tokyo', '3']
```

On Node with `await using` support, `await using table = await openCsv(path)` calls `close()` on scope exit. Finish or cancel streams first.

Node’s `openCsv`, `withCsv`, `readRow` and `readRows` accept `checkFileChanges: true` in their options (`FileOptions`). This adds a stat call after each file read and rejects if the open file’s size or modification time (in nanoseconds, subject to filesystem precision) differs from when it was opened. It is off by default. Cached reads, path replacements and changes with matching metadata can go undetected. Keep the input immutable.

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

- **Default** (`strict: false`). Only a double quote at field start opens a quoted field. Quotes in `12"` and ` "x"`, suffixes after closing quotes and lone CR are literal. Malformed UTF-8 decodes to U+FFFD. Unpaired UTF-16 surrogates in edits become U+FFFD on output.
- **Default output can skip parsing.** Without appends, `stream()` and `save()` can copy an unchecked tail. Replacing only row 0 of `'ok\n"bad'` with `['new']` saves `'new\n"bad'` successfully. A lookup reaching EOF inside a quoted field throws `CsvSyntaxError` (a `SyntaxError`) with code `UNCLOSED_QUOTE`. Output also checks for this before emitting appended rows.
- **Strict** (`strict: true`). Lookups check UTF-8 and CSV syntax even in skipped rows. Bare quotes, suffixes after closing quotes and lone CR outside quotes are errors. Edits with unpaired surrogates raise `TypeError`. `stream()` and `save()` check unverified input during output without advancing the index. Both fail with `UNCLOSED_QUOTE` in the example above. A stream may deliver chunks before failing.
- **Both modes** accept LF and CRLF records and varying column counts. Quoted fields preserve whitespace and newlines and decode doubled quotes to one. The initial UTF-8 BOM is omitted from the first cell and preserved on output. A BOM alone gives zero rows. Deleting leading rows can expose U+FEFF, so output adds a protective BOM in that case.
- **To catch errors before writing**, run `await table.validate()` and keep the input immutable. In either mode it strictly checks UTF-8 and this library’s CSV syntax across the entire original input using the configured delimiter. It returns the original row count, ignoring edits and `maxRowBytes`. It neither materializes rows nor certifies RFC 4180 compliance, delimiter choice or column counts. Strict tables extend their index to EOF. Default tables scan separately from byte zero each time without changing the index. `validate({ signal })` supports cancellation like `rows()`.
- **Diagnostics**. All entry points export `CsvSyntaxError` and the type `CsvErrorCode`. The first detected issue reports a zero-based original logical `rowIndex` and absolute `byteOffset` including any BOM. Codes are `BARE_QUOTE`, `AFTER_QUOTE`, `BARE_CR`, `INVALID_UTF8` and `UNCLOSED_QUOTE`. The offset identifies the offending byte (the CR for a lone CR), or the file size for an incomplete sequence or missing closing quote at EOF.

## Memory and custom sources

Defaults are `indexBudgetBytes = 8388608`, `cacheBytes = 65536`, `recentRows = 0`.

Use nonnegative safe integers for sizes and counts. Keep `cacheBytes` positive. If one block covers the whole input, even the first row lookup can read the entire file before checking `maxRowBytes`. A smaller index can mean more rescanning between checkpoints.

If you keep returning to the same row, try `const table = await openCsv(path, { recentRows: 1 })`. On a Blob of 10,000 rows (9 ASCII characters plus LF, 10 bytes each), we called `getRow(9999)` once, then repeated it 100 times. With other defaults unchanged, the increase in `stats().parsedBytes` over those repeats fell from 3,200 bytes to 0. This measures rescanning, not I/O or elapsed time. Each slot reserves 24 bytes of the index budget, so the default of 0 leaves more room for checkpoints. It won't help the first lookup or a single forward pass.

- `indexBudgetBytes` limits resident index arrays. Its minimum is 24 bytes plus 24 bytes per requested `recentRows` slot. The number of slots actually allocated is capped by the input size in bytes. Each fixed checkpoint costs 17 bytes. Checkpoints are at least 64 bytes apart. The budget excludes temporary buffers, including the extra checkpoint used by `validate()` in default mode.
- `cacheBytes` sets the input block size. Values above 16 MiB use 1 MiB blocks. The cache holds up to 16 blocks totaling at most 1 MiB or one larger block. Below 4 KiB it holds one block. On cache misses, reads use blocks of at most 4 KiB when rescanning indexed data with a stride of at most 2 KiB or decoding a source row of at most 4 KiB.
- For `cacheBytes` from 4 KiB to below 1 MiB, `validate()` can use an extra block of up to 1 MiB. After successful validation, it keeps this block for reuse only in default mode with input of at most 1 MiB.
- Individual rows, edit history retained for output, snapshots and temporary buffers need additional memory. An AVL tree tracks structural edits. Replacement looks up inserted and appended rows directly by ID. Each group stores added rows in blocks of up to 256. Interior insertions and deletions move rows locally and update subsequent block offsets. A single huge row can exceed array or string limits. No persistent index or concurrent input changes.
- For custom input pass a `Source` and optional `Options` to `new LazyTable(source, options)` or `new ReadTable(source, options)`. Keep the source immutable. Reads reject detected changes to `size`. Supply a nonnegative safe integer `size` in bytes, an async `read(offset, length)` returning a `Uint8Array` and optionally an async `close()`. Short reads advance by the view’s actual byte length and retry. Empty responses before EOF or responses longer than `length` are errors. Concurrent use requires independent positional reads.

### Reading `table.stats()`

After close, statistics retain their final values from before the cache and index were released.

| Fields | Meaning |
| --- | --- |
| `reads`, `bytesRead` | Source read count and bytes fetched, including rereads |
| `indexedBytes`, `indexedRows` | Original bytes and rows covered by the regular index, excluding edits |
| `parsedBytes` | Bytes scanned for lookups and validation, including rescans and excluding stream checks |
| `hits` | Lookups served by `recentRows` slots, independent of input block cache hits |
| `stride`, `indexBytes` | Checkpoint spacing in bytes and actual bytes in resident index arrays |

## What a jump costs

The first timing includes opening the file and jumping to the last row. That first lookup scans the whole file. Later reads reuse the index until close.

On a 256 MiB variable-length ASCII file, opening and fetching the last row took **620 ms**. Subsequent random reads took **39 µs** per lookup. Peak process RSS was **123 MiB**, including checks. These are medians across three fresh Node.js 24.22.1 processes on Linux, with 256 random reads per run (median of run medians), shared CPU and likely warm OS cache. Results depend on hardware and row shape. A single 16 MiB ASCII row took 33,221 µs even on repeated reads.

To reproduce from a checkout, run `npm ci` then `node bench-compare.mjs`. Allow disk space for a 1 GiB test file.
