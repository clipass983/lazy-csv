import { dirname, isAbsolute, sep } from 'node:path'
import { link, lstat, rename, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { TableCore, checkOptions, collectRows, type Options } from './core.js'
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type Options, type Source, type RowId, type Row, type RowRange } from './core.js'

type OtherListener = (...args: any[]) => void

// Standard events keep their argument types ('data' narrowed to bytes);
// the fallback overload excludes those literals, so a listener for another
// event shape cannot accept string chunks for 'data' or a string 'error'.
interface ByteEventMap {
  close: []
  data: [chunk: Uint8Array]
  end: []
  error: [err: Error]
  pause: []
  readable: []
  resume: []
}
type ByteListener<E extends keyof ByteEventMap> = (...args: ByteEventMap[E]) => void
type CustomEvent<E> = E extends keyof ByteEventMap ? never : E

interface ByteMembers {
  on<E extends keyof ByteEventMap>(event: E, listener: ByteListener<E>): this
  on<E extends string | symbol>(event: CustomEvent<E>, listener: OtherListener): this
  once<E extends keyof ByteEventMap>(event: E, listener: ByteListener<E>): this
  once<E extends string | symbol>(event: CustomEvent<E>, listener: OtherListener): this
  addListener<E extends keyof ByteEventMap>(event: E, listener: ByteListener<E>): this
  addListener<E extends string | symbol>(event: CustomEvent<E>, listener: OtherListener): this
  prependListener<E extends keyof ByteEventMap>(event: E, listener: ByteListener<E>): this
  prependListener<E extends string | symbol>(event: CustomEvent<E>, listener: OtherListener): this
  prependOnceListener<E extends keyof ByteEventMap>(event: E, listener: ByteListener<E>): this
  prependOnceListener<E extends string | symbol>(event: CustomEvent<E>, listener: OtherListener): this
  removeListener<E extends keyof ByteEventMap>(event: E, listener: ByteListener<E>): this
  removeListener<E extends string | symbol>(event: CustomEvent<E>, listener: OtherListener): this
  off<E extends keyof ByteEventMap>(event: E, listener: ByteListener<E>): this
  off<E extends string | symbol>(event: CustomEvent<E>, listener: OtherListener): this
  emit<E extends keyof ByteEventMap>(event: E, ...args: ByteEventMap[E]): boolean
  emit<E extends string | symbol>(event: CustomEvent<E>, ...args: any[]): boolean
  listeners<E extends keyof ByteEventMap>(event: E): ByteListener<E>[]
  listeners<E extends string | symbol>(event: CustomEvent<E>): OtherListener[]
  rawListeners<E extends keyof ByteEventMap>(event: E): ByteListener<E>[]
  rawListeners<E extends string | symbol>(event: CustomEvent<E>): OtherListener[]
  listenerCount<E extends keyof ByteEventMap>(event: E, listener?: ByteListener<E>): number
  listenerCount<E extends string | symbol>(event: CustomEvent<E>, listener?: OtherListener): number
  removeAllListeners(event?: string | symbol): this
  /** Byte mode only: widen to `Readable` first if you need text chunks. */
  setEncoding(encoding: never): this
  // Fluent methods redeclared with polymorphic `this`, so chaining keeps
  // the byte guarantee instead of widening back to plain `Readable`.
  pause(): this
  resume(): this
  unpipe(destination?: NodeJS.WritableStream): this
  wrap(stream: NodeJS.ReadableStream): this
  destroy(error?: Error): this
  setMaxListeners(n: number): this
  [Symbol.asyncIterator](): NodeJS.AsyncIterator<Uint8Array>
  iterator(options?: Parameters<Readable['iterator']>[0]): NodeJS.AsyncIterator<Uint8Array>
  read(size?: number): Uint8Array | null
}

/**
 * Node.js `Readable` whose chunks are `Uint8Array`, as returned by
 * `stream()`: async iteration, `read()` and `'data'` listeners all see
 * bytes. It is assignable to `Readable`; widen to `Readable` first for
 * text chunks or APIs that need the plain type.
 */
export type ByteReadable = Omit<Readable,
  'on' | 'once' | 'addListener' | 'prependListener' | 'prependOnceListener' |
  'removeListener' | 'off' | 'emit' | 'listeners' | 'rawListeners' |
  'listenerCount' | 'removeAllListeners' | 'setEncoding' | 'pause' |
  'resume' | 'unpipe' | 'wrap' | 'destroy' | 'setMaxListeners' |
  'read' | 'iterator' | typeof Symbol.asyncIterator
> & ByteMembers

/** Node.js file options: the shared `Options` plus file-change detection. */
export type FileOptions = Options & {
  /**
   * After each file read, reject if the open file's size or modification
   * time changed since opening. Off by default; cached reads and same-size,
   * same-mtime changes can go undetected. Keep the input immutable.
   */
  checkFileChanges?: boolean
}

const prepareOverwrite = new WeakMap<LazyTable, (path: string) => Promise<void>>()

function checkFileOptions(options: FileOptions | undefined): void {
  if (options?.checkFileChanges !== undefined &&
      typeof options.checkFileChanges !== 'boolean')
    throw TypeError('Expected boolean checkFileChanges option')
}

function cleanup(dir: string) {
  return rm(dir, { recursive: true, force: true }).catch(error => process.emitWarning(error))
}

/** Node.js table over a file or custom `Source`. See `openCsv` and `withCsv`. */
export class LazyTable extends TableCore {
  /** Close the table on scope exit with `await using`. Finish streams first. */
  [Symbol.asyncDispose]() {
    return this.close()
  }

