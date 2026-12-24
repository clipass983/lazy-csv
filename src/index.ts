import { dirname, isAbsolute, sep } from 'node:path'
import { link, rename, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { TableCore, collectRows, type Options } from './core.js'
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type Options, type Source, type RowId, type Row, type RowRange } from './core.js'

export type FileOptions = Options & { checkFileChanges?: boolean }

export class LazyTable extends TableCore {
  [Symbol.asyncDispose]() {
    return this.close()
  }

  async save(path: string, { overwrite = false }: { overwrite?: boolean } = {}): Promise<void> {
    const data = this.chunks()
    if (path.endsWith('/') || path.endsWith(sep)) throw Object.assign(new Error('Expected a file path, got a directory path'), { code: 'EISDIR', path })
    if (!isAbsolute(path)) path = process.cwd() + sep + path
    return this.trackOutput(this.write(path, data, overwrite === true))
  }

  private async write(path: string, data: AsyncIterable<Uint8Array>, overwrite: boolean) {
    const dir = await mkdtemp(dirname(path) + sep + '.lazy-csv-')
    const temp = dir + sep + 'output'
    try {
      await writeFile(temp, data, { flag: 'wx', mode: overwrite ? 0o600 : undefined })
      await (overwrite ? rename : link)(temp, path)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(error => process.emitWarning(error))
    }
  }

  stream(): Readable {
    return Readable.from(this.chunks(), { objectMode: false })
  }
}

export async function openCsv(path: string, options?: FileOptions) {
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (stat.isDirectory()) throw Object.assign(new Error("Expected a file, got a directory"), { code: "EISDIR", path })
    const check = options?.checkFileChanges
    return new LazyTable({
      size: stat.size,
      async read(offset, length) {
        const buffer = Buffer.allocUnsafe(length)
        const { bytesRead } = await file.read(buffer, 0, length, offset)
        if (check) {
          const now = await file.stat()
          if (now.size !== stat.size || now.mtimeMs !== stat.mtimeMs) throw Error('Source file changed')
        }
        return buffer.subarray(0, bytesRead)
      },
      close: () => file.close()
    }, options)
  } catch (error) {
    await file.close()
    throw error
  }
}

export async function withCsv<T>(path: string, run: (table: LazyTable) => T | Promise<T>, options?: FileOptions) {
  const table = await openCsv(path, options)
  try {
    return await run(table)
  } finally {
    await table.close()
  }
}

export function readRows(path: string, positions: readonly number[], options?: FileOptions) {
  return withCsv(path, table => collectRows(table, positions), options)
}

export async function readRow(path: string, n: number, options?: FileOptions) {
  return (await readRows(path, [n], options))[0]
}
