import { BareTwo, QuotedTwo, Dialect, Bare, Quoted, Field, Record, checkEnd, invalid } from './dialect.js'
import { Reader } from './source.js'

function wordView(data: Uint8Array) {
  return data.length >= 4096 && !(data.byteOffset & 3)
    ? new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2) : undefined
}

// Stop at the first record, error or scan boundary. Only the numeric cursor
// survives the call, so streamed buffers are never held by the scanner.
function scan(data: Uint8Array, words: Uint32Array | undefined, transitions: Uint16Array,
  cursor: { i: number }, limit: number, state: number) {
  let i = cursor.i
  while (i < limit) {
    // ASCII 35..127 excludes quotes, CR, LF and UTF-8 sequences.
    // Only the last byte can affect whether the next field starts here.
    if (words && state <= Bare && !(i & 3)) {
      const from = i
      while (i + 4 <= limit) {
        const word = words[i >>> 2]
        // A high bit flags non-ASCII or a byte below 35 after subtraction.
        // The first borrowing byte already disqualifies the entire word.
        if ((word | (word - 0x23232323)) & 0x80808080) break
        i += 4
      }
      if (i !== from) {
        state = transitions[Bare + data[i-1]]
        if (i === limit) break
      }
    }
    state = transitions[state + data[i++]]
    // Consecutive Bare or Quoted self-loops need no dependency on the previous
    // lookup. Keep the dialect table authoritative, even for UTF-8.
    if (state === Bare || state === Quoted) {
      const loop = state
      while (i < limit) {
        state = transitions[loop + data[i++]]
        if (state !== loop) break
      }
    }
    if (state >= BareTwo) {
      if (state < Record) {
        // The table already checked the lead byte. Only unrestricted
        // two-continuation states can consume this pair directly.
        if ((state === BareTwo || state === QuotedTwo) && i + 2 <= limit &&
            (data[i] & 0xc0) === 0x80 && (data[i+1] & 0xc0) === 0x80) {
          state = state === BareTwo ? Bare : Quoted
          i += 2
          // E1..EC triples preserve that state. Leave restricted leads,
          // invalid sequences and split characters to the table.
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
  private stride: number
  private pos = 0
  private count = 0
  // Separate from the indexed frontier. These two scalars are always in
  // original coordinates, even when visible positions shift after edits.
  private nextRowIndex = -1
  private nextRowStart = 0
  parsed = 0
  hits = 0

  constructor(private reader: Reader, private size: number, budget: number, hot: number,
    private dialect: Dialect) {
    if (hot >= Math.floor(budget / 24)) throw RangeError('Insufficient index budget')
    // Two doubles and one state byte per fixed checkpoint.
    const capacity = Math.floor((budget - hot * 24) / 17)
    this.stride = Math.max(64, Math.ceil(size / capacity))
    const checkpoints = Math.ceil(size / this.stride)
    this.fixed = new Float64Array(2 * checkpoints)
    // Live states are transition table offsets, each a multiple of 256.
    this.states = new Uint8Array(checkpoints)
    this.recent = new Float64Array(3 * Math.min(size, hot))
  }

  stats() {
    return { indexedBytes: this.pos, indexedRows: this.count, parsedBytes: this.parsed,
      hits: this.hits, stride: this.stride, indexBytes: this.fixed.byteLength + this.states.byteLength + this.recent.byteLength }
  }

  // All edited source spans are already indexed. Only the final raw range
  // can include an unindexed suffix. Validate it without advancing the index
  // or sharing mutable parser state with another stream or a concurrent seek.
  range(from: number, to: number, appending = false): AsyncGenerator<Uint8Array, void> {
    // An open quote at EOF would swallow the separator and appended rows.
    if ((!this.dialect.strict && !appending) || to <= this.pos) return this.reader.range(from, to)
    return this.checkedRange(from, to, this.pos, this.count)
  }

  private async *checkedRange(from: number, to: number, frontier: number, row: number) {
    const { transitions } = this.dialect
    if (!frontier && await this.reader.hasBom(0)) frontier = 3
    const cursor = { i: 0 }
    let state = Field
    for await (const chunk of this.reader.range(from, to)) {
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
      if (from === this.size) checkEnd(state, row, from, this.dialect.strict)
      yield chunk
    }
  }

  // A strict index already proves the entire committed prefix valid. Loose
  // checkpoints do not, so use a separate scanner with just its origin slot.
  async validate(signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted()
    const scan = this.dialect.strict ? this :
      new Locator(this.reader, this.size, 24, 0, new Dialect(this.dialect.delimiter, true))
    try {
      // Even one-byte records cannot have an index equal to the file size.
      await scan.find(this.size, signal, true)
      signal?.throwIfAborted()
      return scan.count
    } finally {
      if (scan !== this) this.parsed += scan.parsed
    }
  }

  // Only completed records survive an interrupted extension. Checkpoints
  // beyond this boundary remain invisible until replay overwrites them.
  private publish(start: number, count: number) {
    if (start > this.pos && start < this.size) {
      this.pos = start
      this.count = count
    }
  }

  async find(index: number, signal?: AbortSignal, bulk = false): Promise<Span | undefined> {
    const { fixed, recent, stride, size } = this
    const { transitions } = this.dialect
    const slot = (index % (recent.length / 3)) * 3
    if (recent.length && recent[slot] === index + 1) {
      this.hits++
      this.nextRowIndex = index + 1
      this.nextRowStart = recent[slot+2]
      return { index, start: recent[slot+1], end: recent[slot+2] }
    }
    const extend = index >= this.count
    let pos = this.pos, count = this.count, start = pos, state = Field
    // Frontier is committed only at complete record boundaries or EOF.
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
      // Resume at the most advanced valid starting point. A checkpoint
      // inside a huge row can still be better than the preceding row end.
      if (index === this.nextRowIndex && this.nextRowStart > pos) {
        pos = start = this.nextRowStart
        count = index
        state = Field
      }
    }
    const compact = !extend && stride <= 2048
    // Check a split BOM only when starting at byte zero. No checkpoint
    // can fall inside the prefix (minimum stride is 64).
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
        // Hoist checkpoint and EOF tests out of the per-byte loop.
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
      if (extend) this.publish(start, count)
    }
    if (pos === size && start < size) {
      checkEnd(state, count, size, this.dialect.strict)
      if (count++ === index) result = { index, start, end: size }
    }
    if (extend) {
      this.pos = pos
      this.count = count
    }
    if (result) {
      this.nextRowIndex = index + 1
      this.nextRowStart = result.end
      if (recent.length) {
        recent[slot] = index + 1
        recent[slot+1] = result.start
        recent[slot+2] = result.end
      }
    }
    return result
  }
}

export function parse(text: string, delimiter: string) {
  const cells: string[] = []
  let i = 0
  for (;;) {
    let value = ''
    if (text[i] === '"') {
      ++i
      for (;;) {
        const quote = text.indexOf('"', i)
        if (quote < 0) throw SyntaxError('Unclosed quoted field')
        value += text.slice(i, quote)
        i = quote + 1
        if (text[i] !== '"') break
        value += '"'
        ++i
      }
      if (text[i] === delimiter) {
        cells.push(value)
        i++
        continue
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
