import type { Source } from './source.js'

/** A `Source` over a File or Blob. Only requested byte ranges are sliced. */
export class BlobSource implements Source {
  constructor(private readonly blob: Blob) {
    if (typeof blob?.size !== 'number' || typeof blob.slice !== 'function')
      throw TypeError('Expected a Blob or File')
  }
  get size() { return this.blob.size }

  async read(offset: number, length: number) {
    return new Uint8Array(await this.blob.slice(offset, offset + length).arrayBuffer())
  }
}
