# Changelog

## Unreleased
- When both the `withCsv` callback and `close()` fail, `withCsv` rejects with an `AggregateError` containing the callback error first and the close error second. Single failures pass through unchanged.
- Both READMEs explain how concurrent overwrites of the same path can leave an older snapshot on disk and show how to await saves in sequence.
- After a successful `validate()`, the extra 1 MiB validation block is released when it cannot be reused, instead of staying resident until close.
- `rows` rejects a numeric second argument with guidance to use `rows({ start, end })`. It, `getRow` and `validate` also reject an AbortSignal immediately after the options argument. Pass `{ signal }` in the options slot.
- Both READMEs show when `recentRows: 1` saves rescanning and how it affects the index budget.
- `readRows` copies the positions array at call time, and Node.js captures file options before opening the file, so mutating either while a read is starting no longer changes the request.
- `rows`, `getRow` and `validate` reject malformed options and invalid signals with `TypeError`. Pass a range as `rows({ start, end })` and cancellation as `{ signal }`.
- `lazy-csv/read` now includes `readRow` and `readRows` for File or Blob input, with automatic close even on error.
- Unclosed quoted fields now report `CsvSyntaxError` with code `UNCLOSED_QUOTE`, original row and EOF byte offset in default mode too. Existing `SyntaxError` catches still work.
- Document the Node.js TypeScript prerequisite and how to spot misspelled delimiter options. Clarify the first last-row lookup in the Japanese README.
- Add a read-only entry point, `lazy-csv/read`: `openBlob` and `ReadTable` give lazy indexed reads, `rows`, `validate`, `stats` and `close` without loading the editor or stream writer (about 29% less gzip than the browser entry). The package now declares `sideEffects: false`.

## 0.5.1
- `ByteReadable.setEncoding` is now a type error, so byte chunks cannot silently become strings. Widen to `Readable` for text.
- Wrong-shaped JavaScript arguments that would silently select defaults now throw a `TypeError`: a bare delimiter string such as `openCsv(path, '\t')`, non-array `positions`, and non-boolean `checkFileChanges` or `overwrite`. Unknown option keys are still allowed.
- Cell edits accept narrow string arrays such as `('Tokyo' | 'Kyoto')[]` and generic nonempty tuples in TypeScript. A statically empty tuple is a type error (`appendRow([])`), and a dynamic empty array still throws at runtime.
- `ByteReadable` `'data'` listeners (`on`, `once`, `addListener`, `prependListener`, `prependOnceListener`, `removeListener`, `off`) are typed as receiving `Uint8Array`, as are `emit('data', ...)` and `listeners('data')`; a string listener is a type error. The stream remains assignable to `Readable` and works with `pipe` and `pipeline`.
- Fluent `ByteReadable` methods (`pause`, `resume`, `unpipe`, `wrap`, `destroy`, `removeAllListeners`, `setMaxListeners`) keep the byte type when chained, so `stream.pause().setEncoding('utf8')` is also a type error; widen to `Readable` first for text. Standard events keep their argument types, so `'error'` listeners receive an `Error`.
- A `Symbol` row position now reports `Invalid row Symbol()` as a `RangeError` instead of failing while formatting the message.
- The demo hides and disables the row editor while a retry is reading, so input typed during the wait is not silently discarded.
- `validate()` documentation now matches behavior: strict UTF-8 and this library's CSV dialect, not RFC 4180 conformance, delimiter choice or column counts.
- Demo speed-ratio captions now say "last row fetch" instead of attributing the previous fetch to the current operation.
- CI workflow runs with `contents: read` permissions.

## 0.5.0

- **Breaking (TypeScript)** Hand-built IDs, direct object spreads and IDs widened to plain row shapes no longer satisfy `RowId`. Keep the issued object typed as `RowId`. Copies made through generic helpers or `structuredClone` may still type-check, but are rejected at runtime as unknown rows.
- **Breaking (TypeScript)** Node stream iteration now yields `Uint8Array`, and `read()` returns `Uint8Array | null`. Code assuming strings, Buffer-specific methods or an unconditional read result may fail to compile.

## 0.4.3
- Document that the delimiter is never detected: TSV needs `{ delimiter: '\t' }`, or lines can read as one cell and validation can still pass. The demo now says its extension-based choice is demo behavior only.
- Add JSDoc to the public API so editor hovers explain row numbering, missing-row failures, `validate()` scope and `save()` defaults. Type declarations carry the comments; JavaScript output stays comment-free.
- `save()` to an existing path now reports that the destination exists and suggests a new path or `{ overwrite: true }`, keeping `code: 'EEXIST'` and the original error as `cause`.
- Out-of-range errors name the requested position: `Row 88 is out of range (positions are zero-based and include the header)`.
- Add runnable examples under `examples/` (read and edit, browser Blob, TSV validation) to the package, and rewrite `example.mjs` with `withCsv` and positional edits.
- Move save and file-option details out of the README opening into their own section, with Node.js, Browser, TSV and examples links up front.
- Invalid row positions now name the value and the requirement, and the `cacheBytes`/`recentRows` hover text matches the actual cache and recent-row slots. The demo hides the editor after a failed or cancelled jump so the previous row cannot be edited by mistake, and its speed ratio always pairs one fetch's time with that fetch's bytes.

## 0.4.2
- Read cells with `readRow` or `readRows` from a Node path or browser Blob.
- Edit current positions with `replaceRowAt`, `insertBeforeAt` and `deleteRowAt` on both entries.
- Node `save(path, { overwrite: true })` atomically replaces a destination, including the input. On Windows, the table keeps a temporary copy of the original input for reads until close. The default still refuses existing paths.

