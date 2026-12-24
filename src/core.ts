import { Dialect } from './dialect.js'
import { Reader, type Source } from './source.js'
import { Locator, parse } from './csv.js'
import { Edits, type RowId } from './edits.js'
export type { RowId, Source }

/** Options shared by the Node.js and browser entry points. */
export interface Options {
  /**
   * Field delimiter: a tab or one printable ASCII character other than `"`.
   * Defaults to `','`. It is never detected from the filename or content,
   * so TSV input needs `{ delimiter: '\t' }`; without it, lines can read as one cell.
   */
  delimiter?: string
  /** Reject malformed CSV syntax and UTF-8 while scanning. Default `false`. */
  strict?: boolean
  /** Byte budget for the resident sparse index. Default 8388608 (8 MiB). */
  indexBudgetBytes?: number
  /**
   * Size of one cached input block. Must be positive. Default 65536.
   * The cache holds up to 16 blocks totaling at most 1 MiB, or a single
   * larger block; below 4 KiB it holds one block. For values from 4 KiB
   * to below 1 MiB, `validate()` caches one additional 1 MiB block.
   */
  cacheBytes?: number
  /**
   * Number of slots remembering the byte positions (start and end) of
   * recently read rows, not their decoded cells. Default 0. Each slot
   * reserves 24 bytes of `indexBudgetBytes`.
   */
  recentRows?: number
  /** Reject original rows larger than this many bytes in `getRow` and `rows`. */
  maxRowBytes?: number
}

/** One row: its stable ID and decoded cells. */
export interface Row {
  /** Pass back to the same table for ID-based edits. Do not clone. */
  id: RowId
  cells: string[]
}

/** Range for `rows()`. Positions are zero-based and include the header. */
export interface RowRange {
  /** First position. Default 0. */
  start?: number
  /** End position, exclusive. Default is the end of the table. */
  end?: number
  /** Cooperative cancellation between reads and rows. */
  signal?: AbortSignal
}

/**
 * An original row exceeded `maxRowBytes`. Its `id` can still be used to
 * replace or delete the row, and later rows remain accessible.
 */
export class RowTooLargeError extends RangeError {
  constructor(readonly id: RowId, readonly bytes: number, readonly limit: number) {
    super(`Source row has ${bytes} bytes, exceeding maxRowBytes (${limit})`)
    this.name = 'RowTooLargeError'
  }
}

const encoder = new TextEncoder()
// Strip only the file BOM. Later rows may start with a literal U+FEFF.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * A large CSV/TSV table read in byte ranges with a sparse index.
 * Row positions are zero-based and include the header. Keep the input
 * immutable while the table is open, and call `close()` when done.
 */
export class TableCore {
  private readonly dialect: Dialect
  private reader: Reader
  private locator: Locator
  private edits = new Edits()
  private readonly maxRowBytes: number
  private revision = 0
  private closing?: Promise<void>
  private queue = Promise.resolve()

  constructor(source: Source, {
    indexBudgetBytes = 8 * 1024 ** 2, cacheBytes = 65536, recentRows = 0,
    maxRowBytes = Number.MAX_SAFE_INTEGER, delimiter, strict
  }: Options = {}) {
    const size = source.size
    for (const [name, n] of Object.entries({ 'source.size': size, indexBudgetBytes, cacheBytes, recentRows, maxRowBytes }))
      if (!Number.isSafeInteger(n) || n < 0) throw RangeError(name + " must be a nonnegative safe integer")
    if (!cacheBytes) throw RangeError('cacheBytes must be positive')
    this.dialect = new Dialect(delimiter, strict)
    this.maxRowBytes = maxRowBytes
    this.reader = new Reader(source, cacheBytes, size)
    this.locator = new Locator(this.reader, size, indexBudgetBytes, recentRows, this.dialect)
  }

  /** Read and index counters: reads, bytes read/scanned, indexed rows and index bytes. */
  stats() {
    const { reads, bytesRead } = this.reader
    return { reads, bytesRead, ...this.locator.stats() }
  }

  private check() {
    if (this.closing) throw Error('Closed table')
  }

  /**
   * Read the row at zero-based position `n` (the header is row 0), after edits.
   * Rejects with `RangeError` when `n` is past the last row. Cancellation is
   * cooperative: it cannot interrupt an in-flight read or synchronous parsing.
   */
  async getRow(n: number, { signal }: { signal?: AbortSignal } = {}): Promise<Row> {
    const row = await this.lookup(n, signal)
    signal?.throwIfAborted()
    if (!row) throw RangeError(`Row ${n} is out of range (positions are zero-based and include the header)`)
    return row
  }

