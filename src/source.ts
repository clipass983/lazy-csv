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
  private base = -1
  private cache: Uint8Array = new Uint8Array()
  constructor(private readonly source: Source, readonly block: number, readonly size: number) {}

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

  async at(offset: number, compact = false, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.closed) throw Error('Closed table')
    this.checkSize()
    const relative = offset - this.base
    if (relative >= 0 && relative < this.cache.length) return this.cache.subarray(relative)
    // Short indexed seeks share the same single cache slot as sequential reads.
    const width = compact ? Math.min(4096, this.block) : this.block
    const base = Math.floor(offset / width) * width
    this.active++
    try {
      return await this.load(base, offset, width, signal)
    } finally {
      if (!--this.active) this.drained?.()
    }
  }

  private async load(base: number, offset: number, width: number, signal?: AbortSignal) {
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
    this.base = base
    this.cache = data
    return data.subarray(offset - base)
  }

  async hasBom(offset: number, compact = false, signal?: AbortSignal) {
    return this.size - offset >= 3 && (await this.at(offset, compact, signal))[0] === 239 &&
      (await this.at(offset+1, compact, signal))[0] === 187 &&
      (await this.at(offset+2, compact, signal))[0] === 191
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
