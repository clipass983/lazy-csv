import { checkExtra } from './core.js'
import type { Source } from './source.js'

// DOM and node:buffer Blobs disagree on stream() and on the stream of
// every slice. Reading a byte range only needs the shared Blob methods.
export interface BlobInput extends Pick<Blob, 'size' | 'type' | 'text' | 'arrayBuffer'> {
  slice(start: number, end: number): Pick<Blob, 'arrayBuffer'>
}

/** A `Source` over a File or Blob. Only requested byte ranges are sliced. */
export class BlobSource implements Source {
  constructor(private readonly blob: BlobInput) {
    checkExtra(arguments, 1)
    if (typeof blob?.size !== 'number' || typeof blob.slice !== 'function')
      throw TypeError('Expected a Blob or File')
  }
  get size() { return this.blob.size }

  async read(offset: number, length: number) {
    checkExtra(arguments)
    return new Uint8Array(await this.blob.slice(offset, offset + length).arrayBuffer())
  }
}
