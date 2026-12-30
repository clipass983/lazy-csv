# Changelog

## 0.6.0 - 2026-12-30
- Check insertion anchors once and reject invalid cell array lengths before editing.
- Read positions by index, honor already aborted signals even when their cancellation method returns, and validate BlobSource byte ranges.
- Reject extra arguments to stream(), unsupported signals in save options and extra primitive edit arguments before I/O or edits.
- Reject invalid Blob slice results instead of interpreting numbers as zero-filled buffers.
- Stop pending `rows()` reads on structural edits so later CSV errors cannot mask invalidation.
- Reject numeric `next()` arguments in TypeScript and at runtime. Clarify that `rows()` bounds count visible rows while original row IDs use byte offsets.
- Release the input source and edits on close while keeping final statistics.
- Limit temporary strings when decoding fields with many escaped quotes.
- Avoid evicting the next block when reading short rows across a single-slot cache boundary.
- Reject row IDs passed to `rows()` and diagnose misplaced options and arrays in `next()` types.
- Export Node `ReadOptions` and clarify syntax error precedence for `readRow` and `readRows`.
- Resolve Windows drive-relative save destinations against the drive’s working directory.
- Compare nanosecond modification times in `checkFileChanges`.
- Reject extra string arguments to edits with a `TypeError` before changing rows.
- Document concurrent edits, missing awaits, blank rows, trailing newlines and error precedence in both READMEs.
- Prefer the abort reason when a pending source read fails after cancellation in `getRow`, `rows` or `validate`.
- Reject extra row arrays, IDs, a second numeric `deleteRowAt` position and misplaced options with a `TypeError` while allowing unrelated metadata.
- Show how to delete multiple rows in descending order in both READMEs.
- Release cached blocks and index arrays on close while retaining final statistics.
- Use 1 MiB input blocks for `cacheBytes` above 16 MiB to bound allocation on large sources.
- Let colliding recent rows use a neighboring slot to avoid repeated scans without changing the index budget.
- Remove empty edit groups when the last insertion is undone so unchanged output stays contiguous.
- Reject `signal` in `openCsv`, `withCsv` and `openBlob` options. Pass it to a read operation instead. Both Blob entries export `ReadOptions` for one-shot reads.
- TypeScript now rejects `rows().next(options)` even when the signal property is optional.
- Node.js streams emit `error` when a source read rejects with a falsy reason. The error retains the reason as `cause`.
- Prevent another source read when a `Source.size` getter triggers abort, destroy or cancel.
- Diagnose a bare signal or an object containing `signal` in extra arguments to `getRow`, `validate`, table constructors, `openCsv`, `openBlob`, `withCsv`, edits, `stream` and `save` with a `TypeError` pointing to the supported read options.
- `rows().next(signal)` and `rows().next({ signal })` now reject with `TypeError`. Use `rows({ signal })`. The new `RowIterator` type also catches these mistakes in TypeScript. Bounded iterators check for structural edits and cancellation even on the pull immediately after the last row.
- Node.js `destroy()` and browser `cancel()` stop additional source reads, including short-read retries. Pending reads can still finish.
- Check every logical row in the TSV example. Both READMEs and the Node.js JSDoc explain that calling `setEncoding` via a `Readable` alias also switches the original `ByteReadable` to strings.
- `rows` captures `start`, `end` and the live `signal` at call time on all three entries. The first `next()` rejects any extra argument (even `undefined`) with `TypeError`. Unknown option keys are still ignored.
- Node.js `save` reports non-string paths with a `TypeError` suggesting `fileURLToPath`. An insufficient `indexBudgetBytes` now reports the required byte count.
- Both READMEs explain whole-row re-encoding, when default output can copy malformed input, and how to use `satisfies` with one-shot reads that include `signal`.
- Add a seeded test that compares repeated row edits against an array model, including deleted IDs, stream snapshots and reopened saves with mixed line endings, empty cells and a BOM.
- Fix missed newlines in blocks ≥4 GiB and gaps or infinite retries when a custom `Source` overrides `Uint8Array.length`.
- Faster empty-cell output. Streaming four appended rows of 50,000 empty cells each fell from 59.7 ms (50–82) to 13.4 ms (12–23), medians and ranges over 19 runs on Node.js 24.22.1.
- All three entries reject extra arguments to `readRow` and `readRows` with `TypeError`. Pass `{ signal }` in the third argument.
- `rows` checks for cancellation even on empty ranges. Invalid string positions are quoted in `getRow` and `rows` errors.
- Both READMEs show how to include the row kind in `Map` keys and preserve output bytes when `Response.text()` strips a BOM. Row IDs and stream bytes are unchanged.
- `readRow` and `readRows` now honor `options.signal` on all three entries. Cancellation rejects the whole request with `signal.reason`.
- Numeric arguments to `deleteRow`, `replaceRow` and `insertBefore` now raise a `TypeError` pointing to the corresponding positional method. Both Blob entries explain the File or Blob requirement for path strings. `withCsv` reports a missing or misplaced callback before opening the file.
- Both READMEs show how to apply changes to `getRow` cells with `replaceRow` and how to distinguish `RowTooLargeError` from other `RangeError` instances.
- Add `lazy-csv/read` for File or Blob input. `openBlob` returns a `ReadTable` with `getRow`, `rows`, `validate`, `stats` and `close` without loading the editor or stream writer. The entry also exports `readRow` and `readRows`, which close their table even on error. The package now declares `sideEffects: false`.
- `readRows` copies the positions array at call time on all three entries. Node.js captures file options before opening the file.
- `getRow`, `rows` and `validate` reject malformed options, invalid signals and a bare `AbortSignal` in or immediately after the options slot with `TypeError`. Use `{ signal }`.
- Even in default mode, an unclosed quoted field detected at EOF now reports `CsvSyntaxError` with code `UNCLOSED_QUOTE`, the original row index and the input size as the byte offset. Existing `SyntaxError` catches still work.
- After successful validation, `validate()` retains its extra block only for default-mode inputs of at most 1 MiB. This block is used when `cacheBytes` is at least 4 KiB and below 1 MiB.
- If both the `withCsv` callback and `close()` fail, `withCsv` rejects with an `AggregateError`. Its `errors` list contains the callback error first and the close error second. The callback error is also the `cause`. Single failures pass through unchanged.
- Align both READMEs and declaration comments on entry points, row IDs, cancellation, validation and `stats()`. Document the Node.js TypeScript prerequisite, delimiter typos, the initial scan and the index cost of `recentRows: 1`. The standalone overwrite example awaits each save to prevent an older snapshot from winning.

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
