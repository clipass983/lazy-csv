import { TableCore } from './editable.js'
import type { Options } from './core.js'
import { BlobSource } from './blob.js'
export { BlobSource }

export {
  readRow, readRows, CsvSyntaxError, type CsvErrorCode, RowTooLargeError,
  type Options, type Source, type RowId, type Row, type RowRange
} from './read.js'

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

