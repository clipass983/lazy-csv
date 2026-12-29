// A single 256-aligned offset saves CSV, CRLF and UTF-8 state at checkpoints.
export const Field = 0, Bare = 256
export const Quoted = 512
const Closing = 768, AfterCR = 1024
const BareUtf8 = 1280, QuotedUtf8 = BareUtf8 + 7 * 256
export const BareTwo = BareUtf8 + 256, QuotedTwo = QuotedUtf8 + 256
export const Record = 8192
const BadQuote = Record + 1, BadSuffix = Record + 2, BadCR = Record + 3, BadUtf8 = Record + 4

/** Kinds of CSV/UTF-8 validation failure reported by `CsvSyntaxError`. */
export type CsvErrorCode = 'BARE_QUOTE' | 'AFTER_QUOTE' | 'BARE_CR' | 'INVALID_UTF8' | 'UNCLOSED_QUOTE'

/**
 * CSV syntax or UTF-8 validation failure. `rowIndex` is the zero-based original
 * logical row. `byteOffset` counts from byte zero including any BOM. An
 * unclosed quoted field at EOF reports `UNCLOSED_QUOTE` at the input size
 * even during a default-mode lookup.
 */
export class CsvSyntaxError extends SyntaxError {
  constructor(readonly code: CsvErrorCode, readonly rowIndex: number, readonly byteOffset: number) {
    const reason = code === 'UNCLOSED_QUOTE' ? 'Unclosed quoted field' : code
    super(`${reason} at source byte ${byteOffset}, row ${rowIndex}`)
    this.name = 'CsvSyntaxError'
  }
}

// Restrict second bytes to exclude overlongs, surrogates and values above U+10FFFF.
function utf8(table: Uint16Array, base: number, resume: number) {
  const one = base, two = base + 256, three = base + 512
  const e0 = base + 768, ed = base + 1024, f0 = base + 1280, f4 = base + 1536
  table.fill(BadUtf8, base, base + 7 * 256)
  table.fill(resume, one + 0x80, one + 0xc0)
  table.fill(one, two + 0x80, two + 0xc0)
  table.fill(two, three + 0x80, three + 0xc0)
  table.fill(one, e0 + 0xa0, e0 + 0xc0)
  table.fill(one, ed + 0x80, ed + 0xa0)
  table.fill(two, f0 + 0x90, f0 + 0xc0)
  table.fill(two, f4 + 0x80, f4 + 0x90)
  for (const state of resume === Bare ? [Field, Bare] : [Quoted]) {
    table.fill(BadUtf8, state + 0x80, state + 256)
    table.fill(one, state + 0xc2, state + 0xe0)
    table.fill(two, state + 0xe0, state + 0xf0)
    table.fill(three, state + 0xf0, state + 0xf5)
    table[state + 0xe0] = e0
    table[state + 0xed] = ed
    table[state + 0xf0] = f0
    table[state + 0xf4] = f4
  }
}

function makeTable(delimiter: number, strict: boolean) {
  const table = new Uint16Array(strict ? QuotedUtf8 + 7 * 256 : 1024)
  for (const state of [Field, Bare, Quoted, Closing]) {
    table.fill(state === Quoted ? Quoted : Bare, state, state + 256)
    if (state === Quoted) continue
    if (strict) {
      if (state === Closing) table.fill(BadSuffix, state, state + 256)
      table[state + 13] = AfterCR
    }
    table[state + delimiter] = Field
    table[state + 10] = Record
  }
  table[Field + 34] = table[Closing + 34] = Quoted
  table[Quoted + 34] = Closing
  if (strict) {
    table[Bare + 34] = BadQuote
    table.fill(BadCR, AfterCR, AfterCR + 256)
    table[AfterCR + 10] = Record
    utf8(table, BareUtf8, Bare)
    utf8(table, QuotedUtf8, Quoted)
  }
  return table
}

export function invalid(state: number, row: number, offset: number): never {
  if (state === BadCR) throw new CsvSyntaxError('BARE_CR', row, offset - 1)
  if (state === BadQuote) throw new CsvSyntaxError('BARE_QUOTE', row, offset)
  if (state === BadSuffix) throw new CsvSyntaxError('AFTER_QUOTE', row, offset)
  throw new CsvSyntaxError('INVALID_UTF8', row, offset)
}

export function checkEnd(state: number, row: number, size: number) {
  if (state === Quoted) throw new CsvSyntaxError('UNCLOSED_QUOTE', row, size)
  if (state === AfterCR) invalid(BadCR, row, size)
  if (state >= BareUtf8) invalid(BadUtf8, row, size)
}

const standard = makeTable(44, false)

export class Dialect {
  readonly transitions: Uint16Array

  constructor(readonly delimiter = ',', readonly strict = false) {
    if (typeof delimiter !== 'string' || delimiter === '"' || !/^[\t -~]$/.test(delimiter))
      throw RangeError('Expected a tab or printable ASCII delimiter other than double quote')
    if (typeof strict !== 'boolean') throw TypeError('Expected boolean strict option')
    this.transitions = delimiter === ',' && !strict ? standard : makeTable(delimiter.charCodeAt(0), strict)
  }

  encode(cells: readonly string[]) {
    let row = ''
    for (let i = 0; i < cells.length; i++) {
      const s = cells[i]
      if (i) row += this.delimiter
      row += !s ? '""' : s.includes(this.delimiter) || /["\r\n]/.test(s) || s.startsWith('\uFEFF')
        ? '"' + s.replaceAll('"','""') + '"' : s
    }
    return row
  }
}