  /**
   * Lazily iterate rows in a range. Replacements between pulls are allowed;
   * insert, append or delete invalidates the iterator. Reaching the end of
   * the table ends iteration, even when `start` is beyond it.
   */
  // Structural edits invalidate positions between pulls. Replacements are safe.
  async *rows({ start = 0, end, signal }: RowRange = {}): AsyncGenerator<Row, void> {
    this.check()
    if (!Number.isSafeInteger(start) || start < 0 ||
        (end !== undefined && (!Number.isSafeInteger(end) || end < start)))
      throw RangeError(`Invalid row range (start=${start}, end=${end}): ` +
        'start and end must be nonnegative safe integers with start <= end ' +
        '(positions are zero-based and include the header)')
    const revision = this.revision
    const verify = () => {
      signal?.throwIfAborted()
      if (revision !== this.revision) throw Error('Row positions changed during iteration')
    }
    const limit = end ?? Number.MAX_SAFE_INTEGER + 1
    for (let i = start; i < limit; i++) {
      verify()
      const row = await this.lookup(i, signal)
      verify()
      if (!row) return
      yield row
    }
  }

  /**
   * Strictly validate the whole original input (RFC 4180 and UTF-8),
   * regardless of the `strict` option, and return its original row count.
   * Edits are not included. Rows are not materialized.
   */
  // Always strict, even on a loose table. Counts original rows.
  validate({ signal }: { signal?: AbortSignal } = {}): Promise<number> {
    return this.enqueue(() => this.locator.validate(signal))
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(Error('Closed table'))
    const task = this.queue.then(operation)
    this.queue = task.then(() => {}, () => {})
    return task
  }

  private shifted(n: number, revision: number, shift: number) {
    return revision !== this.revision && this.edits.shiftAt(n) !== shift
  }

