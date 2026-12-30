import paths, { dirname, sep } from 'node:path'
import { link, lstat, rename, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { Abortable } from 'node:events'
import { TableCore, checkStream } from './editable.js'
import { checkOptions, checkArgs, checkExtra, rowRequest, type Options, type ReadOptions as CoreReadOptions } from './core.js'
export { CsvSyntaxError, type CsvErrorCode } from './dialect.js'
export { RowTooLargeError, type Options, type Source, type RowId, type Row, type RowRange, type RowIterator } from './core.js'

export type ReadOptions = CoreReadOptions<FileOptions>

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

interface ListenerMethod<Stream> {
  <E extends keyof ByteEventMap>(event: E, listener: (this: Stream, ...args: ByteEventMap[E]) => void): Stream
  <E extends string | symbol>(event: CustomEvent<E>, listener: OtherListener): Stream
}

type ByteOp<T> = (chunk: Uint8Array, options?: Abortable) => T | Promise<T>
type ByteReducer<T> = (previous: T, chunk: Uint8Array, options?: Abortable) => T | Promise<T>
type OpOptions = Parameters<Readable['forEach']>[1]
type MapOptions = Parameters<Readable['map']>[1]

interface ByteMembers {
  on: ListenerMethod<this>
  once: ListenerMethod<this>
  addListener: ListenerMethod<this>
  prependListener: ListenerMethod<this>
  prependOnceListener: ListenerMethod<this>
  removeListener: ListenerMethod<this>
  off: ListenerMethod<this>
  emit<E extends keyof ByteEventMap>(event: E, ...args: ByteEventMap[E]): boolean
  emit<E extends string | symbol>(event: CustomEvent<E>, ...args: any[]): boolean
  listeners<E extends keyof ByteEventMap>(event: E): ByteListener<E>[]
  listeners<E extends string | symbol>(event: CustomEvent<E>): OtherListener[]
  rawListeners: ByteMembers['listeners']
  listenerCount<E extends keyof ByteEventMap>(event: E, listener?: ByteListener<E>): number
  listenerCount<E extends string | symbol>(event: CustomEvent<E>, listener?: OtherListener): number
  removeAllListeners(event?: string | symbol): this
  /** Calling this through a `Readable` alias switches all references to text. */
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

  // Readable's operators otherwise expose chunks as any. Only transforms
  // that can change the chunk type return a general Readable.
  toArray(options?: Abortable): Promise<Uint8Array[]>
  forEach(fn: ByteOp<void>, options?: OpOptions): Promise<void>
  map(fn: ByteOp<unknown>, options?: MapOptions): Readable
  flatMap(fn: ByteOp<unknown>, options?: OpOptions): Readable
  filter(fn: ByteOp<boolean>, options?: MapOptions): ByteReadable
  take(limit: number, options?: Abortable): ByteReadable
  drop(limit: number, options?: Abortable): ByteReadable
  some(fn: ByteOp<boolean>, options?: OpOptions): Promise<boolean>
  every(fn: ByteOp<boolean>, options?: OpOptions): Promise<boolean>
  find<T extends Uint8Array>(fn: (chunk: Uint8Array, options?: Abortable) => chunk is T, options?: OpOptions): Promise<T | undefined>
  find(fn: ByteOp<boolean>, options?: OpOptions): Promise<Uint8Array | undefined>
  reduce(fn: ByteReducer<Uint8Array>): Promise<Uint8Array>
  reduce<T>(fn: ByteReducer<T>, initial: T, options?: Abortable): Promise<T>
}

/**
 * Node.js byte stream returned by `stream()`. Async iteration and `'data'`
 * listeners receive `Uint8Array`. `read()` returns `Uint8Array | null`.
 * For text, assign to `Readable` and call `setEncoding` on that reference.
 * This changes the same stream. Even the original `ByteReadable` then yields
 * strings despite its static type. Use a fresh `stream()` for bytes.
 */
export type ByteReadable = Omit<Readable, keyof ByteMembers> & ByteMembers

/** Shared `Options` plus file-change detection for Node.js path functions. */
export type FileOptions = Options & {
  /**
   * After each file read, reject if the open file's size or modification
   * time changed since opening. Off by default. Cached reads, path replacements
   * and same-size, same-mtime changes can go undetected. Keep the input immutable.
   */
  checkFileChanges?: boolean
}

const prepareOverwrite = new WeakMap<LazyTable, (path: string) => Promise<void>>()

function cleanup(dir: string) {
  return rm(dir, { recursive: true, force: true }).catch(error => process.emitWarning(error))
}

/** Editable Node.js table. Use `openCsv` or `withCsv` for a path, or pass a `Source` to the constructor. */
export class LazyTable extends TableCore {
  // Preserve POSIX symlink/.. traversal. Windows tracks a cwd per drive.
  private static savePath(path: string, api = paths) {
    return api.sep === '\\' ? api.resolve(path)
      : api.isAbsolute(path) ? path : process.cwd() + '/' + path
  }

  /** Close the table on scope exit with `await using`. Finish streams first. */
  [Symbol.asyncDispose]() {
    checkExtra(arguments, 0)
    return this.close()
  }

  /**
   * Write the edited result to `path`, snapshotting the table at call time.
   * The table stays open. Await each save to catch its own errors.
   * The default requires hard links and fails with `EEXIST` if the path
   * exists. With `{ overwrite: true }` the completed file atomically replaces
   * the destination, including the input file. Existing metadata is lost.
   * The last successful rename determines the contents. For the same path,
   * await each overwrite before starting the next one.
   */
  async save(path: string, options: { overwrite?: boolean } = {}): Promise<void> {
    checkExtra(arguments, 2, 1, 'pass save options { overwrite }. Pass { signal } to getRow, rows or validate')
    if (typeof path !== 'string') throw TypeError('Expected path string. Use fileURLToPath')
    checkOptions(options, typeof options === 'boolean' ? 'pass { overwrite: true } instead' : 'pass { overwrite }', 'save options')
    const { overwrite = false } = options
    if (typeof overwrite !== 'boolean') throw TypeError('Expected boolean overwrite option')
    const data = this.chunks()
    if (path.endsWith('/') || path.endsWith(sep)) throw Object.assign(new Error('Expected a file, got a directory'), { code: 'EISDIR', path })
    path = LazyTable.savePath(path)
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
            new Error(`Destination already exists: ${path}. Pass { overwrite: true } to replace`, { cause: error }),
            { code: 'EEXIST', path })
        throw error
      }
    } finally {
      await cleanup(dir)
    }
  }

  /**
   * Stream a snapshot taken at call time as `Uint8Array` chunks. Unedited
   * ranges keep their original bytes. Finish or destroy the stream before
   * closing the table. Calling `setEncoding` through a `Readable` alias makes
   * this same stream yield strings through every reference, including the original.
   */
  stream(): ByteReadable {
    checkStream(arguments)
    // destroy() can run while the generator is awaiting a short source read.
    const chunks = this.chunks({
      throwIfAborted() {
        if (stream.destroyed) throw Error()
      }
    })
    async function* output() {
      try {
        yield* chunks
      } catch (cause) {
        // Readable.from treats a falsy destroy reason as a clean close.
        throw cause || Error('Source read failed', { cause })
      }
    }
    const stream: Readable = Readable.from(output(), { objectMode: false })
    return stream as ByteReadable
  }
}

