import { TableCore, collectRows, type Options } from './core.js'
import type { Source } from './source.js'
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type Options, type Source, type RowId, type Row, type RowRange } from './core.js'

export class BlobSource implements Source {
  constructor(private readonly blob: Blob) {}
  get size() { return this.blob.size }

  async read(offset: number, length: number) {
    return new Uint8Array(await this.blob.slice(offset, offset + length).arrayBuffer())
  }
}

export class LazyTable extends TableCore {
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

export function openBlob(blob: Blob, options?: Options): LazyTable {
  return new LazyTable(new BlobSource(blob), options)
}

export async function readRows(blob: Blob, positions: readonly number[], options?: Options) {
  const table = openBlob(blob, options)
  try {
    return await collectRows(table, positions)
  } finally {
    await table.close()
  }
}

export async function readRow(blob: Blob, n: number, options?: Options) {
  return (await readRows(blob, [n], options))[0]
}
