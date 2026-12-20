import { dirname, isAbsolute, sep } from 'node:path'
import { link, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { TableCore, type Options } from './core.js'
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type Options, type Source, type RowId, type Row, type RowRange } from './core.js'

export class LazyTable extends TableCore {
  async save(path: string): Promise<void> {
    const data = this.chunks()
    if (path.endsWith('/') || path.endsWith(sep)) throw Object.assign(new Error('Expected a file path, got a directory path'), { code: 'EISDIR', path })
    if (!isAbsolute(path)) path = process.cwd() + sep + path
    const dir = await mkdtemp(dirname(path) + sep + '.lazy-csv-')
    const temp = dir + sep + 'output'
    try {
      await writeFile(temp, data, { flag: 'wx' })
      await link(temp, path)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  stream(): Readable {
    return Readable.from(this.chunks(), { objectMode: false })
  }
}

export async function openCsv(path: string, options?: Options) {
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (stat.isDirectory()) throw Object.assign(new Error("Expected a file, got a directory"), { code: "EISDIR", path })
    return new LazyTable({
      size: stat.size,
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

export async function withCsv<T>(path: string, run: (table: LazyTable) => T | Promise<T>, options?: Options) {
  const table = await openCsv(path, options)
  try {
    return await run(table)
  } finally {
    await table.close()
  }
}
