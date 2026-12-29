import { rowRequest, ReadTable, type Options, type ReadOptions } from './core.js'
import { BlobSource } from './blob.js'
export { ReadTable }
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type Options, type Source, type RowId, type Row, type RowRange } from './core.js'

/**
 * Return a read-only table over a File or Blob immediately, without reading
 * bytes. Pass `{ delimiter: '\t' }` for TSV. Await `close()` when done.
 */
export function openBlob(blob: Blob, options?: Options): ReadTable {
  return new ReadTable(new BlobSource(blob), options)
}

/**
 * Read cells from a File or Blob using one index. Copies the positions
 * array at call time and preserves order and duplicates. Positions are
 * zero-based and include the header. An invalid or missing position rejects
 * the whole call with `RangeError`. Passing a non-array rejects with
 * `TypeError`. Pass `{ signal }` to cancel the whole request. Closes the
 * table even on failure.
 */
export async function readRows(blob: Blob, positions: readonly number[], options?: ReadOptions) {
  const table = openBlob(blob, options)
  try {
    return await rowRequest(positions, options)(table)
  } finally {
    await table.close()
  }
}

/**
 * Read one row's cells from a File or Blob and close the table even on
 * failure. Positions are zero-based and include the header. Invalid or
 * missing positions reject with `RangeError`. Pass `{ signal }` to cancel the read.
 */
export async function readRow(blob: Blob, n: number, options?: ReadOptions) {
  return (await readRows(blob, [n], options))[0]
}
