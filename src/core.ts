import { Dialect } from './dialect.js'
import { Reader, type ReadSignal, type Source } from './source.js'
import { Locator, parse } from './csv.js'
import type { Edits, RowId } from './edits.js'
export type { RowId, Source }

/**
 * Table options shared by all three entry points. Use nonnegative safe
 * integers for byte sizes and counts. Unknown keys are ignored at runtime.
 */
export interface Options {
  /**
   * Field delimiter: a tab or one printable ASCII character other than `"`.
   * Defaults to `','`. It is never detected from the filename or content,
   * so TSV input needs `{ delimiter: '\t' }`. Without it, lines can read as one cell.
   */
  delimiter?: string
  /**
   * Check CSV syntax and UTF-8 while scanning, including skipped rows.
   * Default `false`. An unclosed quoted field at EOF fails in either mode
   * during row lookup. `validate()` always checks the original input strictly.
   */
  strict?: boolean
  /**
   * Byte budget for the resident index arrays. Default 8388608 (8 MiB).
   * Minimum 24 bytes plus 24 bytes per requested `recentRows` slot.
   */
  indexBudgetBytes?: number
  /**
   * Size of one cached input block. Must be positive. Default 65536.
   * Values over 16 MiB use 1 MiB blocks. The cache holds up to 16 blocks
   * totaling at most 1 MiB, or a single larger block. Below 4 KiB it holds one block. From 4 KiB to below
   * 1 MiB, `validate()` can use an extra block of up to 1 MiB. A successful
   * validation keeps it only if `strict` is false and the input fits in it.
   */
  cacheBytes?: number
  /**
   * Slots for original row byte ranges. Default 0. Each requested slot
   * reserves 24 bytes of `indexBudgetBytes`. Use 1 for repeated lookups of
   * the same row. A hit skips the boundary scan. Cells are decoded on demand.
   */
  recentRows?: number
  /**
   * Maximum original row size to decode, including any file BOM and line
   * ending. Defaults to `Number.MAX_SAFE_INTEGER`. Larger rows raise
   * `RowTooLargeError` on access. Scanning, `validate()`, edits by ID and
   * output do not require decoding the row.
   */
  maxRowBytes?: number
}

/** One-shot reads also accept a signal for the whole request. */
export type ReadOptions<T = Options> = T & { signal?: AbortSignal }

/** One row: its stable ID and decoded cells. */
export interface Row {
  /** On an editable table, pass the original ID object back for edits. */
  id: RowId
  /** Decoded values. Mutating this array does not edit the table. */
  cells: string[]
}

/**
 * Range for `rows()`. Positions are zero-based and include the header.
 * Use visible row positions. RowId.start and RowId.end are byte offsets.
 * Use nonnegative safe integers with `start <= end`.
 */
export interface RowRange {
  /** First position. Default 0. */
  start?: number
  /** End position, exclusive. Default is the end of the table. */
  end?: number
  /** Cooperative cancellation between reads and rows. */
  signal?: AbortSignal
}

type NextValue<T> = T extends number | readonly unknown[] | AbortSignal ? never :
  T extends object ? Extract<keyof Options | keyof RowRange | 'checkFileChanges' | 'overwrite' | 'added', keyof T> extends never
    ? T : never : T

/** Async generator returned by `rows({ signal })`. Call `next()` to pull each row. */
export interface RowIterator extends AsyncGenerator<Row, void> {
  /** Numbers are rejected. Pass row positions to `rows`. Pass cancellation options to `rows`. */
  next<T>(...args: [] | [value: NextValue<T>]):
    Promise<IteratorResult<Row, void>>
}

/**
 * An original row's size (`bytes`) exceeded `maxRowBytes` (`limit`).
 * Later rows remain accessible. Only the open editable table that issued
 * `id` can use it to replace or delete the row.
 */
export class RowTooLargeError extends RangeError {
  constructor(readonly id: RowId, readonly bytes: number, readonly limit: number) {
    super(`Row size ${bytes} > maxRowBytes ${limit}`)
    this.name = 'RowTooLargeError'
  }
}

function isSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object' &&
    typeof (value as AbortSignal | null)?.aborted === 'boolean' &&
    typeof (value as AbortSignal).throwIfAborted === 'function'
}

/**
 * Reject options that are not an object before destructuring, so a stray
 * string, array or AbortSignal cannot silently select the defaults.
 * Unknown keys are allowed.
 */
export function checkOptions(value: unknown, hint = "for TSV pass { delimiter: '\\t' }", label = 'options'): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || isSignal(value))
    throw TypeError(`Expected ${label} object; ${hint}`)
}

