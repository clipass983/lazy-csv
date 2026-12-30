import { ReadTable, checkExtra, validIndex, type RowId } from './core.js'
import { Edits } from './edits.js'
import type { ReadSignal } from './source.js'

const encoder = new TextEncoder()

/**
 * Cells for an edit: a nonempty tuple, or an ordinary array whose element
 * type may be narrower than `string`. A statically empty tuple is rejected;
 * a dynamic array that turns out empty is rejected at runtime.
 */
type Cells<T extends readonly string[]> =
  readonly [string, ...string[]] | (T['length'] extends 0 ? never : T)

export class TableCore extends ReadTable {
  protected override edits = new Edits()

  protected trackOutput(task: Promise<void>) {
    this.outputs.add(task)
    return task.finally(() => this.outputs.delete(task))
  }

  private copy(cells: readonly string[]) {
    this.check()
    const length = Array.isArray(cells) ? cells.length : 0
    if (!validIndex(length, 1)) throw TypeError('Expected at least one string cell')
    const values = new Array<string>(length)
    for (let i = 0; i < length; i++) {
      const cell = cells[i]
      if (typeof cell !== 'string') throw TypeError('Expected string cells')
      if (this.dialect.strict && /[\uD800-\uDFFF]/u.test(cell)) throw TypeError('Unpaired surrogate in cell')
      values[i] = cell
    }
    return values
  }

  // Check again before committing. close() can run in a cell getter or during getRow().
  private commitReplacement(id: RowId, cells: string[]) {
    this.check()
    this.edits.change(id, cells)
  }

  private commitInsertion(anchor: RowId | undefined, cells: string[]) {
    this.check()
    const added = this.edits.insert(anchor, cells)
    this.revision++
    return added
  }

  /** Replace the row at zero-based position `n` via `getRow`. Await positional edits in order. */
  async replaceRowAt<T extends readonly string[]>(n: number, cells: Cells<T>) {
    checkEdit(arguments)
    const values = this.copy(cells)
    this.commitReplacement((await this.getRow(n)).id, values)
  }

  /** Delete the row at zero-based position `n` via `getRow`. Await positional edits in order. */
  async deleteRowAt(n: number) {
    checkEdit(arguments, 1, 'pass one row index')
    this.deleteRow((await this.getRow(n)).id)
  }

  /**
   * Insert before the existing row at zero-based position `n` via `getRow`.
   * Await positional edits in order. Resolves to the new ID. Use `appendRow` at EOF.
   */
  async insertBeforeAt<T extends readonly string[]>(n: number, cells: Cells<T>) {
    checkEdit(arguments)
    const values = this.copy(cells)
    return this.commitInsertion((await this.getRow(n)).id, values)
  }

  private checkId(id: RowId, method: string) {
    this.check()
    if (!id || typeof id !== 'object')
      throw TypeError(`Expected row ID. Try ${method}At`)
  }

  /** Replace the row with this ID, wherever it has shifted. Synchronous. */
  replaceRow<T extends readonly string[]>(id: RowId, cells: Cells<T>) {
    checkEdit(arguments)
    this.checkId(id, 'replaceRow')
    this.commitReplacement(id, this.copy(cells))
  }

  /** Delete the row with this ID, wherever it has shifted. Synchronous. */
  deleteRow(id: RowId) {
    this.checkId(id, 'deleteRow')
    checkEdit(arguments, 1, 'pass one row ID')
    this.edits.change(id, null)
    this.revision++
  }

  /** Insert a row before the row with this ID. Returns the new row's ID. Synchronous. */
  insertBefore<T extends readonly string[]>(id: RowId, cells: Cells<T>): RowId {
    checkEdit(arguments)
    this.checkId(id, 'insertBefore')
    return this.commitInsertion(id, this.copy(cells))
  }

  /** Append synchronously without reading the input, even if empty. Returns the new row's ID. */
  appendRow<T extends readonly string[]>(cells: Cells<T>): RowId {
    checkEdit(arguments, 1)
    return this.commitInsertion(undefined, this.copy(cells))
  }

  protected chunks(signal?: ReadSignal): AsyncGenerator<Uint8Array, void> {
    this.check()
    const { groups, tail } = this.edits.snapshot()
    const { reader, locator, dialect } = this, size = reader.size
    if (!groups.length && !tail.length) return locator.range(0, size, signal)
    const at = (offset: number) => reader.at(offset, false, signal)
    async function ending(end: number) {
      if (!end || (await at(end-1))[0] !== 10) return ''
      return end > 1 && (await at(end-2))[0] === 13 ? '\r\n' : '\n'
    }
    async function* output() {
      let cursor = 0
      let empty = true
      // Protect a literal U+FEFF exposed by deleting leading rows with a file BOM.
      async function* original(from: number, to: number) {
        if (empty && from && to - from >= 3 && await reader.hasBom(from, false, signal))
          yield new Uint8Array([239,187,191])
        empty = false
        yield* locator.range(from, to, signal, tail.length > 0)
      }
      // Keep the BOM ahead of any insertion, even when the input is BOM-only.
      if (size >= 3 && (groups[0]?.span.start === 0 || (size === 3 && tail.length))) {
        if (await reader.hasBom(0, true, signal)) {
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
        let eol = ''
        if (before.length || replacement) {
          empty = false
          eol = await ending(span.end)
        }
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
          const bareCR = cursor < size && (await at(size-1))[0] === 13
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
}

function checkEdit(args: IArguments, start = 2, hint = 'pass all cells in one row array') {
  for (let i = start; i < args.length; i++)
    if (args[i] !== undefined && (!args[i] || typeof args[i] !== 'object')) throw TypeError(hint)
  checkExtra(args, start)
}

export function checkStream(args: IArguments) {
  checkExtra(args, 0)
  if (args.length) throw TypeError('stream() takes no arguments. Use rows({ start, end })')
}