## 0.4.1
- Node `close()` waits for accepted saves. Cleanup failures warn without changing the save result.
- Node tables support `await using` through `Symbol.asyncDispose`.
- Add optional `checkFileChanges` to Node file options (`FileOptions`) for size and modification time checks after file reads.
- Smaller JavaScript builds. Type declarations keep the same signatures but omit JSDoc.

## 0.4.0
- Cache up to 16 recently used input blocks for repeated and nearby lookups.
- Scan in 1 MiB blocks by default during validation.
- Fit more fixed checkpoints into the index budget using their actual 17-byte size.
- Speed up strict streaming of unindexed ranges with the same fast scanner as indexed lookups.
- Clarify that `validate()` always checks RFC 4180 and UTF-8 strictly regardless of the opening mode.

## 0.3.0
- Keep confirmed record boundaries from completed scan blocks when a lookup is cancelled or fails.
- Fix edited row positions and open-ended iteration near `Number.MAX_SAFE_INTEGER`.
- Reject edits if reading the supplied cells closes the table.
- Share BOM handling and lookup retries. Extend regression coverage for short reads, strict retries and edited ranges.
- Reduce snapshot allocations for edited streams and saves.
- Add memory, snapshot and disk comparison benchmarks to the repository.
- Identify invalid source sizes and numeric options in errors and document memory defaults in TypeScript.

## 0.2.3
- Support cooperative cancellation with `getRow(n, { signal })` in Node.js and browsers.

## 0.2.2
- Reject directory paths (trailing separator) in `save()` on Windows, where linking would otherwise succeed.

## 0.2.1
- Re-resolve row positions when an edit lands during a failing row read, matching the strict-lookup behavior.

## 0.2.0
- Re-resolve row positions when an edit lands during a failing strict lookup, instead of returning the old row's syntax error.
- Add Node.js `withCsv(path, fn, options?)` for automatic close and `table.save(path)` for publishing complete snapshots to new files via hard links.
- Speed up bulk insertions and deletions by initializing both child references when creating AVL nodes.
- Speed up decoding of quoted CSV fields followed immediately by a delimiter.
- Keep reads small when decoding short indexed rows that cross a 4 KiB cache boundary.
- Speed up edited CSV streams by reusing a single read for most line endings and encoding cells without an intermediate array.
- Speed up bulk replacements by allocating per-row insertion lists only on first insertion.
- Check strict UTF-8 runs across index checkpoints against single-byte reads, including exact error positions.
- Speed up strict UTF-8 validation of consecutive three-byte characters, including Japanese text.
- Cover ASCII delimiters before quoted newlines at word and index boundaries in both parsing modes.
- Speed up indexing and validation by scanning runs of unquoted ASCII four bytes at a time.
- Reject changes to custom Source.size detected during reads to prevent stalled scans and inconsistent stream lengths.
- Speed up scans and decoding of quoted fields and skip line-ending reads for deletions without insertions.
- Expand regression coverage for concurrent reads and close, edit histories, stream snapshots and cancellation, and File/Blob slice boundaries.
- Speed up validation by consuming the transition out of an unquoted field in the scan loop.
- Reject directory paths in openCsv with EISDIR and prevent missing cells when an array shrinks during validation.
- Speed up CSV indexing and validation by avoiding repeated lookups near the ends of unquoted fields.
- Fix stale getRow results when rows are inserted, deleted or replaced while reading row bytes after a seek.
- Remove redundant parser state and simplify internal edit and validation code.
- Speed up insertion and deletion within large groups of added rows, including appended rows.
- Clarify shared TypeScript exports and direct replacement by added row ID.
- Reduce fixed checkpoint storage from 24 to 17 bytes while preserving the budget calculation and seek stride.
- Speed up index construction for long unquoted fields in both parsing modes.

- Recheck row positions after asynchronous seeks so concurrent edits cannot
  combine an old position with a different row's replacement or tail index.
- Reject unterminated quoted input when streaming appended rows in permissive
  mode. Streaming without appends still preserves raw input.

## 0.1.0

- Initial implementation: lazy byte-range reading of large UTF-8 CSV files,
  a fixed-stride index that records cumulative row counts and CSV parser
  state (resumable mid-quoted-field), stable row IDs, diff-based
  replace/insert/delete/append, and streaming output that passes unedited
  regions through as original bytes.
- Optional recent-row cache, measured against the fixed index under a shared
  budget (helps focused access, hurts random/sequential; off by default).
- Browser entry point (`lazy-csv/browser`) with Blob/File input and a Web
  ReadableStream output; the core has no Node or Buffer dependency.
- Verified on a generated 10 GiB CSV: first-row edit after reading 64 KiB,
  full index build and edited full-stream consumption measured.
- Added lazy `rows({ start, end, signal })` iteration over visible rows, with
  exclusive end bounds, cooperative cancellation and detection of structural edits.
- Added `maxRowBytes` and `RowTooLargeError` to prevent decoding oversized
  source records while preserving their editable IDs and raw streaming.
- Reuse consecutive row boundaries during indexed reads and look up appended
  records directly by ID for replacement.
- Fixed rejection of genuine Uint8Array source results from other JS realms.
- Added a per-table `delimiter` for tab-separated and other single-byte
  ASCII formats, shared by indexing, decoding and edit serialization.
- Added opt-in `strict` CSV and UTF-8 checks for row reads and streaming.
  `CsvSyntaxError` reports the error code, original row and absolute byte.
- Added cancellable `validate()` to check the original source before saving
  and count its records without decoding whole rows. Strict tables reuse
  verified checkpoints. Existing defaults remain permissive.
- Look up inserted records directly by ID for replacement, so replacing many
  rows inserted before the same original row no longer rescans the group.
