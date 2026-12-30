import { CsvSyntaxError, BareTwo, QuotedTwo, Dialect, Bare, Quoted, Field, Record, checkEnd, invalid } from './dialect.js'
import { Reader, type ReadSignal } from './source.js'

function wordView(data: Uint8Array) {
  // Both the view length and the scan cursor use unsigned 32-bit shifts.
  return data.length >= 4096 && data.length < 2 ** 32 && !(data.byteOffset & 3)
    ? new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2) : undefined
}

// Keep only the cursor between scans so chunks can be collected.
function scan(data: Uint8Array, words: Uint32Array | undefined, transitions: Uint16Array,
  cursor: { i: number }, limit: number, state: number) {
  let i = cursor.i
  while (i < limit) {
    // Bytes 35..127 exclude quotes, CR, LF and UTF-8 leads. Only the last can set Field.
    if (words && state <= Bare && !(i & 3)) {
      const from = i
      while (i + 4 <= limit) {
        const word = words[i >>> 2]
        // The first borrow already rules out the word, even if it affects later bytes.
        if ((word | (word - 0x23232323)) & 0x80808080) break
        i += 4
      }
      if (i !== from) {
        state = transitions[Bare + data[i-1]]
        if (i === limit) break
      }
    }
    state = transitions[state + data[i++]]
    // Self-loops avoid dependent lookups without bypassing UTF-8 checks.
    if (state === Bare || state === Quoted) {
      const loop = state
      while (i < limit) {
        state = transitions[loop + data[i++]]
        if (state !== loop) break
      }
    }
    if (state >= BareTwo) {
      if (state < Record) {
        // Only unrestricted continuation pairs are safe after a checked lead.
        if ((state === BareTwo || state === QuotedTwo) && i + 2 <= limit &&
            (data[i] & 0xc0) === 0x80 && (data[i+1] & 0xc0) === 0x80) {
          state = state === BareTwo ? Bare : Quoted
          i += 2
          // E1..EC triples preserve state. Leave restricted or split sequences to the table.
          while (i + 3 <= limit && ((data[i] - 0xe1) >>> 0) < 12 &&
                 (data[i+1] & 0xc0) === 0x80 && (data[i+2] & 0xc0) === 0x80) i += 3
        }
        continue
      }
      break
    }
  }
  cursor.i = i
  return state
}

export interface Span { index: number; start: number; end: number }

export class Locator {
  private fixed: Float64Array
  private states: Uint8Array
  private recent: Float64Array
  private indexBytes: number
  private stride: number
  private pos = 0
  private count = 0
  // The sequential hint uses original positions, independent of edits and the frontier.
  private last?: Span
  parsed = 0
  hits = 0

  constructor(private reader: Reader, private size: number, budget: number, hot: number,
    private dialect: Dialect) {
    if (hot >= Math.floor(budget / 24))
      throw RangeError(`indexBudgetBytes must be at least ${24n * BigInt(hot + 1)} bytes`)
    // Two doubles and one state byte per fixed checkpoint.
    const capacity = Math.floor((budget - hot * 24) / 17)
    this.stride = Math.max(64, Math.ceil(size / capacity))
    const checkpoints = Math.ceil(size / this.stride)
    this.fixed = new Float64Array(2 * checkpoints)
    // State offsets are multiples of 256, so their high byte suffices.
    this.states = new Uint8Array(checkpoints)
    this.recent = new Float64Array(3 * Math.min(size, hot))
    this.indexBytes = checkpoints * 17 + this.recent.byteLength
  }

  close() {
    this.fixed = this.recent = new Float64Array()
    this.states = new Uint8Array()
    return this.reader.close()
  }

  stats() {
    return { indexedBytes: this.pos, indexedRows: this.count, parsedBytes: this.parsed,
      hits: this.hits, stride: this.stride, indexBytes: this.indexBytes }
  }

  // Only the final range can cross the frontier. Validate privately during concurrent seeks.
  range(from: number, to: number, signal?: ReadSignal, appending = false): AsyncGenerator<Uint8Array, void> {
    // An open quote at EOF would swallow the separator and appended rows.
    if ((!this.dialect.strict && !appending) || to <= this.pos) return this.reader.range(from, to, signal)
    return this.checkedRange(from, to, this.pos, this.count, signal)
  }

  private async *checkedRange(from: number, to: number, frontier: number, row: number, signal?: ReadSignal) {
    const { transitions } = this.dialect
    if (!frontier && await this.reader.hasBom(0, false, signal)) frontier = 3
    const cursor = { i: 0 }
    let state = Field
    for await (const chunk of this.reader.range(from, to, signal)) {
      const words = wordView(chunk)
      cursor.i = Math.max(0, frontier - from)
      while (cursor.i < chunk.length) {
        state = scan(chunk, words, transitions, cursor, chunk.length, state)
        if (state >= Record) {
          if (state !== Record) invalid(state, row, from + cursor.i - 1)
          row++
          state = Field
        }
      }
      from += chunk.length
      if (from === this.size) checkEnd(state, row, from)
      yield chunk
    }
  }

