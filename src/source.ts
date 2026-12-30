// Source bytes must stay immutable. Short reads are valid.
/**
 * Custom immutable input for `new LazyTable(source, options)` or the
 * read-only `new ReadTable(source, options)` from `lazy-csv/read`.
 * Reads must support independent positional access for concurrent use.
 */
export interface Source {
  /** Total size in bytes, a nonnegative safe integer. Must not change. */
  size: number
  /**
   * Return 1 to `length` bytes starting at `offset`. Short reads are retried.
   * Empty or oversized responses fail the read.
   */
  read(offset: number, length: number): Promise<Uint8Array>
  /** Release the input. Called by the table's `close()`. */
  close?(): Promise<void>
}

// Use the same intrinsic length as set(), including for foreign or subclassed views.
const typedArray = Object.getPrototypeOf(Uint8Array.prototype)
const arrayKind = Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag)!.get!
const arrayLength = Object.getOwnPropertyDescriptor(typedArray, 'length')!.get!

// Stream readers can check the stream's own cancellation state between reads.
export type ReadSignal = Pick<AbortSignal, 'throwIfAborted'>

export class Reader {
  bytesRead = 0
  reads = 0
  private lastBase = 0
  private lastEnd = 0
  private lastBuf?: Uint8Array
  private bases: Float64Array
  private ends: Float64Array
  private ages: Float64Array
  private bufs: Uint8Array[] = []
  private clock = 0
  private bulkBase = -1
  private bulkBuf?: Uint8Array

  readonly block: number

  constructor(private source: Source | undefined, block: number, readonly size: number) {
    this.block = block > 16777216 ? 1048576 : block
    // Regular slots share max(block, 1 MiB). Only 4 KiB ≤ block < 1 MiB adds a bulk block.
    const slots = block < 4096 ? 1 : Math.min(16, Math.floor(1048576 / block)) || 1
    this.bases = new Float64Array(slots)
    this.ends = new Float64Array(slots)
    this.ages = new Float64Array(slots)
  }

  private checkSize() {
    if (this.source!.size !== this.size) throw Error('Source size changed')
  }

  private closed = false
  private active = 0
  private drained?: () => void

  async close() {
    this.closed = true
    if (this.active) await new Promise<void>(resolve => { this.drained = resolve })
    this.bufs.length = 0
    this.lastBuf = this.bulkBuf = undefined
    const { source } = this
    this.source = undefined
    await source?.close?.()
  }

  async at(offset: number, compact = false, signal?: ReadSignal, bulk = false) {
    signal?.throwIfAborted()
    if (this.closed) throw Error('Closed table')
    this.checkSize()
    signal?.throwIfAborted() // The size getter can cancel the operation.
    if (bulk && this.block >= 4096 && this.block < 1048576) {
      const base = Math.floor(offset / 1048576) * 1048576
      if (base !== this.bulkBase) {
        this.bulkBuf = await this.load(base, 1048576, signal)
        this.bulkBase = base
      }
      return this.bulkBuf!.subarray(offset - base)
    }
    // Consecutive hits leave the same slot most recently used.
    if (offset >= this.lastBase && offset < this.lastEnd) return this.lastBuf!.subarray(offset - this.lastBase)

    const { bases, ends, ages, bufs } = this
    let slot = -1, end = offset
    for (let i = 0; i < ends.length; i++) {
      if (bases[i] <= offset && ends[i] > end) {
        slot = i
        end = ends[i]
      }
    }
    if (slot < 0) {
      const width = compact ? Math.min(4096, this.block) : this.block
      const base = Math.floor(offset / width) * width
      const data = await this.load(base, width, signal)
      // Choose after awaiting, since another read may have populated a slot.
      let victim = 0
      end = base + data.length
      for (let i = 0; i < ages.length; i++) {
        if (ages[i] < ages[victim]) victim = i
        if (bases[i] <= offset && ends[i] >= end) {
          slot = i
          end = ends[i]
        }
      }
      if (slot < 0) {
        slot = victim
        bases[slot] = base
        ends[slot] = end
        bufs[slot] = data
      }
    }
    // Clip overlapping slots so a fast hit cannot hide a longer block.
    for (let i = 0; i < ends.length; i++) {
      if (ends[i] > ends[slot]) end = Math.min(end, bases[i])
    }
    ages[slot] = ++this.clock
    this.lastBase = bases[slot]
    this.lastEnd = end
    this.lastBuf = bufs[slot]
    return this.lastBuf!.subarray(offset - this.lastBase)
  }

  // After success strict scans are at EOF. A loose rescan starts at byte zero,
  // so only a single-block input can reuse the last block.
  endValidation(strict: boolean) {
    if (strict || this.bulkBase > 0) {
      this.bulkBase = -1
      this.bulkBuf = undefined
    }
  }

  private async load(base: number, width: number, signal?: ReadSignal) {
    const length = Math.min(width, this.size - base)
    const data = new Uint8Array(length)
    this.active++
    try {
      for (let n = 0; n < length;) {
        const part = await this.source!.read(base + n, length - n)
        this.reads++
        this.checkSize()
        const count = arrayKind.call(part) === 'Uint8Array' && arrayLength.call(part)
        if (!count || count > length - n) throw Error('Invalid source read')
        data.set(part, n)
        this.bytesRead += count
        signal?.throwIfAborted()
        n += count
      }
      return data
    } catch (error) {
      signal?.throwIfAborted()
      throw error
    } finally {
      if (!--this.active) this.drained?.()
    }
  }

  async hasBom(offset: number, compact = false, signal?: ReadSignal, bulk = false) {
    return this.size - offset >= 3 && (await this.at(offset, compact, signal, bulk))[0] === 239 &&
      (await this.at(offset+1, compact, signal, bulk))[0] === 187 &&
      (await this.at(offset+2, compact, signal, bulk))[0] === 191
  }

  // Internal view for decoding. Never expose the cache itself to stream users.
  async row(start: number, end: number, signal?: AbortSignal) {
    const length = end - start
    // Keep the new block hot when a row straddles the only cache slot.
    if (length <= this.block && this.bases.length === 1 && start < this.lastBase && end > this.lastBase && end <= this.lastEnd)
      return this.load(start, length, signal)
    let result
    for (let n = 0;;) {
      const part = (await this.at(start + n, length <= 4096, signal)).subarray(0, length - n)
      signal?.throwIfAborted()
      if (part.length === length) return part
      result ??= new Uint8Array(length)
      result.set(part, n)
      n += part.length
      if (n === length) return result
    }
  }

  async *range(start: number, end: number, signal?: ReadSignal) {
    while (start < end) {
      const chunk = (await this.at(start, false, signal)).slice(0, end - start)
      start += chunk.length
      yield chunk
    }
  }
}