/**
 * Open a CSV/TSV file as an editable table. Options are captured before
 * opening. Only file metadata is read at open time. Pass `{ delimiter: '\t' }`
 * for TSV. Await `close()` when done, or use `withCsv`. Directory paths
 * reject with `EISDIR`.
 */
export async function openCsv(path: string, options: FileOptions = {}) {
  checkExtra(arguments, 2, 1)
  return openFile(path, options)
}

async function openFile(path: string, options: FileOptions = {}) {
  checkOptions(options)
  const { delimiter, strict, cacheBytes, indexBudgetBytes, recentRows, maxRowBytes, checkFileChanges } = options
  if (checkFileChanges !== undefined && typeof checkFileChanges !== 'boolean')
    throw TypeError('Expected boolean checkFileChanges option')
  let file = await open(path, 'r')
  try {
    let stat = await file.stat({ bigint: true })
    if (stat.isDirectory()) throw Object.assign(new Error("Expected a file, got a directory"), { code: "EISDIR", path })
    let snapshot: string | undefined
    async function read(offset: number, length: number) {
      const buffer = Buffer.allocUnsafe(length)
      const { bytesRead } = await file.read(buffer, 0, length, offset)
      if (checkFileChanges) {
        const now = await file.stat({ bigint: true })
        if (now.size !== stat.size || now.mtimeNs !== stat.mtimeNs) throw Error('Source file changed')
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

    const size = Number(stat.size)
    const windows = process.platform === 'win32'
    const table = new LazyTable({
      size,
      read: windows ? (offset, length) => enqueue(() => read(offset, length)) : read,
      async close() {
        try {
          await file.close()
        } finally {
          if (snapshot) await cleanup(snapshot)
        }
      }
    }, { delimiter, strict, cacheBytes, indexBudgetBytes, recentRows, maxRowBytes })

    async function* originalBytes() {
      for (let offset = 0; offset < size;) {
        const chunk = await read(offset, Math.min(1024 * 1024, size - offset))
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
      if (target.dev !== stat.dev || target.ino !== stat.ino) return

      // Windows can reject replacement of an open file. Keep the original
      // bytes available even if the subsequent rename fails.
      const dir = await mkdtemp(dirname(destination) + sep + '.lazy-csv-')
      try {
        const copy = dir + sep + 'input'
        await writeFile(copy, originalBytes(), { flag: 'wx', mode: 0o600 })
        const next = await open(copy, 'r')
        const nextStat = await next.stat({ bigint: true }).catch(async error => {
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
 * Resolves to the callback's result. Await all I/O inside `run`.
 * If both `run` and `close()` fail, rejects with an `AggregateError`
 * whose `errors` are in that order and whose `cause` is the callback error.
 * A single failure passes through unchanged.
 */
export async function withCsv<T>(
  path: string,
  // Infer the entire return type before awaiting it, even for mixed sync/async branches.
  run: (table: LazyTable) => T | PromiseLike<NoInfer<T>>,
  options?: FileOptions
): Promise<Awaited<T>> {
  if (typeof run !== 'function') throw TypeError('Expected withCsv(path, callback, options?)')
  checkExtra(arguments, 3, 2)
  return runFile<T>(path, run, options)
}

async function runFile<T>(path: string, run: (table: LazyTable) => T | PromiseLike<T>, options?: FileOptions): Promise<Awaited<T>> {
  const table = await openFile(path, options)
  let result
  try {
    result = await run(table)
  } catch (error) {
    try {
      await table.close()
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'withCsv callback and close failed', { cause: error })
    }
    throw error
  }
  await table.close()
  return result
}

/**
 * If malformed CSV is encountered before EOF confirms a missing row,
 * `CsvSyntaxError` can take precedence over `RangeError`.
 *
 * Read cells from a file using one index. Copies the positions array and
 * captures file options before opening. Preserves order and duplicates.
 * Positions are zero-based and include the header. An invalid or missing
 * position rejects the whole call with `RangeError`. Passing a non-array
 * rejects with `TypeError`. Pass `{ signal }` to cancel the whole request.
 * Closes the table even on failure.
 */
export async function readRows(path: string, positions: readonly number[], options?: ReadOptions) {
  checkArgs(arguments.length)
  const { read, signal } = rowRequest(positions, options)
  const rows = await runFile(path, read, options)
  signal?.throwIfAborted()
  return rows
}

/**
 * Read one row's cells from a file and close the table even on failure.
 * Positions are zero-based and include the header. Invalid or missing
 * positions reject with `RangeError`. Pass `{ signal }` to cancel the read.
 * If the scan detects malformed CSV before confirming the row is past EOF,
 * it rejects with `CsvSyntaxError` first.
 */
export async function readRow(path: string, n: number, options?: ReadOptions) {
  checkArgs(arguments.length)
  return (await readRows(path, [n], options))[0]
}
