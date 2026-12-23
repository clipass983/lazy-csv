/** Immutable random-access source. A short read is allowed. */
export interface Source {
  size: number
  read(offset: number, length: number): Promise<Uint8Array>
  close?(): Promise<void>
}

// The intrinsic checks the actual typed array kind, even across frames.
// instanceof rejects foreign views and toString alone allows spoofed tags.
const arrayKind = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag
)!.get!

export class Reader {
  bytesRead = 0
  reads = 0
  private lastBase = 0
  private lastEnd = 0
  private lastBuf!: Uint8Array
  private bases: Float64Array
  private ends: Float64Array
  private ages: Float64Array
  private bufs: Uint8Array[] = []
  private clock = 0
  private bulkBase = -1
  private bulkBuf?: Uint8Array

  constructor(private readonly source: Source, readonly block: number, readonly size: number) {
    // At most 16 regular slots retain <= max(block, 1 MiB) total payload.
    // Only 4 KiB <= block < 1 MiB also retains a separate 1 MiB bulk block.
    const slots = block < 4096 ? 1 : Math.max(1, Math.min(16, Math.floor(1048576 / block)))
    this.bases = new Float64Array(slots)
    this.ends = new Float64Array(slots)
    this.ages = new Float64Array(slots)
  }

  private checkSize() {
    if (this.source.size !== this.size) throw Error('Source size changed')
  }

  private closed = false
  private active = 0
  private drained?: () => void

  async close() {
    this.closed = true
    if (this.active) await new Promise<void>(resolve => { this.drained = resolve })
    await this.source.close?.()
  }

  async at(offset: number, compact = false, signal?: AbortSignal, bulk = false) {
    signal?.throwIfAborted()
    if (this.closed) throw Error('Closed table')
    this.checkSize()
    if (bulk && this.block >= 4096 && this.block < 1048576) return this.bulk(offset, signal)
    // Consecutive hits leave the same slot most recently used.
    if (offset >= this.lastBase && offset < this.lastEnd) return this.lastBuf.subarray(offset - this.lastBase)
    return this.lookup(offset, compact, signal)
  }

  private async bulk(offset: number, signal?: AbortSignal) {
    const base = Math.floor(offset / 1048576) * 1048576
    if (base !== this.bulkBase) {
      const data = await this.load(base, 1048576, signal)
      this.bulkBase = base
      this.bulkBuf = data
    }
    return this.bulkBuf!.subarray(offset - base)
  }

  private async lookup(offset: number, compact: boolean, signal?: AbortSignal) {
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
    // Clip the fast window for overlapping, differently aligned blocks.
    let limit = ends[slot]
    for (let i = 0; i < ends.length; i++) {
      if (ends[i] > ends[slot]) limit = Math.min(limit, bases[i])
    }
    ages[slot] = ++this.clock
    this.lastBase = bases[slot]
    this.lastEnd = limit
    this.lastBuf = bufs[slot]
    return this.lastBuf.subarray(offset - this.lastBase)
  }

  private async load(base: number, width: number, signal?: AbortSignal) {
    this.active++
    try {
      return await this.readBlock(base, width, signal)
    } finally {
      if (!--this.active) this.drained?.()
    }
  }

  private async readBlock(base: number, width: number, signal?: AbortSignal) {
    const length = Math.min(width, this.size - base)
    const data = new Uint8Array(length)
    for (let n = 0; n < length;) {
      const part = await this.source.read(base + n, length - n)
      this.reads++
      this.checkSize()
      if (arrayKind.call(part) !== 'Uint8Array' || !part.length || part.length > length - n) throw Error('Invalid source read')
      data.set(part, n)
      this.bytesRead += part.length
      signal?.throwIfAborted()
      n += part.length
    }
    return data
  }

  async hasBom(offset: number, compact = false, signal?: AbortSignal, bulk = false) {
    return this.size - offset >= 3 && (await this.at(offset, compact, signal, bulk))[0] === 239 &&
      (await this.at(offset+1, compact, signal, bulk))[0] === 187 &&
      (await this.at(offset+2, compact, signal, bulk))[0] === 191
  }

  // Internal view for decoding. Never expose the cache itself to stream users.
  async row(start: number, end: number, signal?: AbortSignal) {
    const first = await this.at(start, end-start <= 4096, signal)
    signal?.throwIfAborted()
    if (first.length >= end-start) return first.subarray(0, end-start)
    const result = new Uint8Array(end-start)
    result.set(first)
    let n = first.length
    while (n < result.length) {
      const next = await this.at(start+n, end-start <= 4096, signal)
      signal?.throwIfAborted()
      const part = next.subarray(0, result.length-n)
      result.set(part,n)
      n += part.length
    }
    return result
  }

  async *range(start: number, end: number) {
    while (start < end) {
      const chunk = (await this.at(start)).subarray(0, end - start)
      yield chunk.slice()
      start += chunk.length
    }
  }
}
