import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { openBlob, BlobSource, LazyTable } from 'lazy-csv/browser'
import { LazyTable as NodeTable } from 'lazy-csv'

const bytes = async stream => new Uint8Array(await new Response(stream).arrayBuffer())
const encode = s => new TextEncoder().encode(s)

test('File and Blob share Node CSV parsing, IDs, snapshot semantics and output bytes',async()=>{
  const input='\uFEFF"name","京😀\nx"\r\npipe,12"\r\nlast,3'
  const blob=new Blob([input])
  const web=openBlob(new File([blob],'tiny.csv'),{cacheBytes:1,recentRows:2})
  const node=new NodeTable(new BlobSource(blob),{cacheBytes:3})
  const old=web.stream()
  assert.ok(old instanceof ReadableStream)
  assert.ok(node.stream() instanceof Readable)
  assert.equal(web.stats().bytesRead,0)
  for(const t of [web,node]) {
    const first=await t.getRow(0)
    assert.deepEqual(first.cells,['name','京😀\nx'])
    t.insertBefore(first.id,['before'])
    t.replaceRow(first.id,['new','a,b'])
    t.appendRow(['tail'])
    assert.deepEqual((await t.getRow(2)).cells,['pipe','12"'])
    t.deleteRow((await t.getRow(2)).id)
    assert.deepEqual((await t.getRow(3)).cells,['tail'])
  }
  assert.deepEqual(await bytes(old),encode(input))
  const expected=encode('\uFEFFbefore\r\nnew,"a,b"\r\nlast,3\ntail')
  assert.deepEqual(await bytes(web.stream()),expected)
  assert.deepEqual(new Uint8Array(await buffer(node.stream())),expected)
  await Promise.all([web.close(),node.close()])
})

test('raw browser output preserves a lone U+FEFF row after deleting the header', async t => {
  const table = openBlob(new Blob(['H\n\uFEFF']))
  t.after(() => table.close())
  await table.deleteRowAt(0)
  const output = await new Response(table.stream()).arrayBuffer()
  assert.deepEqual(new Uint8Array(output), encode('\uFEFF\uFEFF'))
  const reopened = openBlob(new Blob([output]))
  t.after(() => reopened.close())
  assert.equal(await reopened.validate(), 1)
  assert.deepEqual((await reopened.getRow(0)).cells, ['\uFEFF'])
})

test('only the replaced TSV row re-encodes malformed UTF-8 in an unchanged cell', async t => {
  const row = Uint8Array.of(0xff, 9, 49, 10)
  const table = openBlob(new Blob([row, row]), { delimiter: '\t' })
  t.after(() => table.close())
  const { cells } = await table.getRow(1)
  cells[1] = '2'
  await table.replaceRowAt(1, cells)
  assert.deepEqual(await bytes(table.stream()), Uint8Array.of(...row, 0xef, 0xbf, 0xbd, 9, 50, 10))
})

test('slice bounds, pull backpressure, cancellation and output isolation',async()=>{
  const slices=[]
  class Tracked extends Blob {
    slice(start,end) {slices.push([start,end]);return super.slice(start,end)}
    arrayBuffer(){throw Error('whole file requested')}
  }
  const t=openBlob(new Tracked(['x\n'.repeat(50000)]),{cacheBytes:1024})
  const reader=t.stream().getReader()
  await Promise.resolve()
  assert.deepEqual(slices,[])
  const part=await reader.read()
  part.value[0]=65
  await reader.cancel()
  assert.deepEqual(slices,[[0,1024]])
  assert.deepEqual((await t.getRow(0)).cells,['x'])
  await t.close()
  assert.throws(()=>t.stream(),/Closed/)
})

test('web stream errors and empty Blob append',async()=>{
  const t=new LazyTable({size:1,read:async()=>{throw Error('unreadable')}})
  await assert.rejects(t.stream().getReader().read(),/unreadable/)
  await t.close()
  const e=openBlob(new Blob())
  e.appendRow(['東京'])
  const parts=[]
  await e.stream().pipeTo(new WritableStream({write(chunk){parts.push(chunk)}}))
  assert.deepEqual(parts,[encode('東京')])
  await e.close()
})

