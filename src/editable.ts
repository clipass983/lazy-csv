import { ReadTable, type RowId } from './core.js'
import { Edits } from './edits.js'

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

  protected async trackOutput(task: Promise<void>) {
    this.outputs.add(task)
    try {
      await task
    } finally {
      this.outputs.delete(task)
    }
  }

  private copy(cells: readonly string[]) {
    this.check()
    const length = Array.isArray(cells) ? cells.length : 0
    if (!length) throw TypeError('Expected at least one string cell')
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
  async replaceRowAt<T extends readonly string[]>(n: number, cells: Cells<T>) {
    this.replaceRow((await this.getRow(n)).id, cells as readonly string[])
  }

  /** Delete the row currently at position `n`. Await each positional edit in order. */
  async deleteRowAt(n: number) {
    this.deleteRow((await this.getRow(n)).id)
  }

  /** Insert a row before the row currently at position `n`. Returns the new row's ID. */
  async insertBeforeAt<T extends readonly string[]>(n: number, cells: Cells<T>) {
    return this.insertBefore((await this.getRow(n)).id, cells as readonly string[])
  }

  /** Replace the row with this ID, wherever it has shifted. Synchronous. */
  replaceRow<T extends readonly string[]>(id: RowId, cells: Cells<T>) {
    this.edits.change(id, this.copy(cells as readonly string[]))
  }

  /** Delete the row with this ID, wherever it has shifted. Synchronous. */
  deleteRow(id: RowId) {
    this.check()
    this.edits.change(id, null)
    this.revision++
  }

  /** Insert a row before the row with this ID. Returns the new row's ID. Synchronous. */
  insertBefore<T extends readonly string[]>(id: RowId, cells: Cells<T>): RowId {
    this.check()
    if (!id) throw TypeError('Expected row ID')
    const added = this.edits.insert(id, this.copy(cells as readonly string[]))
    this.revision++
    return added
  }

  /** Append a row at the end, including on an empty file. Returns the new row's ID. */
  appendRow<T extends readonly string[]>(cells: Cells<T>): RowId {
    const added = this.edits.insert(undefined, this.copy(cells as readonly string[]))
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
}