  // Only strict checkpoints prove the prefix valid. Loose tables need a separate scan.
  async validate(signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted()
    const scan = this.dialect.strict ? this :
      new Locator(this.reader, this.size, 24, 0, new Dialect(this.dialect.delimiter, true))
    try {
      // Even one-byte records cannot have an index equal to the file size.
      await scan.find(this.size, signal, true)
      signal?.throwIfAborted()
      this.reader.endValidation(this.dialect.strict)
      return scan.count
    } finally {
      if (scan !== this) this.parsed += scan.parsed
    }
  }

  async find(index: number, signal?: AbortSignal, bulk = false): Promise<Span | undefined> {
    const { fixed, recent, stride, size } = this
    const { transitions } = this.dialect
    let slot = (index % (recent.length / 3)) * 3
    // Probe the next slot on collision, protecting the most recent lookup.
    const other = (slot + 3) % recent.length
    if (recent[slot] !== index + 1 && (recent[other] === index + 1 || recent[slot] - 1 === this.last?.index))
      slot = other
    if (recent[slot] === index + 1) {
      this.hits++
      return this.last = { index, start: recent[slot+1], end: recent[slot+2] }
    }
    const extend = index >= this.count
    let pos = this.pos, count = this.count, start = pos, state = Field
    if (!extend) {
      let lo = 0, hi = Math.ceil(pos / stride)
      while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (fixed[mid*2] <= index) lo = mid
        else hi = mid
      }
      pos = lo * stride
      count = fixed[lo*2]
      start = fixed[lo*2+1]
      state = this.states[lo] * 256
      // A checkpoint inside a long row can beat the sequential hint.
      if (this.last?.index === index - 1 && this.last.end > pos) {
        pos = start = this.last.end
        count = index
        state = Field
      }
    }
    const compact = !extend && stride <= 2048
    // Minimum stride 64 keeps checkpoints outside even a split BOM.
    if (pos === 0 && await this.reader.hasBom(0, compact, signal, bulk)) {
      pos = 3
      this.parsed += 3
      if (size === 3) {
        this.pos = size
        return undefined
      }
    }
    let next = extend ? Math.ceil(pos / stride) * stride : size
    const cursor = { i: 0 }
    let result: Span | undefined
    while (pos < size && !result) {
      const data = await this.reader.at(pos, compact, signal, bulk)
      signal?.throwIfAborted()
      const base = pos
      const words = wordView(data)
      let i = cursor.i = 0
      while (i < data.length && !result) {
        if (pos === next) {
          const checkpoint = pos / stride
          const k = checkpoint * 2
          fixed[k] = count
          fixed[k+1] = start
          this.states[checkpoint] = state / 256
          next += stride
        }
        const limit = Math.min(data.length, next - base)
        while (i < limit) {
          state = scan(data, words, transitions, cursor, limit, state)
          i = cursor.i
          if (state >= Record) {
            if (state !== Record) {
              this.parsed += i
              invalid(state, count, base+i-1)
            }
            state = Field
            const end = base + i
            if (count++ === index) result = { index, start, end }
            start = end
            if (result) break
          }
        }
        pos = base + i
      }
      this.parsed += i
      // Publish complete rows only. Interrupted checkpoints stay invisible until replay overwrites them.
      if (extend && start > this.pos && start < size) {
        this.pos = start
        this.count = count
      }
    }
    if (pos === size && start < size) {
      checkEnd(state, count, size)
      if (count++ === index) result = { index, start, end: size }
    }
    if (extend) {
      this.pos = pos
      this.count = count
    }
    if (result && recent.length) {
      recent[slot] = index + 1
      recent[slot+1] = result.start
      recent[slot+2] = result.end
    }
    if (result) this.last = result
    return result
  }
}

export function parse(text: string, delimiter: string, span: Span) {
  const cells: string[] = []
  let i = 0
  for (;;) {
    let value = ''
    if (text[i] === '"') {
      ++i
      // Flatten batches so each escaped quote doesn't retain a rope node.
      const parts: string[] = []
      for (;;) {
        const quote = text.indexOf('"', i)
        if (quote < 0) throw new CsvSyntaxError('UNCLOSED_QUOTE', span.index, span.end)
        const part = text.slice(i, quote)
        i = quote + 1
        if (text[i] !== '"') {
          value += parts.join('') + part
          break
        }
        parts.push(part, '"')
        if (parts.length === 8192) {
          value += parts.join('')
          parts.length = 0
        }
        ++i
      }
    }
    // Preserve bare quotes and any suffix after a closing quote verbatim.
    const end = text.indexOf(delimiter, i)
    cells.push(value + text.slice(i, end < 0 ? text.length : end))
    if (end < 0) break
    i = end + 1
  }
  return cells
}