test('added IDs and snapshots survive block splits and merges before originals and at EOF', async () => {
  for (const tail of [false, true]) {
    const table = openBlob(new Blob(['original']))
    const original = await table.getRow(0)
    const rows = Array.from({ length: 600 }, (_, i) => {
      const cells = [String(i)]
      return { id: tail ? table.appendRow(cells) : table.insertBefore(original.id, cells), cells }
    })
    const anchor = rows[260]
    for (let i = 0; i < 400; i++) {
      const cells = ['extra' + i]
      rows.splice(260 + i, 0, { id: table.insertBefore(anchor.id, cells), cells })
    }
    const visible = () => tail ? [original, ...rows] : [...rows, original]
    const output = () => visible().map(row => row.cells[0]).join('\n')
    const expected = output()
    const snapshot = table.stream()
    for (let i = rows.length - 1; i >= 0; i--) {
      if (i % 4 && rows[i] !== anchor) table.deleteRow(rows.splice(i, 1)[0].id)
    }
    anchor.cells = ['changed']
    table.replaceRow(anchor.id, anchor.cells)
    const id = table.insertBefore(anchor.id, ['new'])
    rows.splice(rows.indexOf(anchor), 0, { id, cells: ['new'] })
    for (const [i, row] of visible().entries()) {
      const actual = await table.getRow(i)
      assert.deepEqual(actual.cells, row.cells)
      if (row !== original) assert.equal(actual.id, row.id)
    }
    assert.equal(await new Response(snapshot).text(), expected)
    assert.equal(await new Response(table.stream()).text(), output())
    for (const row of rows) table.deleteRow(row.id)
    assert.throws(() => table.insertBefore(id, ['stale']), /deleted/)
    assert.deepEqual(await table.getRow(0), original)
    await assert.rejects(table.getRow(1), RangeError)
    await table.close()
  }
})

test('File and Blob slice boundaries, strict validation and original bytes', async () => {
  const huge = '猫'.repeat(350000) + '\n"x'
  const inputs = [['', []], ['a', ['a']], ['\uFEFF', []]]
  for (const bom of ['', '\uFEFF']) for (const end of ['', '\n', '\r\n']) {
    for (const value of ['猫🌱\n"x', huge]) {
      inputs.push([bom + '"' + value.replaceAll('"','""') + '"\r\nb\nc' + end, [value,'b','c']])
    }
    inputs.push([bom + 'a\r\nb\nc\rd' + end, ['a','b','c\rd'], true])
  }
  for (const [text, cells, bare] of inputs) {
    for (const blob of [new Blob([text]), new File([text], 'rows.csv')]) {
      for (const cacheBytes of text.length > 1000 ? [4096] : [1,2,3,4,5,7]) {
        const table = openBlob(blob, { cacheBytes, indexBudgetBytes: 120 })
        if (bare) await assert.rejects(table.validate(), { code:'BARE_CR', rowIndex:2 })
        else assert.equal(await table.validate(), cells.length)
        for (let i = cells.length - 1; i >= 0; i--)
          assert.deepEqual((await table.getRow(i)).cells, [cells[i]])
        await assert.rejects(table.getRow(cells.length), RangeError)
        assert.deepEqual(await buffer(table.stream()), Buffer.from(text))
        await table.close()
      }
    }
  }
})

test('overlapping browser snapshots survive edits and cancellation', async () => {
  const table = openBlob(new File(['a\nb\nc'], 'rows.csv'), { cacheBytes: 1 })
  const { id } = await table.getRow(1)
  const first = table.stream()
  const added = table.insertBefore(id, ['x'])
  const tail = table.appendRow(['y'])
  const second = table.stream()
  const reader = table.stream().getReader()
  assert.equal((await reader.read()).done, false)
  table.replaceRow(added, ['z'])
  table.deleteRow(id)
  table.deleteRow(tail)
  await reader.cancel()
  const result = await Promise.all([first, second, table.stream()].map(async s => (await buffer(s)).toString()))
  assert.deepEqual(result, ['a\nb\nc', 'a\nx\nb\nc\ny', 'a\nz\nc'])
  assert.deepEqual((await table.getRow(1)).cells, ['z'])
  await table.close()
})

