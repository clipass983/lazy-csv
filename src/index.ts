import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { TableCore, type Options } from './core.js'
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type Options, type Source, type RowId, type Row, type RowRange } from './core.js'

export class LazyTable extends TableCore {
  stream(): Readable {
    return Readable.from(this.chunks(), { objectMode: false })
  }
}

export async function openCsv(path: string, options?: Options) {
  const file = await open(path, 'r')
  try {
    return new LazyTable({
      size: (await file.stat()).size,
      async read(offset, length) {
        const buffer = Buffer.allocUnsafe(length)
        const { bytesRead } = await file.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      },
      close: () => file.close()
    }, options)
  } catch (error) {
    await file.close()
    throw error
  }
}
