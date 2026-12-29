import { copyPositions, collectRows, ReadTable, type Options } from './core.js'
import { BlobSource } from './blob.js'
export { ReadTable }
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type Options, type Source, type RowId, type Row, type RowRange } from './core.js'

/** Open a File or Blob for lazy read-only access. Call close() when done. */
export function openBlob(blob: Blob, options?: Options): ReadTable {
  return new ReadTable(new BlobSource(blob), options)
}

/**
 * Read the cells of several zero-based positions (header included) from a
 * Blob, in request order including duplicates. One missing row rejects the
 * whole call with `RangeError`.
 */
export async function readRows(blob: Blob, positions: readonly number[], options?: Options) {
  const table = openBlob(blob, options)
  try {
    return await collectRows(table, copyPositions(positions))
  } finally {
    await table.close()
  }
}

/** Read the cells of one zero-based position (header included) from a Blob. */
export async function readRow(blob: Blob, n: number, options?: Options) {
  return (await readRows(blob, [n], options))[0]
}