for (const [entry, Table] of [['lazy-csv', NodeTable], ['lazy-csv/browser', LazyTable]]) {
  test(entry + ' snapshot cancellation and edits leave a blocked seek independently abortable', async () => {
    const input = '\uFEFFhead\r\n' + '京,2\n'.repeat(80) + 'last\r'
    const data = encode(input)
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    let reads = 0
    const table = new Table({
      size: data.length,
      async read(p, n) {
        if (++reads === 1) {
          started.resolve()
          await release.promise
          return data.slice(p, p + 1)
        }
        return data.slice(p, p + n)
      }
    }, { cacheBytes: 7 })
    const controller = new AbortController(), reason = Error('obsolete seek')
    const seek = table.getRow(75, { signal: controller.signal })
    await started.promise
    const cancelled = table.stream()[Symbol.asyncIterator]()
    const tail = table.appendRow(['old'])
    const kept = table.stream()
    assert.equal((await cancelled.next()).done, false)
    table.replaceRow(tail, ['new'])
    controller.abort(reason)
    await cancelled.return()
    const drain = async s => new Uint8Array(await buffer(s))
    assert.deepEqual(await drain(kept), encode(input + '\r\nold'))
    const before = reads
    release.resolve()
    await assert.rejects(seek, error => error === reason)
    assert.equal(reads, before)
    assert.deepEqual(await drain(table.stream()), encode(input + '\r\nnew'))
    await table.close()
  })

  test(entry + ' close drains a failing stream read and preserves the close error', async () => {
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    const failed = Error('read'), closing = Error('close'), events = []
    const table = new Table({
      size: 20,
      async read() {
        events.push('read')
        started.resolve()
        await release.promise
        events.push('fail')
        throw failed
      },
      async close() { events.push('close'); throw closing }
    }, { cacheBytes: 2 })
    const stream = assert.rejects(buffer(table.stream()), error => error === failed)
    await started.promise
    const done = table.close()
    const rejected = assert.rejects(done, error => error === closing)
    await assert.rejects(table.getRow(0), /Closed table/)
    assert.deepEqual(events, ['read'])
    release.resolve()
    await Promise.all([stream, rejected])
    assert.equal(table.close(), done)
    assert.throws(() => table.stream(), /Closed table/)
    await assert.rejects(table.getRow(1), /Closed table/)
    assert.deepEqual(events, ['read', 'fail', 'close'])
  })
}

import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as nextTurn } from 'node:timers/promises'

function demo(open = openBlob, language = 'en') {
  const html = readFileSync(new URL('./demo/index.html', import.meta.url), 'utf8')
  const script = html.split('<script type="module">')[1].split('</script>')[0]
  const controls = {}
  const element = () => ({
    classList: { toggle() {} }, addEventListener() {}, replaceChildren() {}, append() {},
    dataset: {}, setAttribute() {},
    set value(v) { this.text = String(v).replace(/\r\n?/g, '\n') },
    get value() { return this.text }
  })
  const buttons = ['ja', 'en'].map(lang => {
    const button = element()
    button.dataset.lang = lang
    return button
  })
  const document = {
    documentElement: {}, querySelectorAll: () => buttons, createElement: element,
    getElementById: id => controls[id] ??= element()
  }
  runInNewContext(script.replace(/import .*openBlob.*;/, ''), {
    document, navigator: {language}, openBlob: open, performance, AbortController
  })
  return { controls, buttons, async load(csv) {
    controls.file.files = [new File([csv], 'input.csv')]
    controls.file.onchange()
    await nextTurn()
  }, async loadBlob(blob) {
    controls.file.files = [blob]
    controls.file.onchange()
    await nextTurn()
  }}
}

test('demo Apply preserves original newlines until edited', async () => {
  const {controls, load} = demo()
  const original = 'one\r\ntwo\rthree'
  await load('"' + original + '",b\n')
  const apply = () => controls.editor.onsubmit({preventDefault() {}})
  apply()
  await nextTurn()
  assert.ok(controls.out.textContent.includes('[0] ' + original), controls.out.textContent)
  assert.ok(controls.out.textContent.includes('[1] b'), controls.out.textContent)
  controls.cell.value = 'edited\ntext'
  apply()
  await nextTurn()
  await controls.last.onclick()
  assert.ok(controls.out.textContent.includes('[0] edited\ntext'), controls.out.textContent)
})

