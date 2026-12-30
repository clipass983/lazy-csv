import { Blob as NodeBlob, File as NodeFile } from 'node:buffer'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { openCsv, readRow, readRows, withCsv, type LazyTable, type Row } from 'lazy-csv'
import { BlobSource, openBlob, readRow as browserRow, readRows as browserRows, type LazyTable as BrowserTable } from 'lazy-csv/browser'
import { openBlob as openReadOnly, readRow as one, readRows as many, type ReadTable } from 'lazy-csv/read'

function callbacks(path: string, skip: boolean, pending: PromiseLike<number>) {
  const maybe: Promise<Row | undefined> = withCsv(path, t => skip ? undefined : t.getRow(0))
  const mixed: Promise<number | Row> = withCsv(path, t => skip ? t.validate() : t.getRow(0))
  const value: Promise<number> = withCsv(path, () => pending)
  const explicit: Promise<number> = withCsv<number>(path, async t => t.validate())
  // @ts-expect-error the callback result is awaited
  const nested: Promise<Promise<number>> = withCsv(path, t => t.validate())
  // @ts-expect-error the explicit result type still constrains the callback
  withCsv<number>(path, () => 'wrong')
  // @ts-expect-error options belong after the callback
  withCsv(path, { strict: true }, () => {})
}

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
  // @ts-expect-error use deleteRowAt for numeric positions
  table.deleteRow(0)
  // @ts-expect-error use replaceRow for issued IDs
  table.replaceRowAt(id, ['b'])
  // @ts-expect-error a readonly empty tuple is still empty
  table.insertBeforeAt(0, [] as const)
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
  stream.on('data', function (chunk) {
    this.pause().pipe(sink)
    // @ts-expect-error the listener receiver is still a byte stream
    this.setEncoding('utf8')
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

async function operators(table: LazyTable, signal: AbortSignal) {
  const stream = table.stream()
  const chunks: Uint8Array[] = await stream.toArray({ signal })
  const selected = stream.filter(c => c.length > 0, { concurrency: 2 }).drop(1).take(2)
  const first: Uint8Array | undefined = await selected.find(c => c[0] === 10)
  const size: number = await stream.reduce(async (n, c) => n + c.byteLength, 0)
  const mapped: Readable = stream.map(c => c.byteLength, { signal })
  await stream.forEach(c => { chunks.push(c) })
  // @ts-expect-error collection preserves the chunk type
  const text: string[] = await stream.toArray()
  // @ts-expect-error filtering and slicing preserve byte chunks
  selected.on('data', (s: string) => {})
  // @ts-expect-error callback parameters are bytes
  stream.forEach((s: string) => {})
  // @ts-expect-error mapped inputs are bytes
  stream.map(c => c.trim())
  // @ts-expect-error flatMap inputs are bytes
  stream.flatMap(c => c.split(','))
  // @ts-expect-error predicates see bytes
  stream.some(c => c.trim())
  // @ts-expect-error predicate inputs do not promise Buffer methods
  stream.every(c => c.readUInt32LE() > 0)
  // @ts-expect-error find may miss
  const found: Uint8Array = await stream.find(() => true)
  // @ts-expect-error a numeric accumulator does not change the input type
  stream.reduce((n, c) => n + c.trim().length, 0)
}

// node:buffer and DOM Blob streams use different reader declarations.
function inputs(path: string, blob: NodeBlob, file: NodeFile) {
  const editable: BrowserTable = openBlob(file)
  const reader: ReadTable = openReadOnly(blob)
  const source = new BlobSource(blob)
  browserRow(blob, 0)
  browserRows(file, [0] as const)
  one(file, 0)
  many(blob, [0])
  // @ts-expect-error the Node entry expects a path
  openCsv(blob)
  // @ts-expect-error a path is not a Blob
  openBlob(path)
  // @ts-expect-error bytes must be wrapped in a Blob
  one(new Uint8Array(), 0)
  // @ts-expect-error file change checks are Node-only
  browserRow(file, 0, { checkFileChanges: true })
  // @ts-expect-error browser tables cannot save to a path
  editable.save(path)
  // @ts-expect-error the read-only entry has no output stream
  reader.stream()
}

function rowIterator(table: LazyTable | BrowserTable | ReadTable, signal: AbortSignal) {
  const rows = table.rows({ signal })
  const iterator: AsyncGenerator<Row, void> = rows
  const node: import('lazy-csv').RowIterator = rows
  const web: import('lazy-csv/browser').RowIterator = node
  const read: import('lazy-csv/read').RowIterator = web
  rows.next()
  rows.next(undefined)
  // @ts-expect-error numeric positions belong on rows()
  rows.next(1)
  const options: import('lazy-csv/browser').ReadOptions = { signal }
  // @ts-expect-error optional signal keys are also checked at runtime
  rows.next(options)
  rows.next({ metadata: true })
  const fileOptions: import("lazy-csv").ReadOptions = { checkFileChanges: true, signal }
  // @ts-expect-error options belong on the read helper
  rows.next(fileOptions)
  // @ts-expect-error bounds belong on rows()
  rows.next({ start: 1 })
  // @ts-expect-error arrays are rejected at runtime
  rows.next([])
  // @ts-expect-error pass the signal to rows()
  rows.next({ signal })
  // @ts-expect-error a bare signal would also be ignored by a native generator
  rows.next(signal)
  // @ts-expect-error named iterator types also diagnose misplaced options
  read.next({ signal })
}

function cancelReads(path: string, blob: Blob, signal: AbortSignal) {
  const options = { delimiter: '\t', signal } satisfies Parameters<typeof readRow>[2]
  readRow(path, 0, options)
  readRows(path, [0], options)
  readRows(path, [0], { delimiter: '\t', signal } satisfies Parameters<typeof readRows>[2])
  browserRow(blob, 0, { signal } satisfies Parameters<typeof browserRow>[2])
  browserRows(blob, [0], { signal, strict: true } satisfies Parameters<typeof browserRows>[2])
  one(blob, 0, { signal, delimiter: ';' } satisfies Parameters<typeof one>[2])
  many(blob, [0], { signal } satisfies Parameters<typeof many>[2])
  readRow(path, 0, { signal, checkFileChanges: true })
  // @ts-expect-error the third parameter still catches misspelled options
  const typo = { delimeter: '\t', signal } satisfies Parameters<typeof readRow>[2]
  // @ts-expect-error a signal must be an AbortSignal
  readRow(path, 0, { signal: true })
  // @ts-expect-error pass the signal in an options object
  browserRows(blob, [0], signal)
  // @ts-expect-error the signal is for a request, not for opening the table
  openReadOnly(blob, { signal })
  // @ts-expect-error positions must be an array
  many(blob, 0, { signal })
}

function readOnly(blob: Blob) {
  const row: Promise<string[]> = one(blob, 0, { strict: true })
  const rows: Promise<string[][]> = many(blob, [1, 0] as const)
  const table: ReadTable = openReadOnly(blob, { strict: true })
  // @ts-expect-error read-only tables do not expose edits
  table.deleteRowAt(0)
  return table.getRow(0)
}
