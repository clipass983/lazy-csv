import { TableCore, checkStream } from './editable.js'
import { checkExtra, type Options } from './core.js'
import { BlobSource, type BlobInput } from './blob.js'
export { BlobSource }

export {
  readRow, readRows, CsvSyntaxError, type CsvErrorCode, RowTooLargeError,
  type ReadOptions, type Options, type Source, type RowId, type Row, type RowRange, type RowIterator
} from './read.js'

/** Editable browser table. Use `openBlob` for a File or Blob, or pass a `Source` to the constructor. */
export class LazyTable extends TableCore {
  /**
   * Stream the edited result as bytes, pulled on demand. Captures a snapshot
   * at call time. Unedited ranges keep their original bytes. Finish or
   * cancel the stream before closing the table.
   */
  stream(): ReadableStream<Uint8Array> {
    checkStream(arguments)
    const abort = new AbortController()
    const iterator = this.chunks(abort.signal)
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const result = await iterator.next()
        if (result.done) controller.close()
        else controller.enqueue(result.value)
      },
      async cancel() {
        abort.abort()
        await iterator.return()
      }
    }, { highWaterMark: 0 })
  }
}

/**
 * Return an editable table over a File or Blob immediately, without reading
 * bytes. Pass `{ delimiter: '\t' }` for TSV. Await `close()` when done.
 */
export function openBlob(blob: BlobInput, options?: Options): LazyTable {
  checkExtra(arguments, 2, 1)
  return new LazyTable(new BlobSource(blob), options)
}

