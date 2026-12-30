import { checkArgs, checkExtra, rowRequest, ReadTable, type Options, type ReadOptions } from './core.js'
import { BlobSource, type BlobInput } from './blob.js'
export { ReadTable }
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type ReadOptions, type Options, type Source, type RowId, type Row, type RowRange, type RowIterator } from './core.js'

/**
 * Return a read-only table over a File or Blob immediately, without reading
 * bytes. Pass `{ delimiter: '\t' }` for TSV. Await `close()` when done.
 */
export function openBlob(blob: BlobInput, options?: Options): ReadTable {
  checkExtra(arguments, 2, 1)
  return new ReadTable(new BlobSource(blob), options)
}

/**
 * If malformed CSV is encountered before EOF confirms a missing row,
 * `CsvSyntaxError` can take precedence over `RangeError`.
 *
 * Read cells from a File or Blob using one index. Copies the positions
 * array at call time and preserves order and duplicates. Positions are
 * zero-based and include the header. An invalid or missing position rejects
 * the whole call with `RangeError`. Passing a non-array rejects with
 * `TypeError`. Pass `{ signal }` to cancel the whole request. Closes the
 * table even on failure.
 */
export async function readRows(blob: BlobInput, positions: readonly number[], options?: ReadOptions) {
  checkArgs(arguments.length)
  const table = new ReadTable(new BlobSource(blob), options)
  let request, rows
  try {
    request = rowRequest(positions, options)
    rows = await request.read(table)
  } finally {
    await table.close()
  }
  request.signal?.throwIfAborted()
  return rows
}

/**
 * Read one row's cells from a File or Blob and close the table even on
 * failure. Positions are zero-based and include the header. Invalid or
 * missing positions reject with `RangeError`. Pass `{ signal }` to cancel the read.
 * If the scan detects malformed CSV before confirming the row is past EOF,
 * it rejects with `CsvSyntaxError` first.
 */
export async function readRow(blob: BlobInput, n: number, options?: ReadOptions) {
  checkArgs(arguments.length)
  return (await readRows(blob, [n], options))[0]
}
