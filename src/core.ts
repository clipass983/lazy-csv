import { Dialect } from './dialect.js'
import { Reader, type Source } from './source.js'
import { Locator, parse } from './csv.js'
import { Edits, type RowId } from './edits.js'
export type { RowId, Source }

export interface Options {
  /** Tab or one printable ASCII character other than a double quote. */
  delimiter?: string
  /** Validate UTF-8, quote placement and record terminators as input is consumed. */
  strict?: boolean
  /** Resident index ceiling (default 8 MiB). Like stats().indexBytes, excludes temporary buffers. Allow 24 bytes per recent row plus 24. */
  indexBudgetBytes?: number
  /** Positive byte limit per regular cache block (default 64 KiB). */
  cacheBytes?: number
  /** Recent row locations to keep within the index budget (default 0). */
  recentRows?: number
  /** Limit materialization of a source record, including BOM and terminator. */
  maxRowBytes?: number
}

export interface Row {
  id: RowId
  cells: string[]
}

export interface RowRange {
  start?: number
  end?: number
  signal?: AbortSignal
}

export class RowTooLargeError extends RangeError {
  constructor(readonly id: RowId, readonly bytes: number, readonly limit: number) {
    super(`Source row has ${bytes} bytes, exceeding maxRowBytes (${limit})`)
    this.name = 'RowTooLargeError'
  }
}

const encoder = new TextEncoder()
// BOM handling belongs to the file, not the individual row.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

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

  stats() {
    const { reads, bytesRead } = this.reader
    return { reads, bytesRead, ...this.locator.stats() }
  }

  private check() {
    if (this.closing) throw Error('Closed table')
  }

  async getRow(n: number, { signal }: { signal?: AbortSignal } = {}): Promise<Row> {
    const row = await this.lookup(n, signal)
    signal?.throwIfAborted()
    if (!row) throw RangeError('Row out of range')
    return row
  }

  /** Iterate visible rows in [start, end). Replacements are allowed;
   * structural edits invalidate an active iterator to prevent skipped rows. */
  async *rows({ start = 0, end, signal }: RowRange = {}): AsyncGenerator<Row, void> {
    this.check()
    if (!Number.isSafeInteger(start) || start < 0 ||
        (end !== undefined && (!Number.isSafeInteger(end) || end < start)))
      throw RangeError('Invalid row range')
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

  /** Always perform strict RFC 4180 and UTF-8 validation regardless of the open-time strict option.
   * Return the original row count before edits. */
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
      if (!Number.isSafeInteger(n) || n < 0) throw RangeError('Invalid row')
      // Both locating a span and reading its bytes can yield to edits.
      for (;;) {
        const shift = this.edits.shiftAt(n)
        if (typeof shift !== 'number') return { id: shift.id, cells: [...shift.cells] }
        // No original index can reach MAX_SAFE_INTEGER. Saturate only
        // the seek, then subtract the EOF count before applying the shift.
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

  replaceRow(id: RowId, cells: readonly string[]) {
    this.edits.change(id, this.copy(cells))
  }

  deleteRow(id: RowId) {
    this.check()
    this.edits.change(id, null)
    this.revision++
  }

  insertBefore(id: RowId, cells: readonly string[]): RowId {
    this.check()
    if (!id) throw TypeError('Expected row ID')
    const added = this.edits.insert(id, this.copy(cells))
    this.revision++
    return added
  }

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
      // Deleting leading rows may expose a literal U+FEFF at byte zero.
      // Add a file BOM so a subsequent reader retains the cell byte sequence.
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
          // A trailing bare CR belongs to the original cell. Use CRLF
          // to keep that byte separate from the new record separator.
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

  close(): Promise<void> {
    return this.closing ??= this.queue.then(() => this.reader.close())
  }
}