test('demo opens BOM-only input as empty and disables navigation', async () => {
  const {controls, load} = demo()
  await load('\uFEFF')
  assert.equal(controls.out.textContent, 'The file is empty.')
  assert.equal(controls.go.disabled, true)
})

import { readRow, readRows } from 'lazy-csv/browser'

test('Blob one-shot reads and edits by current position', async () => {
  const blob = new Blob(['a;b\nc;d\n'])
  const options = {delimiter:';'}
  assert.deepEqual(await readRow(blob, 0, options), ['a','b'])
  assert.deepEqual(await readRows(blob, [1,0], options), [['c','d'],['a','b']])
  await assert.rejects(readRow(blob, 2), RangeError)
  await assert.rejects(readRows(blob, [1,2]), RangeError)
  const csv = openBlob(blob, options)
  await csv.insertBeforeAt(0, ['first'])
  await csv.replaceRowAt(1, ['second'])
  await csv.deleteRowAt(2)
  assert.deepEqual(await bytes(csv.stream()), encode('first\nsecond\n'))
  await csv.close()
})

test('demo hides and disables the editor while a retry is reading, in both languages', async () => {
  for (const [language, reading, apply] of [
      ['en', 'Reading', 'Apply to row'], ['ja', '読み込み中', 'この行に反映']]) {
    let armed = false, release
    const gate = new Promise(resolve => { release = resolve })
    class GatedBlob extends Blob {
      slice(...args) {
        const part = super.slice(...args)
        return armed
          ? { arrayBuffer: async () => { await gate; return part.arrayBuffer() } }
          : part
      }
    }
    const {controls, buttons, loadBlob} = demo(
      (blob, options) => openBlob(blob, {...options, cacheBytes: 4}), language)
    // The filler keeps row 1 out of the cache after the invalid jump
    // scans to EOF, so the retry really waits on the gated read.
    await loadBlob(new GatedBlob(['a,1\nm,5\n' + 'x,9\n'.repeat(100)]))
    assert.equal(controls.editor.hidden, false)
    assert.equal(controls.cell.value, 'a')
    const seek = n => {
      controls.rownum.valueAsNumber = n
      controls.seek.onsubmit({preventDefault() {}})
    }
    seek(1000)
    await nextTurn()
    assert.equal(controls.editor.hidden, true)
    armed = true
    seek(1)
    await nextTurn()
    assert.ok(controls.out.textContent.includes(reading), controls.out.textContent)
    assert.equal(controls.editor.hidden, true)
    assert.equal(controls.cell.disabled, true)
    assert.equal(controls.apply.disabled, true)
    buttons.find(b => b.dataset.lang !== language).onclick()
    assert.equal(controls.editor.hidden, true)
    assert.equal(controls.cell.disabled, true)
    assert.equal(controls.apply.disabled, true)
    buttons.find(b => b.dataset.lang === language).onclick()
    assert.equal(controls.apply.textContent, apply)
    release()
    await nextTurn()
    await nextTurn()
    assert.equal(controls.editor.hidden, false)
    assert.equal(controls.cell.disabled, false)
    assert.equal(controls.apply.disabled, false)
    assert.equal(controls.cell.value, 'm')
  }
})

test('wrong argument shapes reject instead of selecting defaults', async () => {
  const blob = new Blob(['x\ty\n'])
  for (const bad of ['\t', null, [], 42, AbortSignal.abort()]) {
    assert.throws(() => openBlob(blob, bad), TypeError)
    await assert.rejects(readRow(blob, 0, bad), TypeError)
    await assert.rejects(readRows(blob, [0], bad), TypeError)
  }
  assert.throws(() => openBlob(blob, '\t'),
    /Expected options object; for TSV pass \{ delimiter: '\\t' \}/)
  for (const bad of ['', 42, null, {}])
    await assert.rejects(readRows(blob, bad), /Expected positions to be an array/)
  assert.deepEqual(await readRow(blob, 0, { delimiter: '\t', unknownKey: 1 }), ['x', 'y'])

})


test('invalid positions name the expected shape', async () => {
  await assert.rejects(readRow(new Blob(['a\n']), Symbol()),
    { name: 'RangeError', message: /Invalid row Symbol\(\)/ })
})

