import { TableCore, collectRows, type Options } from './core.js'
import type { Source } from './source.js'
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type Options, type Source, type RowId, type Row, type RowRange } from './core.js'

/** A `Source` over a File or Blob. Only requested byte ranges are sliced. */
export class BlobSource implements Source {
  constructor(private readonly blob: Blob) {}
  get size() { return this.blob.size }

  async read(offset: number, length: number) {
    return new Uint8Array(await this.blob.slice(offset, offset + length).arrayBuffer())
  }
}

/** Browser table over a Blob or custom `Source`. See `openBlob`. */
export class LazyTable extends TableCore {
  /**
   * Stream the edited result as bytes, pulled on demand. Captures a snapshot
   * at call time; unedited ranges keep their original bytes.
   */
  stream(): ReadableStream<Uint8Array> {
    const iterator = this.chunks()
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const result = await iterator.next()
        if (result.done) controller.close()
        else controller.enqueue(result.value)
      },
      async cancel() {
        await iterator.return()
      }
    }, { highWaterMark: 0 })
  }
}

/**
 * Open a File or Blob as a table. Returns immediately and reads no data
 * until the first row access. The delimiter is not detected from the file
 * name: pass `{ delimiter: '\t' }` for TSV. Call `close()` when done.
 */
export function openBlob(blob: Blob, options?: Options): LazyTable {
  return new LazyTable(new BlobSource(blob), options)
}

/**
 * Read the cells of several zero-based positions (header included) from a
 * Blob, in request order including duplicates. One missing row rejects the
 * whole call with `RangeError`.
 */
export async function readRows(blob: Blob, positions: readonly number[], options?: Options) {
  const table = openBlob(blob, options)
  try {
    return await collectRows(table, positions)
  } finally {
    await table.close()
  }
}

/** Read the cells of one zero-based position (header included) from a Blob. */
export async function readRow(blob: Blob, n: number, options?: Options) {
  return (await readRows(blob, [n], options))[0]
}
