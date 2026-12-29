import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { LazyTable } from 'lazy-csv'
import type { LazyTable as BrowserTable } from 'lazy-csv/browser'

async function edits(table: LazyTable | BrowserTable) {
  const { id } = await table.getRow(0)
  const inserted = table.insertBefore(id, ['a'])
  table.replaceRow(inserted, ['b'])
  table.deleteRow(table.appendRow(['c']))
  const dynamic: string[] = ['d']
  table.appendRow(dynamic)
  const cities: ('Tokyo' | 'Kyoto')[] = ['Tokyo']
  table.appendRow(cities)
  function write<T extends readonly [string, ...string[]]>(cells: T) {
    table.appendRow(cells)
  }
  // @ts-expect-error at least one cell is required
  table.appendRow([])
  for await (const row of table.rows()) {
    const key: number = 'added' in row.id ? row.id.added : row.id.start
    table.replaceRow(row.id, [String(key)])
  }

  const original = { index: 0, start: 0, end: 1 }
  const added = { added: 0 }
  // @ts-expect-error missing original ID brand
  table.replaceRow(original, ['a'])
  // @ts-expect-error missing inserted ID brand
  table.deleteRow(added)
  // @ts-expect-error copies lose identity
  table.insertBefore({ ...id }, ['a'])
}

async function streams(table: LazyTable, browser: BrowserTable, sink: Writable) {
  const stream = table.stream()
  const readable: Readable = stream
  const web: ReadableStream<Uint8Array> = browser.stream()
  for await (const chunk of stream) {
    const bytes: Uint8Array = chunk
    // @ts-expect-error Uint8Array does not guarantee Buffer methods
    chunk.readUInt32LE()
  }
  // @ts-expect-error byte streams cannot switch to text chunks
  stream.setEncoding('utf8')
  stream.on('data', chunk => {
    const bytes: Uint8Array = chunk
  })
  const handler = (chunk: Uint8Array) => {}
  stream.once('data', handler).addListener('data', handler)
    .prependListener('data', handler).prependOnceListener('data', handler)
    .removeListener('data', handler).off('data', handler)
  stream.emit('data', new Uint8Array())
  const listeners: ((chunk: Uint8Array) => void)[] = stream.listeners('data')
  // @ts-expect-error data listeners receive bytes, not strings
  stream.on('data', (chunk: string) => chunk.toUpperCase())
  // @ts-expect-error implicit data chunk is Uint8Array
  stream.once('data', chunk => chunk.notAFunction())
  // @ts-expect-error data listeners receive bytes, not strings
  stream.addListener('data', (chunk: string) => {})
  // @ts-expect-error data listeners receive bytes, not strings
  stream.prependListener('data', (chunk: string) => {})
  // @ts-expect-error data listeners receive bytes, not strings
  stream.prependOnceListener('data', (chunk: string) => {})
  // @ts-expect-error data listeners receive bytes, not strings
  stream.removeListener('data', (chunk: string) => {})
  // @ts-expect-error data listeners receive bytes, not strings
  stream.off('data', (chunk: string) => {})
  // @ts-expect-error data events carry bytes, not strings
  stream.emit('data', 'x')
  // Fluent chains keep the byte guarantee instead of widening to Readable.
  stream.pause().on('data', chunk => {
    const bytes: Uint8Array = chunk
  })
  // @ts-expect-error chained pause still cannot switch to text chunks
  stream.pause().setEncoding('utf8')
  // @ts-expect-error chained resume still delivers bytes, not strings
  stream.resume().on('data', (chunk: string) => chunk.trim())
  // @ts-expect-error chained unpipe still cannot switch to text chunks
  stream.unpipe().setEncoding('utf8')
  // @ts-expect-error chained removeAllListeners still delivers bytes
  stream.removeAllListeners().on('data', (chunk: string) => {})
  // @ts-expect-error chained setMaxListeners still cannot switch to text
  stream.setMaxListeners(10).setEncoding('utf8')
  // @ts-expect-error chained destroy still cannot switch to text chunks
  stream.destroy().setEncoding('utf8')
  // @ts-expect-error chained wrap still cannot switch to text chunks
  stream.wrap(readable).setEncoding('utf8')
  // Standard events keep their argument types.
  stream.on('error', err => {
    const error: Error = err
  })
  // @ts-expect-error error listeners receive an Error
  stream.on('error', err => err.nosuch())
  // @ts-expect-error error listeners do not receive strings
  stream.once('error', (err: string) => err.trim())
  const errorListeners: ((err: Error) => void)[] = stream.listeners('error')
  stream.emit('error', new Error('x'))
  // @ts-expect-error error events carry an Error, not a string
  stream.emit('error', 'x')
  stream.on('custom-event', (...args: any[]) => {})
  stream.emit('custom-event', 1)
  // Intentional widening to Readable is the documented escape to text.
  const widened: Readable = stream.pause()
  widened.setEncoding('utf8')
  widened.on('data', (chunk: string) => chunk.trim())
  stream.pipe(sink)
  await pipeline(stream, sink)
  stream.destroy()
}

import { openBlob as openReadOnly, readRow as one, readRows as many, type ReadTable } from 'lazy-csv/read'
import { readRow, readRows } from 'lazy-csv'
import { readRow as browserRow, readRows as browserRows } from 'lazy-csv/browser'

function cancelReads(path: string, blob: Blob, signal: AbortSignal) {
  readRow(path, 0, { signal, checkFileChanges: true })
  readRows(path, [0], { signal })
  browserRow(blob, 0, { signal })
  browserRows(blob, [0], { signal, strict: true })
  one(blob, 0, { signal, delimiter: ';' })
  many(blob, [0], { signal })
  // @ts-expect-error a signal must be an AbortSignal
  readRow(path, 0, { signal: true })
}

function readOnly(blob: Blob) {
  const row: Promise<string[]> = one(blob, 0, { strict: true })
  const rows: Promise<string[][]> = many(blob, [1, 0] as const)
  const table: ReadTable = openReadOnly(blob, { strict: true })
  // @ts-expect-error read-only tables do not expose edits
  table.deleteRowAt(0)
  return table.getRow(0)
}
