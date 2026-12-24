import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { LazyTable } from 'lazy-csv'
import type { LazyTable as BrowserTable } from 'lazy-csv/browser'

async function edits(table: LazyTable | BrowserTable) {
  const { id } = await table.getRow(0)
  const inserted = table.insertBefore(id, [])
  table.replaceRow(inserted, [])
  table.deleteRow(table.appendRow([]))
  for await (const row of table.rows()) {
    const key: number = 'added' in row.id ? row.id.added : row.id.start
    table.replaceRow(row.id, [String(key)])
  }

  const original = { index: 0, start: 0, end: 1 }
  const added = { added: 0 }
  // @ts-expect-error missing original ID brand
  table.replaceRow(original, [])
  // @ts-expect-error missing inserted ID brand
  table.deleteRow(added)
  // @ts-expect-error copies lose identity
  table.insertBefore({ ...id }, [])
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
  stream.pipe(sink)
  await pipeline(stream, sink)
  stream.destroy()
}
