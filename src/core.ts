import { Dialect } from './dialect.js'
import { Reader, type Source } from './source.js'
import { Locator, parse } from './csv.js'
import type { Edits, RowId } from './edits.js'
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

function isSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null &&
    typeof (value as AbortSignal).aborted === 'boolean' &&
    typeof (value as AbortSignal).throwIfAborted === 'function'
}

/**
 * Reject options that are not an object before destructuring, so a stray
 * string, array or AbortSignal cannot silently select the defaults.
 * Unknown keys are allowed.
 */
export function checkOptions(value: unknown, hint: string, label = 'options'): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || isSignal(value))
    throw TypeError(`Expected ${label} object; ${hint}`)
}

function readSignal(options: { signal?: AbortSignal }, extra: unknown, hint = 'pass { signal }') {
  checkOptions(options, hint)
  if (isSignal(extra)) throw TypeError(hint)
  const { signal } = options
  if (signal !== undefined && !isSignal(signal)) throw TypeError('Expected signal to be an AbortSignal')
  return signal
}

// String() accepts Symbols; a template literal does not. Never let
// formatting an invalid index replace the intended RangeError.
function describe(value: unknown): string {
  try {
    return String(value)
  } catch {
    return typeof value
  }
}

// Strip only the file BOM. Later rows may start with a literal U+FEFF.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * A large CSV/TSV table read in byte ranges with a sparse index.
 * Row positions are zero-based and include the header. Keep the input
 * immutable while the table is open, and call `close()` when done.
 */
export class ReadTable {
  protected readonly dialect: Dialect
  protected reader: Reader
  protected locator: Locator
  protected edits?: Edits
  private readonly maxRowBytes: number
  protected revision = 0
  private closing?: Promise<void>
  private queue = Promise.resolve()

  constructor(source: Source, options: Options = {}) {
    checkOptions(options, "for TSV pass { delimiter: '\\t' }")
    const {
      indexBudgetBytes = 8 * 1024 ** 2, cacheBytes = 65536, recentRows = 0,
      maxRowBytes = Number.MAX_SAFE_INTEGER, delimiter, strict
    } = options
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

  protected check() {
    if (this.closing) throw Error('Closed table')
  }

  /**
   * Read the row at zero-based position `n` (the header is row 0), after edits.
   * Rejects with `RangeError` when `n` is past the last row. Cancellation is
   * cooperative: it cannot interrupt an in-flight read or synchronous parsing.
   */
  async getRow(n: number, options: { signal?: AbortSignal } = {}): Promise<Row> {
    const signal = readSignal(options, arguments[2])
    const row = await this.lookup(n, signal)
    signal?.throwIfAborted()
    if (!row) throw RangeError(`Row ${describe(n)} is out of range (positions are zero-based and include the header)`)
    return row
  }

  /**
   * Lazily iterate rows in a range. Replacements between pulls are allowed;
   * insert, append or delete invalidates the iterator. Reaching the end of
   * the table ends iteration, even when `start` is beyond it.
   */
  // Structural edits invalidate positions between pulls. Replacements are safe.
  async *rows(options: RowRange = {}): AsyncGenerator<Row, void> {
    const hint = 'pass rows({ start, end }) or rows({ signal })'
    if (typeof arguments[1] === 'number') throw TypeError(hint)
    const signal = readSignal(options, arguments[1], hint)
    const { start = 0, end } = options
    this.check()
    if (!Number.isSafeInteger(start) || start < 0 ||
        (end !== undefined && (!Number.isSafeInteger(end) || end < start)))
      throw RangeError(`Invalid row range (start=${describe(start)}, end=${describe(end)}): ` +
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
   * Strictly validate the whole original input: UTF-8 and this library's
   * CSV dialect (LF or CRLF records, the configured delimiter, varying
   * column counts allowed), regardless of the `strict` option. Returns
   * the original row count. This does not certify RFC 4180 conformance,
   * delimiter choice or column counts. Edits are not included and rows
   * are not materialized.
   */
  // Always strict, even on a loose table. Counts original rows.
  async validate(options: { signal?: AbortSignal } = {}): Promise<number> {
    const signal = readSignal(options, arguments[1])
    return this.enqueue(() => this.locator.validate(signal))
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(Error('Closed table'))
    const task = this.queue.then(operation)
    this.queue = task.then(() => {}, () => {})
    return task
  }

  private shifted(n: number, revision: number, shift: number) {
    return revision !== this.revision && this.edits?.shiftAt(n) !== shift
  }

  private lookup(n: number, signal?: AbortSignal): Promise<Row | undefined> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      if (!Number.isSafeInteger(n) || n < 0)
        throw RangeError(`Invalid row ${describe(n)}: positions must be nonnegative safe integers, ` +
          'zero-based and including the header')
      // Edits can shift n during either await.
      for (;;) {
        const shift = this.edits?.shiftAt(n) ?? 0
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
            const row = this.edits?.appended(n - this.locator.stats().indexedRows - shift)
            if (!row) return undefined
            return { id: row.id, cells: [...row.cells] }
          }
          id = this.edits?.issue(span) ?? Object.freeze(span) as RowId
          const changed = this.edits?.replacement(span)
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
        const replacement = this.edits?.replacement(span)
        if (replacement) return { id, cells: [...replacement] }
        const text = decoder.decode(data).replace(/\r?\n$/, '')
        return { id, cells: parse(span.start ? text : text.replace(/^\uFEFF/, ''), this.dialect.delimiter, span) }
      }
    })
  }

  protected outputs = new Set<Promise<void>>()

  /**
   * Wait for accepted row requests and started saves, then release the input.
   * Finish or cancel streams first. Later reads and edits reject.
   */
  close(): Promise<void> {
    return this.closing ??= Promise.allSettled([this.queue, ...this.outputs]).then(() => this.reader.close())
  }
}


export function copyPositions(positions: readonly number[]) {
  if (!Array.isArray(positions)) throw TypeError('Expected positions to be an array of row numbers')
  return [...positions]
}

export async function collectRows(table: ReadTable, positions: readonly number[]) {
  const rows: string[][] = []
  for (const n of positions) rows.push((await table.getRow(n)).cells)
  return rows
}