// Inspect keys without invoking option getters. Open helpers also reject signals
// in their final, otherwise valid options argument.
const keys = 'delimiter strict cacheBytes indexBudgetBytes recentRows maxRowBytes checkFileChanges overwrite start end added'.split(' ')
export function checkExtra(args: IArguments, start = 2, from = start, hint = 'pass one row or options object. Pass { signal } to getRow, rows or validate') {
  for (let i = from; i < args.length; i++) {
    const value = args[i]
    if (!value || typeof value !== 'object') continue
    if ('signal' in value || isSignal(value) ||
        i >= start && (Array.isArray(value) || keys.some(k => k in value))) throw TypeError(hint)
  }
}

function readSignal(options: { signal?: AbortSignal }, hint = 'pass { signal }') {
  checkOptions(options, hint)
  const { signal } = options
  if (signal !== undefined && !isSignal(signal)) throw TypeError('Expected signal to be an AbortSignal')
  return signal?.aborted ? AbortSignal.abort(signal.reason) : signal
}

export function validIndex(n: number, min = 0) {
  return Number.isSafeInteger(n) && n >= min
}

// String() accepts Symbols; a template literal does not. Never let
// formatting an invalid index replace the intended RangeError.
function describe(value: unknown): string {
  try {
    return typeof value === 'string' ? '"' + value + '"' : String(value)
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
    checkExtra(arguments)
    checkOptions(options)
    const {
      indexBudgetBytes = 8 * 1024 ** 2, cacheBytes = 65536, recentRows = 0,
      maxRowBytes = Number.MAX_SAFE_INTEGER, delimiter, strict
    } = options
    const size = source.size
    for (const [name, n] of Object.entries({ 'source.size': size, indexBudgetBytes, cacheBytes, recentRows, maxRowBytes }))
      if (!validIndex(n)) throw RangeError(name + " must be a nonnegative safe integer")
    if (!cacheBytes) throw RangeError('cacheBytes must be positive')
    this.dialect = new Dialect(delimiter, strict)
    this.maxRowBytes = maxRowBytes
    this.reader = new Reader(source, cacheBytes, size)
    this.locator = new Locator(this.reader, size, indexBudgetBytes, recentRows, this.dialect)
  }

  /**
   * Snapshot of source I/O (`reads`, `bytesRead`), original input indexed
   * (`indexedBytes`, `indexedRows`), bytes scanned for lookup and validation
   * including rescans (`parsedBytes`), recent-row hits (`hits`), checkpoint
   * spacing in bytes (`stride`) and resident index array size (`indexBytes`).
   * After close, reports the final values before release.
   */
  stats() {
    checkExtra(arguments, 0)
    const { reads, bytesRead } = this.reader
    return { reads, bytesRead, ...this.locator.stats() }
  }

  protected check() {
    if (this.closing) throw Error('Closed table')
  }

  /**
   * Read `{ id, cells }` at zero-based position `n` after any edits, counting
   * the header. Invalid or missing positions reject with `RangeError`.
   * Pass `{ signal }` for cooperative cancellation. Bare, misplaced or invalid signals
   * cause `TypeError`. Aborting cannot interrupt a pending read or synchronous work.
   */
  async getRow(n: number, options: { signal?: AbortSignal } = {}): Promise<Row> {
    checkExtra(arguments)
    const signal = readSignal(options)
    const row = await this.lookup(n, signal)
    signal?.throwIfAborted()
    if (!row) throw RangeError(`Row ${n} is out of range (positions are zero-based and include the header)`)
    return row
  }

  /**
   * Iterate visible rows with `rows({ start, end, signal })`. Captures the
   * bounds (end exclusive) and signal at call time. The first pull rejects
   * extra arguments, malformed options and invalid signals with `TypeError`,
   * and invalid bounds with `RangeError`. Pass the signal to `rows`.
   * Passing a row ID to `rows` or a number, array, signal or options object to
   * `next` rejects with `TypeError`.
   * EOF ends iteration even if `start` is beyond it. On editable tables,
   * replacements between pulls are allowed. Structural edits invalidate
   * the iterator.
   */
  rows(options: RowRange = {}): RowIterator {
    try {
      const hint = 'pass rows({ start, end }) or rows({ signal })'
      if (arguments.length > 1) throw TypeError(hint)
      const signal = readSignal(options, hint)
      if ('added' in options || 'index' in options && 'start' in options && 'end' in options)
        throw TypeError(hint)
      const iterator = this.iterate(options.start, options.end, signal)
      // A generator cannot see the first next(value). Queue the diagnostic
      // via throw() so outstanding pulls and iterator cleanup stay ordered.
      const { next } = iterator
      iterator.next = function (value?: unknown) {
        try {
          if (typeof value === 'number') throw TypeError(hint)
          checkExtra(arguments, 0, 0, hint)
        } catch (error) {
          return this.throw(error)
        }
        return next.call(this, value)
      }
      return iterator
    } catch (error) {
      // Even a throwing option getter must fail on the first pull.
      return (async function* () { throw error })()
    }
  }

  private async *iterate(start = 0, end?: number, signal?: AbortSignal) {
    this.check()
    if (!validIndex(start) || (end !== undefined && !validIndex(end, start)))
      throw RangeError(`Invalid row range (start=${describe(start)}, end=${describe(end)}): ` +
        'start and end must be nonnegative safe integers with start <= end ' +
        '(positions are zero-based and include the header)')
    signal?.throwIfAborted() // Empty ranges never enter the loop.
    const revision = this.revision
    const verify = () => {
      signal?.throwIfAborted()
      if (revision !== this.revision) throw Error('Row positions changed during iteration')
    }
    const guard = { throwIfAborted: verify }
    for (let i = start; i < (end ?? Number.MAX_SAFE_INTEGER + 1); i++) {
      let row
      try {
        row = await this.lookup(i, guard)
      } finally {
        verify() // A queued edit can also invalidate a failed lookup.
      }
      if (!row) return
      yield row
      verify() // Also check the pull that reaches the exclusive end.
    }
  }

  /**
   * Strictly validate the whole original input: UTF-8 and this library's
   * CSV dialect (LF or CRLF records, the configured delimiter, varying
   * column counts allowed), regardless of the `strict` option. Returns
   * the original row count. This does not certify RFC 4180 conformance,
   * delimiter choice or column counts. Scans without materializing rows,
   * ignoring edits and `maxRowBytes`. Strict tables extend their index to
   * EOF. Other tables scan separately on each call. Pass `{ signal }` for
   * cooperative cancellation. Bare, misplaced or invalid signals cause `TypeError`.
   */
  // Always strict, even on a loose table. Counts original rows.
  async validate(options: { signal?: AbortSignal } = {}): Promise<number> {
    checkExtra(arguments, 1)
    const signal = readSignal(options)
    return this.enqueue(() => this.locator.validate(signal))
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.check()
    const task = this.queue.then(operation)
    this.queue = task.then(() => {}, () => {})
    return task
  }

  private shifted(n: number, revision: number, shift: number) {
    return revision !== this.revision && this.edits?.shiftAt(n) !== shift
  }

  private lookup(n: number, signal?: ReadSignal): Promise<Row | undefined> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      if (!validIndex(n))
        throw RangeError(`Invalid row ${describe(n)}: positions must be nonnegative safe integers, ` +
          'zero-based and including the header')
      // Edits can shift n during either await.
      for (;;) {
        const shift = this.edits?.shiftAt(n) ?? 0
        if (typeof shift !== 'number') return { id: shift.id, cells: [...shift.cells] }
        const revision = this.revision
        let span, id, data
        try {
          // Saturate only the seek at MAX_SAFE_INTEGER. Subtract the EOF count before the shift.
          span = await this.locator.find(Math.min(n - shift, Number.MAX_SAFE_INTEGER), signal)
          signal?.throwIfAborted()
          if (this.shifted(n, revision, shift)) continue
          if (!span) {
            const row = this.edits?.appended(n - this.locator.stats().indexedRows - shift)
            if (!row) return undefined
            return { id: row.id, cells: [...row.cells] }
          }
          id = this.edits?.issue(span) ?? Object.freeze(span) as RowId
          const replacement = this.edits?.replacement(span)
          if (replacement) return { id, cells: [...replacement] }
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
   * Wait for queued lookups, validations, started saves and active reads,
   * then close the source. Finish or cancel any streams first. Repeated
   * calls return the same promise. New reads and edits fail once closing starts.
   */
  close(): Promise<void> {
    checkExtra(arguments, 0)
    return this.closing ??= Promise.allSettled([this.queue, ...this.outputs]).then(() => {
      this.edits = undefined
      return this.locator.close()
    })
  }
}

export function checkArgs(count: number) {
  if (count > 3) throw TypeError('pass { signal } as argument 3')
}

// Capture the request before Node opens the file. Keep the signal itself live.
export function rowRequest(positions: readonly number[], options: ReadOptions = {}) {
  if (!Array.isArray(positions)) throw TypeError('Expected positions to be an array')
  const signal = readSignal(options)
  signal?.throwIfAborted()
  const request = [...Array.prototype.values.call(positions)]
  async function read(table: ReadTable) {
    const rows: string[][] = []
    for (const n of request) rows.push((await table.getRow(n, { signal })).cells)
    signal?.throwIfAborted()
    return rows
  }
  return { read, signal }
}