  private lookup(n: number, signal?: AbortSignal): Promise<Row | undefined> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      if (!Number.isSafeInteger(n) || n < 0)
        throw RangeError(`Invalid row ${n}: positions must be nonnegative safe integers, ` +
          'zero-based and including the header')
      // Edits can shift n during either await.
      for (;;) {
        const shift = this.edits.shiftAt(n)
        if (typeof shift !== 'number') return { id: shift.id, cells: [...shift.cells] }
        // Saturate only the seek at MAX_SAFE_INTEGER. Subtract the EOF count before the shift.
        const target = Math.min(n - shift, Number.MAX_SAFE_INTEGER)
        const revision = this.revision
        let span, id, data
        try {
          span = await this.locator.find(target, signal)
          signal?.throwIfAborted()
          if (this.shifted(n, revision, shift)) continue
          if (!span) {
            const row = this.edits.appended(n - this.locator.stats().indexedRows - shift)
            if (!row) return undefined
            return { id: row.id, cells: [...row.cells] }
          }
          id = this.edits.issue(span)
          const changed = this.edits.replacement(span)
          if (changed) return { id, cells: [...changed] }
          const bytes = span.end - span.start
          if (bytes > this.maxRowBytes) throw new RowTooLargeError(id, bytes, this.maxRowBytes)
          data = await this.reader.row(span.start, span.end, signal)
        } catch (error) {
          if (!this.shifted(n, revision, shift)) throw error
          signal?.throwIfAborted()
          continue
        }
        signal?.throwIfAborted()
        if (this.shifted(n, revision, shift)) continue
        // Replacements do not increment the position revision.
        const replacement = this.edits.replacement(span)
        if (replacement) return { id, cells: [...replacement] }
        const text = decoder.decode(data).replace(/\r?\n$/, '')
        return { id, cells: parse(span.start ? text : text.replace(/^\uFEFF/, ''), this.dialect.delimiter) }
      }
    })
  }

  private copy(cells: readonly string[]) {
    this.check()
    const length = Array.isArray(cells) ? cells.length : 0
    if (!length) throw TypeError("Expected cells")
    const values = new Array<string>(length)
    for (let i = 0; i < length; i++) {
      const cell = cells[i]
      if (typeof cell !== 'string') throw TypeError('Expected string cells')
      if (this.dialect.strict && /[\uD800-\uDFFF]/u.test(cell)) throw TypeError('Unpaired surrogate in cell')
      values[i] = cell
    }
    // Cell getters can call close() during the copy.
    this.check()
    return values
  }

  /** Replace the row currently at position `n`. Await each positional edit in order. */
  async replaceRowAt(n: number, cells: readonly string[]) {
    this.replaceRow((await this.getRow(n)).id, cells)
  }

  /** Delete the row currently at position `n`. Await each positional edit in order. */
  async deleteRowAt(n: number) {
    this.deleteRow((await this.getRow(n)).id)
  }

  /** Insert a row before the row currently at position `n`. Returns the new row's ID. */
  async insertBeforeAt(n: number, cells: readonly string[]) {
    return this.insertBefore((await this.getRow(n)).id, cells)
  }

  /** Replace the row with this ID, wherever it has shifted. Synchronous. */
  replaceRow(id: RowId, cells: readonly string[]) {
    this.edits.change(id, this.copy(cells))
  }

  /** Delete the row with this ID, wherever it has shifted. Synchronous. */
  deleteRow(id: RowId) {
    this.check()
    this.edits.change(id, null)
    this.revision++
  }

  /** Insert a row before the row with this ID. Returns the new row's ID. Synchronous. */
  insertBefore(id: RowId, cells: readonly string[]): RowId {
    this.check()
    if (!id) throw TypeError('Expected row ID')
    const added = this.edits.insert(id, this.copy(cells))
    this.revision++
    return added
  }

  /** Append a row at the end, including on an empty file. Returns the new row's ID. */
  appendRow(cells: readonly string[]): RowId {
    const added = this.edits.insert(undefined, this.copy(cells))
    this.revision++
    return added
  }

  protected chunks(): AsyncGenerator<Uint8Array, void> {
    this.check()
    const { groups, tail } = this.edits.snapshot()
    const { reader, locator, dialect } = this, size = reader.size
    if (!groups.length && !tail.length) return locator.range(0, size)
    async function ending(end: number) {
      if (!end) return ''
      const bytes = await reader.at(Math.max(0, end-2))
      const last = end === 1 ? bytes[0] : bytes[1] ?? (await reader.at(end-1))[0]
      return last !== 10 ? '' : bytes[0] === 13 ? '\r\n' : '\n'
    }
    async function* output() {
      let cursor = 0
      let empty = true
      // Protect a literal U+FEFF exposed by deleting leading rows with a file BOM.
      async function* original(from: number, to: number) {
        if (empty && from && to - from >= 3 && await reader.hasBom(from))
          yield new Uint8Array([239,187,191])
        empty = false
        yield* locator.range(from, to, tail.length > 0)
      }
      // Keep the BOM ahead of any insertion, even when the input is BOM-only.
      if (size >= 3 && (groups[0]?.span.start === 0 || (size === 3 && tail.length))) {
        if (await reader.hasBom(0, true)) {
          empty = false
          cursor = 3
          yield new Uint8Array([239,187,191])
        }
      }
      let pending = ''
      let needsSeparator = false
      for (const { span, before, replacement } of groups) {
        if (cursor < span.start) {
          if (pending) yield encoder.encode(pending)
          pending = ''
          yield* original(cursor, span.start)
          cursor = span.start
        }
        if (before.length || replacement) empty = false
        const eol = before.length || replacement ? await ending(span.end) : ''
        for (const cells of before) {
          pending += dialect.encode(cells) + (eol || '\n')
          if (pending.length >= 65536) {
            yield encoder.encode(pending)
            pending = ''
          }
        }
        if (replacement !== undefined) {
          if (replacement) pending += dialect.encode(replacement) + eol
          needsSeparator = !!replacement && !eol
          cursor = span.end
        }
        if (pending.length >= 65536) {
          yield encoder.encode(pending)
          pending = ''
        }
      }
      if (pending) yield encoder.encode(pending)
      if (cursor < size) {
        yield* original(cursor, size)
        needsSeparator = true
      }
      if (tail.length) {
        const eol = await ending(size)
        if (needsSeparator && !eol) {
          // Use CRLF so a trailing data CR cannot merge with the new LF.
          const bareCR = cursor < size && (await reader.at(size-1))[0] === 13
          yield encoder.encode(bareCR ? '\r\n' : '\n')
        }
        pending = ''
        for (let i = 0; i < tail.length; i++) {
          const suffix = eol || (i+1 < tail.length ? '\n' : '')
          pending += dialect.encode(tail[i]) + suffix
          if (pending.length >= 65536 || i === tail.length - 1) {
            yield encoder.encode(pending)
            pending = ''
          }
        }
      }
    }
    return output()
  }

  private outputs = new Set<Promise<void>>()

  protected async trackOutput(task: Promise<void>) {
    this.outputs.add(task)
    try {
      await task
    } finally {
      this.outputs.delete(task)
    }
  }

  /**
   * Wait for accepted row requests and started saves, then release the input.
   * Finish or cancel streams first. Later reads and edits reject.
   */
  close(): Promise<void> {
    return this.closing ??= Promise.allSettled([this.queue, ...this.outputs]).then(() => this.reader.close())
  }
}


export async function collectRows(table: TableCore, positions: readonly number[]) {
  const rows: string[][] = []
  for (const n of positions) rows.push((await table.getRow(n)).cells)
  return rows
}