  /**
   * Write the edited result to `path`, snapshotting the table at call time.
   * The table stays open; await each save to catch its own errors.
   * By default an existing destination fails with `EEXIST`. With
   * `{ overwrite: true }` the completed file atomically replaces the
   * destination, including the input file; existing metadata is not kept.
   */
  async save(path: string, options: { overwrite?: boolean } = {}): Promise<void> {
    checkOptions(options, 'save options', { boolean: 'pass { overwrite: true } instead' })
    const { overwrite = false } = options
    if (typeof overwrite !== 'boolean') throw TypeError('Expected boolean overwrite option')
    const data = this.chunks()
    if (path.endsWith('/') || path.endsWith(sep)) throw Object.assign(new Error('Expected a file path, got a directory path'), { code: 'EISDIR', path })
    if (!isAbsolute(path)) path = process.cwd() + sep + path
    return this.trackOutput(this.write(path, data, overwrite))
  }

  private async write(path: string, data: AsyncIterable<Uint8Array>, overwrite: boolean) {
    const dir = await mkdtemp(dirname(path) + sep + '.lazy-csv-')
    const temp = dir + sep + 'output'
    try {
      await writeFile(temp, data, { flag: 'wx', mode: overwrite ? 0o600 : undefined })
      if (overwrite) await prepareOverwrite.get(this)?.(path)
      try {
        await (overwrite ? rename : link)(temp, path)
      } catch (error) {
        if (!overwrite && (error as NodeJS.ErrnoException).code === 'EEXIST')
          throw Object.assign(
            new Error(`Destination already exists: ${path}. Save to a new path or pass { overwrite: true } to replace it`, { cause: error }),
            { code: 'EEXIST', path })
        throw error
      }
    } finally {
      await cleanup(dir)
    }
  }

  /**
   * Stream the edited result as Uint8Array chunks. Captures a snapshot at call time;
   * unedited ranges keep their original bytes.
   */
  stream(): ByteReadable {
    return Readable.from(this.chunks(), { objectMode: false }) as ByteReadable
  }
}

/**
 * Open a CSV/TSV file as a table. Reads no data until the first row access.
 * The delimiter is not detected from the filename: pass
 * `{ delimiter: '\t' }` for TSV. You close the table yourself, or use
 * `withCsv`. Directory paths reject with `EISDIR`.
 */
export async function openCsv(path: string, options?: FileOptions) {
  checkFileOptions(options)
  let file = await open(path, 'r')
  try {
    let stat = await file.stat()
    if (stat.isDirectory()) throw Object.assign(new Error("Expected a file, got a directory"), { code: "EISDIR", path })
    const check = options?.checkFileChanges
    let snapshot: string | undefined
    async function read(offset: number, length: number) {
      const buffer = Buffer.allocUnsafe(length)
      const { bytesRead } = await file.read(buffer, 0, length, offset)
      if (check) {
        const now = await file.stat()
        if (now.size !== stat.size || now.mtimeMs !== stat.mtimeMs) throw Error('Source file changed')
      }
      return buffer.subarray(0, bytesRead)
    }

    // On Windows, serialize handle changes with reads (including their stat checks).
    let pending = Promise.resolve()
    function enqueue<T>(task: () => Promise<T>) {
      const result = pending.then(task)
      pending = result.then(() => {}, () => {})
      return result
    }

    const windows = process.platform === 'win32'
    const table = new LazyTable({
      size: stat.size,
      read: windows ? (offset, length) => enqueue(() => read(offset, length)) : read,
      async close() {
        try {
          await file.close()
        } finally {
          if (snapshot) await cleanup(snapshot)
        }
      }
    }, options)

    async function* originalBytes() {
      for (let offset = 0; offset < stat.size;) {
        const chunk = await read(offset, Math.min(1024 * 1024, stat.size - offset))
        if (!chunk.length) throw Error('Source file changed')
        offset += chunk.length
        yield chunk
      }
    }

    if (windows) prepareOverwrite.set(table, destination => enqueue(async () => {
      if (snapshot) return
      // Compare file IDs without following a destination symlink.
      const target = await lstat(destination, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!target?.isFile()) return
      const input = await file.stat({ bigint: true })
      if (target.dev !== input.dev || target.ino !== input.ino) return

      // Windows can reject replacement of an open file. Keep the original
      // bytes available even if the subsequent rename fails.
      const dir = await mkdtemp(dirname(destination) + sep + '.lazy-csv-')
      try {
        const copy = dir + sep + 'input'
        await writeFile(copy, originalBytes(), { flag: 'wx', mode: 0o600 })
        const next = await open(copy, 'r')
        const nextStat = await next.stat().catch(async error => {
          await next.close()
          throw error
        })
        const previous = file
        file = next
        stat = nextStat
        snapshot = dir
        await previous.close()
      } finally {
        if (!snapshot) await cleanup(dir)
      }
    }))
    return table
  } catch (error) {
    await file.close()
    throw error
  }
}

/**
 * Open a file, run `run(table)`, and close the table even if it throws.
 * Returns what `run` returns. Await all I/O inside `run`.
 */
export async function withCsv<T>(path: string, run: (table: LazyTable) => T | Promise<T>, options?: FileOptions) {
  const table = await openCsv(path, options)
  try {
    return await run(table)
  } finally {
    await table.close()
  }
}

/**
 * Read the cells of several zero-based positions (header included), in
 * request order including duplicates, sharing one index. One missing row
 * rejects the whole call with `RangeError`.
 */
export function readRows(path: string, positions: readonly number[], options?: FileOptions) {
  return withCsv(path, table => collectRows(table, positions), options)
}

/** Read the cells of one zero-based position (header included). */
export async function readRow(path: string, n: number, options?: FileOptions) {
  return (await readRows(path, [n], options))[0]
}