test('read-only entry supports lazy indexed reads, validation and cancellation', async () => {
  const { openBlob, ReadTable, CsvSyntaxError, RowTooLargeError } = await import('lazy-csv/read')
  const blob = new Blob(['a\tb\r\n"c\nd"\te'])
  const table = openBlob(blob, { delimiter: '\t', strict: true, cacheBytes: 1 })
  assert.ok(table instanceof ReadTable)
  assert.equal(table.stats().reads, 0)
  assert.equal('replaceRow' in table, false)
  assert.equal('stream' in table, false)
  await assert.rejects(table.getRow(0, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  const row = await table.getRow(1)
  assert.deepEqual(row.cells, ['c\nd', 'e'])
  assert.ok(Object.isFrozen(row.id))
  assert.deepEqual(await Array.fromAsync(table.rows({ end: 1 })).then(rows => rows[0].cells), ['a', 'b'])
  assert.equal(await table.validate(), 2)
  await table.close()
  await assert.rejects(table.getRow(0), /Closed table/)

  const limited = new ReadTable(new BlobSource(blob), { maxRowBytes: 1 })
  await assert.rejects(limited.getRow(0), RowTooLargeError)
  await limited.close()
  const malformed = openBlob(new Blob(['"unfinished']), { strict: true })
  await assert.rejects(malformed.getRow(0), CsvSyntaxError)
  await malformed.close()
})

test('matching offsets and serials do not transfer edit rights between tables', async () => {
  const { openBlob: read, RowTooLargeError } = await import('lazy-csv/read')
  const blob = new Blob(['x'.repeat(65537), '\ny'])
  const options = { maxRowBytes: 1, cacheBytes: 4096 }
  const tables = [read(blob, options), openBlob(blob, options), openBlob(blob, options)]
  const [a, b, target] = tables
  const ids = []
  for (const t of tables) {
    await assert.rejects(t.rows().next(), error => {
      assert.ok(error instanceof RowTooLargeError)
      ids.push(error.id)
      return error.bytes === 65538
    })
    assert.deepEqual((await t.getRow(1)).cells, ['y'])
  }
  target.appendRow(['tail'])
  for (const id of [ids[0], ids[1], (await a.getRow(1)).id, (await b.getRow(1)).id, b.appendRow(['b'])]) {
    assert.throws(() => target.insertBefore(id, ['bad']), /Unknown/)
    assert.throws(() => target.replaceRow(id, ['bad']), /Unknown/)
    assert.throws(() => target.deleteRow(id), /Unknown/)
  }
  target.replaceRow(ids[2], ['small'])
  assert.deepEqual((await Array.fromAsync(target.rows())).map(r => r.cells), [['small'], ['y'], ['tail']])
  await Promise.all(tables.map(t => t.close()))
})

test('both entries drain queued work after interrupted validation and syntax failure', async () => {
  const { ReadTable, CsvSyntaxError } = await import('lazy-csv/read')
  for (const Table of [ReadTable, LazyTable]) {
    const data = encode('\uFEFFa\r\nb"')
    const gate = Promise.withResolvers(), started = Promise.withResolvers()
    let closed = 0
    const t = new Table({
      size: data.length,
      async read(p) {
        started.resolve()
        await gate.promise
        assert.equal(closed, 0)
        return data.subarray(p, p + 1)
      },
      async close() { closed++ }
    }, { strict: true, cacheBytes: 1 })
    const controller = new AbortController()
    const canceled = assert.rejects(t.validate({signal: controller.signal}), {name: 'AbortError'})
    await started.promise
    controller.abort()
    const failed = assert.rejects(t.validate(), CsvSyntaxError)
    const first = t.rows().next()
    const done = t.close()
    assert.equal(t.close(), done)
    assert.equal(t.stats().indexedRows, 0)
    gate.resolve()
    await Promise.all([canceled, failed, done])
    assert.deepEqual((await first).value.cells, ['a'])
    assert.equal(t.stats().indexedRows, 1)
    assert.equal(closed, 1)
    await assert.rejects(t.validate(), /Closed/)
  }
})

test('blocked getRow follows shifts and replacements while rows detects invalidation', async () => {
  for (const iterate of [false, true]) {
    const data = encode('a\nb\nc')
    const gate = Promise.withResolvers(), started = Promise.withResolvers()
    const t = new LazyTable({ size: data.length, async read(p) {
      if (p === 4) {
        started.resolve()
        await gate.promise
      }
      return data.subarray(p, p + 1)
    } }, { cacheBytes: 1 })
    const id = (await t.getRow(1)).id
    const pending = iterate ? t.rows({start: 2}).next() : t.getRow(2)
    await started.promise
    t.insertBefore(id, ['new'])
    t.replaceRow(id, ['updated'])
    gate.resolve()
    if (iterate) await assert.rejects(pending, /positions changed/)
    else assert.deepEqual(await pending, { id, cells: ['updated'] })
    assert.deepEqual((await t.getRow(3)).cells, ['c'])
    await t.close()
  }
})

test('read methods reject misplaced arguments before reading', async t => {
  const table = openBlob(new Blob(['x\ny']))
  t.after(() => table.close())
  for (const bad of [1, false, '1', [], null, () => {}, AbortSignal.abort()]) {
    await assert.rejects(table.rows(bad, 2).next(),
      { name: 'TypeError', message: /rows\(\{ start, end \}\)/ })
    for (const request of [table.getRow(0, bad), table.validate(bad)])
      await assert.rejects(request, { name: 'TypeError', message: /\{ signal \}/ })
  }
  await assert.rejects(table.rows(AbortSignal.abort()).next(), /\{ signal \}/)
  for (const signal of [null, false, {}, { aborted: true }, { throwIfAborted() {} }]) {
    const options = { signal }
    await assert.rejects(table.rows({ end: 0, signal }).next(), /AbortSignal/)
    await assert.rejects(table.validate(options), /AbortSignal/)
    await assert.rejects(table.getRow(0, options), /AbortSignal/)
  }
  assert.equal(table.stats().reads, 0)
})

test('empty row ranges respect cancellation on first pull without reading', async t => {
  const table = openBlob(new Blob(['x\ny']))
  t.after(() => table.close())
  const signal = AbortSignal.abort(Error('stop'))
  const range = { start: 1, end: 1, unknownKey: true }
  await assert.rejects(table.rows({ ...range, signal }).next(), error => error === signal.reason)
  assert.equal((await table.rows(range).next()).done, true)
  assert.equal(table.stats().reads, 0)
})

test('read methods diagnose a positional end or misplaced signal before I/O', async t => {
  const table = openBlob(new Blob(['x\ny']))
  t.after(() => table.close())
  for (const options of [undefined, {}, { start: 1 }]) {
    for (const end of [1, '2', ''])
      await assert.rejects(table.rows(options, end).next(),
        { name: 'TypeError', message: /rows\(\{ start, end \}\)/ })
  }
  const signal = new AbortController().signal
  for (const request of [
    table.rows({}, signal).next(), table.getRow(0, undefined, signal), table.validate({}, signal)
  ]) await assert.rejects(request, { name: 'TypeError', message: /\{ signal \}/ })
  assert.equal(table.stats().reads, 0)

  await assert.rejects(table.rows(undefined, undefined).next(), TypeError)
  assert.deepEqual((await table.rows(undefined).next()).value.cells, ['x'])
  assert.deepEqual((await table.getRow(1, {}, 7)).cells, ['y'])
  assert.equal(await table.validate({}, 'metadata'), 2)
})

test('both Blob entries explain the required input for file paths', async () => {
  const expected = { name: 'TypeError', message: /Blob/ }
  for (const entry of ['lazy-csv/read', 'lazy-csv/browser']) {
    const { openBlob, readRow, readRows } = await import(entry)
    assert.throws(() => openBlob('in.csv'), expected)
    await assert.rejects(readRow('in.csv', 0), expected)
    await assert.rejects(readRows('in.csv', [0]), expected)
  }
})

test('Blob one-shot reads stop during a later row and close the table', async t => {
  const { ReadTable } = await import('lazy-csv/read')
  const close = t.mock.method(ReadTable.prototype, 'close')
  const controller = new AbortController(), reason = Error('cancel second row')
  const slices = []
  class Input extends Blob {
    slice(start, end) {
      slices.push(start)
      if (start === 2) controller.abort(reason)
      return super.slice(start, end)
    }
  }
  const input = new Input(['a\nlong\nc'])
  await assert.rejects(readRows(input, [0, 1, 2], { signal: controller.signal, cacheBytes: 2 }),
    error => error === reason)
  assert.deepEqual(slices, [0, 2])
  assert.equal(close.mock.callCount(), 1)
})

test('read-only one-shot helpers close on success and failure', async t => {
  const { readRow, readRows, ReadTable } = await import('lazy-csv/read')
  const close = t.mock.method(ReadTable.prototype, 'close')
  const blob = new Blob(['a\tb\nc\td'])
  const options = { delimiter: '\t' }
  assert.deepEqual(await readRow(blob, 0, options), ['a', 'b'])
  assert.deepEqual(await readRows(blob, [1, 0, 1], options), [['c','d'], ['a','b'], ['c','d']])
  await assert.rejects(readRow(blob, 2), RangeError)
  await assert.rejects(readRows(blob, 1), TypeError)
  assert.equal(close.mock.callCount(), 4)
})

test('default mode reports unclosed quotes at the original byte EOF', async () => {
  const { readRow, CsvSyntaxError } = await import('lazy-csv/read')
  const blob = new Blob(['\uFEFFあ\n"foo'])
  await assert.rejects(readRow(blob, 1, { cacheBytes: 1 }), error =>
    error instanceof SyntaxError && error instanceof CsvSyntaxError &&
    error.code === 'UNCLOSED_QUOTE' && error.rowIndex === 1 && error.byteOffset === blob.size)
})

test('Blob readRows captures the entire request before reading the first row', async () => {
  for (const entry of ['lazy-csv/browser', 'lazy-csv/read']) {
    const { readRows } = await import(entry)
    const positions = [0,1]
    const rows = readRows(new Blob(['a\nb']), positions)
    positions.reverse()
    assert.deepEqual(await rows, [['a'],['b']])
  }
})

for (const reason of [null, undefined, 0, false, '', Error('read')]) {
  const source = {
    size: 2,
    async read(offset) {
      if (offset) throw reason
      return encode('a')
    }
  }
  test(`Node stream reports read rejection after data: ${String(reason)}`, async () => {
    const stream = new NodeTable(source, { cacheBytes: 1 }).stream()
    const events = []
    let failure
    stream.on('data', chunk => events.push(String(chunk)))
    stream.on('error', error => { failure = error; events.push('error') })
    stream.on('end', () => events.push('end'))
    await new Promise(resolve => stream.once('close', resolve))
    assert.deepEqual(events, ['a', 'error'])
    if (reason) assert.equal(failure, reason)
    else {
      assert.ok(failure instanceof Error)
      assert.equal(failure.cause, reason)
    }
  })
  test(`Web stream rejects after data: ${String(reason)}`, async () => {
    const reader = new LazyTable(source, { cacheBytes: 1 }).stream().getReader()
    assert.deepEqual((await reader.read()).value, encode('a'))
    await assert.rejects(reader.read(), error => error === reason)
  })
}

for (const mode of ['abort', 'destroy', 'cancel']) {
  test(`${mode} inside source.size prevents read`, async () => {
    let stop, reads = 0
    const Table = mode === 'cancel' ? LazyTable : NodeTable
    const table = new Table({
      get size() { stop?.(); return 1 },
      async read() { reads++; return encode('a') }
    })
    if (mode === 'abort') {
      const controller = new AbortController()
      stop = () => controller.abort()
      await assert.rejects(table.getRow(0, { signal: controller.signal }), { name: 'AbortError' })
    } else if (mode === 'destroy') {
      const stream = table.stream()
      stop = () => stream.destroy()
      await new Promise(resolve => stream.once('close', resolve).resume())
    } else {
      const reader = table.stream().getReader()
      let cancelled
      stop = () => { cancelled = reader.cancel() }
      assert.equal((await reader.read()).done, true)
      await cancelled
    }
    assert.equal(reads, 0)
  })
}

test('undoing insertions restores contiguous output and allows reusing anchors', async t => {
  const model = Array.from({ length: 10000 }, (_, i) => String(i))
  const csv = openBlob(new Blob([model.join('\n') + '\n']))
  t.after(() => csv.close())
  const chunks = async () => {
    const output = []
    for await (const chunk of csv.stream()) output.push(chunk)
    assert.equal(Buffer.concat(output).toString(), model.join('\n') + '\n')
    return output.length
  }
  assert.equal(await chunks(), 1)
  const anchors = []
  for await (const row of csv.rows()) anchors.push(row.id)
  const ids = anchors.map(id => csv.insertBefore(id, ['temp']))
  // Visit every key in a different order to exercise internal AVL deletions.
  for (let i = 0; i < ids.length; i++) csv.deleteRow(ids[i * 7919 % ids.length])
  assert.equal(await chunks(), 1)
  csv.replaceRow(anchors[7], ['changed'])
  model[7] = 'changed'
  for (const i of [7, 3]) {
    const id = csv.insertBefore(anchors[i], ['temp'])
    if (i === 3) {
      csv.deleteRow(anchors[i])
      model.splice(i, 1)
    }
    csv.deleteRow(id)
  }
  csv.insertBefore(anchors[7], ['new'])
  model.splice(6, 0, 'new')
  for (let i = 0; i < 10; i++) assert.deepEqual((await csv.getRow(i)).cells, [model[i]])
  await chunks()
})

test('close releases Blob and edits and retains statistics', async () => {
  const table = openBlob(new Blob(['original']))
  const { id } = await table.getRow(0)
  table.replaceRow(id, ['changed'])
  table.appendRow(['added'])
  const stats = table.stats()
  await table.close()
  assert.equal(table.reader.source, undefined)
  assert.equal(table.edits, undefined)
  assert.deepEqual(table.stats(), stats)
  await assert.rejects(table.getRow(0), /Closed table/)
  assert.throws(() => table.deleteRow(id), /Closed table/)
})

test('escaped quotes spanning multiple batches preserve Unicode and loose suffixes', async t => {
  const value = '京"😀"'.repeat(8192)
  const table = openBlob(new Blob(['"', value.replaceAll('"', '""'), '"tail,next']))
  t.after(() => table.close())
  assert.deepEqual((await table.getRow(0)).cells, [value + 'tail', 'next'])
})

test('sequential reads retain the next 1 MiB block across split rows', async t => {
  const block = 2 ** 20
  const cell = 'x'.repeat(2999)
  const input = new Blob([(cell + '\n').repeat(1100)])
  const table = openBlob(input, { cacheBytes: block })
  t.after(() => table.close())
  for (let i = 0; i < 1100; i++)
    assert.equal((await table.getRow(i)).cells[0], cell)
  assert.ok(table.stats().bytesRead <= input.size + 3 * 3000)
})

test('insertBefore checks a deleted anchor once and leaves the tail unchanged', async () => {
  const table = openBlob(new Blob(['a']))
  const id = (await table.getRow(0)).id
  table.deleteRow(id)
  let checks = 0
  const anchor = new Proxy(id, { has: (_, key) => key === 'added' && ++checks === 2 })
  assert.throws(() => table.insertBefore(anchor, ['x']), /Unknown/)
  assert.equal(checks, 1)
  assert.equal(await new Response(table.stream()).text(), '')
  await table.close()
})

test('appendRow rejects invalid array lengths before copying', async () => {
  const table = openBlob(new Blob())
  for (const length of ['0', -1, 0.5, NaN, 2 ** 53]) {
    const cells = new Proxy([], { get: (_, key) => key === 'length' ? length : undefined })
    assert.throws(() => table.appendRow(cells), TypeError)
  }
  await table.close()
})

test('readRows uses indexed positions even with an overridden iterator', async () => {
  const positions = [-1]
  positions[Symbol.iterator] = function* () { yield 0 }
  await assert.rejects(readRows(new Blob(['a']), positions), RangeError)
})

test('an aborted signal with a no-op method still cancels reads', async () => {
  const signal = { aborted: true, throwIfAborted() {} }
  await assert.rejects(readRow(new Blob(['a']), 0, { signal }), { name: 'AbortError' })
})

test('BlobSource rejects invalid byte ranges', async () => {
  const source = new BlobSource(new Blob(['abc']))
  for (const value of ['1', NaN, -1, 0.5, 2 ** 53]) {
    await assert.rejects(source.read(value, 1), RangeError)
    await assert.rejects(source.read(0, value), RangeError)
  }
  await assert.rejects(source.read(0, 0), RangeError)
})
