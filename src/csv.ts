import { Reader } from './source.js'

export interface Span { index: number; start: number; end: number }

// The state is a base offset into a byte transition table. A quoted LF
// stays in Quoted. Only an unquoted LF emits Record, then resets to Field.
const Field = 0, Bare = 256, Quoted = 512, Closing = 768, Record = 1024
const transitions = new Uint16Array(1024)
for (const state of [Field, Bare, Quoted, Closing]) {
  transitions.fill(state === Quoted ? Quoted : Bare, state, state + 256)
  if (state !== Quoted) {
    transitions[state + 44] = Field
    transitions[state + 10] = Record
  }
}
transitions[Field + 34] = transitions[Closing + 34] = Quoted
transitions[Quoted + 34] = Closing

export class Locator {
  private fixed: Float64Array
  private recent: Float64Array
  private stride: number
  private pos = 0
  private count = 0
  private start = 0
  // Separate from the indexed frontier. These two scalars are always in
  // original coordinates, even when visible positions shift after edits.
  private following = -1
  private boundary = 0
  parsed = 0
  hits = 0

  constructor(private reader: Reader, private size: number, budget: number, hot: number) {
    const slots = Math.floor(budget / 24)
    if (hot >= slots) throw RangeError('Insufficient index budget')
    this.stride = Math.max(64, Math.ceil(size / (slots - hot)))
    this.fixed = new Float64Array(3 * Math.ceil(size / this.stride))
    this.recent = new Float64Array(3 * Math.min(size, hot))
  }

  stats() {
    return { indexedBytes: this.pos, indexedRows: this.count, parsedBytes: this.parsed,
      hits: this.hits, stride: this.stride, indexBytes: this.fixed.byteLength + this.recent.byteLength }
  }

  async find(index: number, signal?: AbortSignal): Promise<Span | undefined> {
    const { fixed, recent, stride, size } = this
    const slot = (index % (recent.length / 3)) * 3
    if (recent.length && recent[slot] === index + 1) {
      this.hits++
      this.following = index + 1
      this.boundary = recent[slot+2]
      return { index, start: recent[slot+1], end: recent[slot+2] }
    }
    const extend = index >= this.count
    let pos = this.pos, count = this.count, start = this.start, state = Field
    // Frontier is committed only at complete record boundaries or EOF.
    if (!extend) {
      let lo = 0, hi = Math.ceil(pos / stride)
      while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (fixed[mid*3] <= index) lo = mid
        else hi = mid
      }
      pos = lo * stride
      count = fixed[lo*3]
      start = fixed[lo*3+1]
      state = fixed[lo*3+2]
      // Resume at the most advanced valid starting point. A checkpoint
      // inside a huge row can still be better than the preceding row end.
      if (index === this.following && this.boundary > pos) {
        pos = start = this.boundary
        count = index
        state = Field
      }
    }
    const compact = !extend && stride <= 2048
    // Check a split BOM only when starting at byte zero. No checkpoint
    // can fall inside the prefix (minimum stride is 64).
    if (pos === 0 && size >= 3 && (await this.reader.at(0, compact, signal))[0] === 239 &&
        (await this.reader.at(1, compact, signal))[0] === 187 && (await this.reader.at(2, compact, signal))[0] === 191) {
      pos = 3
      this.parsed += 3
      if (size === 3) {
        if (extend) this.pos = this.start = size
        return undefined
      }
    }
    let next = extend ? Math.ceil(pos / stride) * stride : size
    let result: Span | undefined
    while (pos < size && !result) {
      const data = await this.reader.at(pos, compact, signal)
      signal?.throwIfAborted()
      const base = pos
      let i = 0
      while (i < data.length && !result) {
        if (pos === next) {
          const k = pos / stride * 3
          fixed[k] = count
          fixed[k+1] = start
          fixed[k+2] = state
          next += stride
        }
        // Hoist checkpoint and EOF tests out of the per-byte loop.
        const limit = Math.min(data.length, next - base)
        while (i < limit) {
          state = transitions[state + data[i++]]
          if (state === Record) {
            state = Field
            const end = base + i
            if (count++ === index) {
              result = { index, start, end }
              start = end
              break
            }
            start = end
          }
        }
        pos = base + i
      }
      this.parsed += i
    }
    if (pos === size && start < size) {
      if (state === Quoted) throw SyntaxError('Unclosed quoted field')
      if (count++ === index) result = { index, start, end: size }
      start = size
    }
    if (extend) {
      this.pos = pos
      this.start = start
      this.count = count
    }
    if (result) {
      this.following = index + 1
      this.boundary = result.end
    }
    if (recent.length && result) {
      recent[slot] = index + 1
      recent[slot+1] = result.start
      recent[slot+2] = result.end
    }
    return result
  }
}

export function parse(text: string) {
  const cells: string[] = []
  let i = 0
  for (;;) {
    let value = ''
    if (text[i] === '"') {
      let begin = ++i
      while (i < text.length) {
        if (text[i++] !== '"') continue
        value += text.slice(begin, i-1)
        if (text[i] !== '"') break
        value += '"'
        begin = ++i
      }
    }
    // Preserve bare quotes and any suffix after a closing quote verbatim.
    const end = text.indexOf(',', i)
    cells.push(value + text.slice(i, end < 0 ? text.length : end))
    if (end < 0) break
    i = end + 1
  }
  return cells
}

export function encode(cells: readonly string[]) {
  if (!cells.length) throw RangeError('Expected at least one cell')
  return cells.map(s => /[",\r\n]/.test(s) || !s || s.startsWith('\uFEFF') ? '"' + s.replaceAll('"','""') + '"' : s).join(',')
}
