import test from 'node:test'
import assert from 'node:assert/strict'
import { buffer } from 'node:stream/consumers'
import { once } from 'node:events'
import { LazyTable, openCsv, RowTooLargeError, CsvSyntaxError } from 'lazy-csv'
const text = async stream => (await buffer(stream)).toString()

function table(s, block=3, stride=4, hot=0) {
  const bytes=Buffer.from(s)
  return new LazyTable({
    size: bytes.length,
    async read(p,n) { return bytes.subarray(p,p+Math.min(n,5)) }
  },{cacheBytes:block,indexBudgetBytes:24*(hot+Math.ceil(bytes.length/stride)+1),recentRows:hot})
}

test('setEncoding on a Readable alias switches the original stream to text', async t => {
  const csv = table('東京', 1)
  t.after(() => csv.close())
  const bytes = csv.stream()
  const readable = bytes
  readable.setEncoding('utf8')
  const chunks = await Array.fromAsync(bytes)
  assert.ok(chunks.every(chunk => typeof chunk === 'string'))
  assert.equal(chunks.join(''), '東京')
  assert.ok((await Array.fromAsync(csv.stream())).every(chunk => chunk instanceof Uint8Array))
})

test('destroy and cancel stop short-read retries and further blocks of a split BOM', async t => {
  for (const entry of ['lazy-csv', 'lazy-csv/browser']) {
    const { LazyTable } = await import(entry)
    for (const [strict, cacheBytes] of [[false, 8], [true, 8], [true, 1]]) {
      const input = Buffer.from('\uFEFFa\nb\nc\n')
      const started = Promise.withResolvers(), release = Promise.withResolvers()
      let calls = 0
      const csv = new LazyTable({
        size: input.length,
        async read(p) {
          calls++
          started.resolve()
          await release.promise
          return input.subarray(p, p + 1)
        }
      }, { strict, cacheBytes })
      t.after(() => csv.close())
      if (strict) csv.appendRow(['x'])
      const stream = csv.stream()
      const reader = stream.getReader?.()
      const pending = reader?.read()
      if (!reader) stream.resume()
      await started.promise
      const stopped = reader ? reader.cancel() : once(stream, 'close')
      if (!reader) stream.destroy()
      release.resolve()
      await stopped
      if (reader) assert.equal((await pending).done, true)
      assert.equal(calls, 1)
      assert.deepEqual((await csv.getRow(1)).cells, ['b'])
      assert.equal(await text(csv.stream()), input.toString() + (strict ? 'x\n' : ''))
    }
  }
})

const csv='\uFEFF"京😀","x""y\r\nz",\r\n\nA,"B,C"\n"終"'
test('restart across all byte boundaries and short reads',async()=>{
  const expected=[['京😀','x"y\r\nz',''],[''],['A','B,C'],['終']]
  // This fixture fits within the minimum 64-byte index stride.
  for(let block=1;block<=12;block++) {
    const t=table(csv,block)
    await assert.rejects(t.getRow(4),RangeError)
    for(const n of [3,0,1,2]) assert.deepEqual((await t.getRow(n)).cells,expected[n])
    assert.equal(await text(t.stream()),csv)
  }
})

test('stable handles, snapshot, BOM and mixed terminators',async()=>{
  const t=table(csv,1,2,2)
  const a=await t.getRow(0)
  assert.ok(t.stats().indexedBytes<Buffer.byteLength(csv))
  const x=t.insertBefore(a.id,['x'])
  t.insertBefore(x,['y'])
  t.replaceRow(a.id,['a"b','c,d'])
  const snapshot=t.stream()
  const last=await t.getRow(5)
  t.replaceRow(last.id,[''])
  t.deleteRow(x)
  t.deleteRow((await t.getRow(2)).id)
  assert.throws(()=>t.deleteRow(x))
  assert.deepEqual((await t.getRow(1)).cells,['a"b','c,d'])
  assert.equal(await text(snapshot),'\uFEFFy\r\nx\r\n"a""b","c,d"\r\n\nA,"B,C"\n"終"')
  assert.equal(await text(t.stream()),'\uFEFFy\r\n"a""b","c,d"\r\nA,"B,C"\n""')
})

test('row keys distinguish original offsets from added serials across position changes', async t => {
  const csv = table('\nX')
  t.after(() => csv.close())
  const original = (await csv.getRow(1)).id
  const added = csv.appendRow(['Y'])
  assert.equal(original.start, added.added)
  const rowKey = id => 'added' in id ? 'added:' + id.added : 'original:' + id.start
  const labels = new Map([[rowKey(original), 'X'], [rowKey(added), 'Y']])
  await csv.deleteRowAt(0)
  assert.equal(labels.get(rowKey((await csv.getRow(0)).id)), 'X')
  assert.equal(labels.get(rowKey((await csv.getRow(1)).id)), 'Y')
})

test('differential edits against array',async()=>{
  const rows=Array.from({length:100},(_,i)=>String(i))
  const t=table(rows.join('\n')+'\n',17,31,9)
  let seed=7
  for(let i=0;i<500;i++) {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0
    const n=seed%rows.length
    const {id,cells}=await t.getRow(n)
    assert.deepEqual(cells,[rows[n]])
    const s='r'+i
    if(i%3===0) {t.insertBefore(id,[s]);rows.splice(n,0,s)}
    if(i%3===1) {t.replaceRow(id,[s]);rows[n]=s}
    if(i%3===2) {t.deleteRow(id);rows.splice(n,1)}
    if(i%50===49) assert.equal(await text(t.stream()),rows.join('\n')+'\n')
  }
})

test('edge cases and concurrent requests',async()=>{
  await assert.rejects(table('').getRow(0),RangeError)
  await assert.rejects(table('"bad').getRow(0),SyntaxError)
  const t=table('1\n2\n')
  const [a,b]=await Promise.all([t.getRow(1),t.getRow(0)])
  assert.deepEqual([a.cells,b.cells],[['2'],['1']])
  assert.throws(()=>table('x').deleteRow(a.id))
  await assert.rejects(t.getRow(2),RangeError)
  await t.close()
  await assert.rejects(t.getRow(0))
})

test('bare quotes, whitespace, escaped quotes and restart at every byte of a field',async()=>{
  const simple=table('name,size\npipe,12"\nnext,3\n',1)
  assert.deepEqual((await simple.getRow(1)).cells,['pipe','12"'])
  assert.deepEqual((await simple.getRow(2)).cells,['next','3'])
  const sample='12", "inch,\t"tab,"京😀""x\r\ny" suffix,"A,B",x"z\r\n'
  const expected=['12"',' "inch','\t"tab','京😀"x\r\ny suffix','A,B','x"z']
  // Move the checkpoint at 64 through each byte, including CRLF and UTF-8.
  for(let split=0;split<Buffer.byteLength(sample);split++) {
    const input='p'.repeat(63-split)+'\n'+sample+'next,3'
    for (const block of [1,3,8,64,127]) {
      const t=table(input,block)
      assert.equal(t.stats().stride,64)
      assert.deepEqual((await t.getRow(2)).cells,['next','3'])
      assert.deepEqual((await t.getRow(1)).cells,expected)
      assert.equal(await text(t.stream()),input)
    }
  }
  const t=table('\uFEFF"a,b\nx",12"\n',1)
  assert.deepEqual((await t.getRow(0)).cells,['a,b\nx','12"'])
})

test('lazy append, snapshots and original termination policy',async()=>{
  for(const [input,base,sep,end] of [
    ['',0,'',''],['\uFEFF',0,'',''],['x',1,'\n',''],['x\n',1,'','\n'],
    ['x\r\n',1,'','\r\n'],['x\r\ny',2,'\n','']
  ]) {
    const t=table(input,1)
    const a=t.appendRow(['one'])
    const b=t.appendRow(['two'])
    const snap=t.stream()
    const c=t.insertBefore(b,['a,b'])
    t.replaceRow(a,['first'])
    t.deleteRow(b)
    assert.throws(()=>t.replaceRow(b,['gone']))
    assert.equal(t.stats().bytesRead,0)
    assert.equal(await text(snap),input+sep+'one'+(end||'\n')+'two'+end)
    const out=await text(t.stream())
    assert.equal(out,input+sep+'first'+(end||'\n')+'"a,b"'+end)
    assert.equal(t.stats().indexedBytes,0)
    assert.equal((await t.getRow(base+1)).id,c)
    assert.equal((await t.getRow(base)).id,a)
    await assert.rejects(t.getRow(base+2),RangeError)
    assert.deepEqual((await table(out).getRow(base+1)).cells,['a,b'])
    t.deleteRow(a)
    t.deleteRow(c)
    assert.equal(await text(t.stream()),input)
  }
})

test('append after deletes, inserts, replacements and delayed EOF discovery',async()=>{
  const t=table('a\nb\nc',1)
  const a=(await t.getRow(0)).id
  const z=t.appendRow(['z'])
  t.insertBefore(a,['start'])
  t.deleteRow(a)
  const b=(await t.getRow(1)).id
  t.replaceRow(b,['middle'])
  const c=(await t.getRow(2)).id
  t.deleteRow(c)
  assert.equal((await t.getRow(2)).id,z)
  assert.equal(await text(t.stream()),'start\nmiddle\nz')
  const single=table('only')
  single.deleteRow((await single.getRow(0)).id)
  single.appendRow(['x'])
  assert.equal(await text(single.stream()),'x')
})

test('index storage uses actual number of checkpoints and bounded recent slots',()=>{
  for(const [size,bytes] of [[0,0],[1,17],[26,17],[64,17],[65,34],[4096,1088]]) {
    const t=new LazyTable({size,read:async()=>assert.fail()})
    assert.equal(t.stats().indexBytes,bytes)
  }
  assert.equal(table('x',1,1,100).stats().indexBytes,41)
  const small=new LazyTable({size:1000000,read:async()=>assert.fail()},
    {indexBudgetBytes:73,recentRows:2})
  assert.equal(small.stats().indexBytes,65)
})

test('many reverse-order replacements and consecutive deletions preserve positions',async()=>{
  const t=table('a\n'.repeat(3000),512)
  const ids=[]
  for(let n=0;n<3000;n++) ids.push((await t.getRow(n)).id)
  for(let n=2999;n>=0;n--) t.replaceRow(ids[n],[String(n)])
  for(let n=500;n<1000;n++) t.deleteRow(ids[n])
  t.insertBefore(ids[1000],['new'])
  assert.deepEqual((await t.getRow(500)).cells,['new'])
  assert.deepEqual((await t.getRow(501)).cells,['1000'])
  const expected=Array.from({length:3000},(_,i)=>String(i))
  expected.splice(500,500,'new')
  assert.equal(await text(t.stream()),expected.join('\n')+'\n')
})

test('appending preserves a bare CR and leading cell BOM as data',async()=>{
  const t=table('value\r')
  t.appendRow(['next'])
  const out=table(await text(t.stream()))
  assert.deepEqual((await out.getRow(0)).cells,['value\r'])
  const e=table('')
  e.appendRow(['\uFEFFdata'])
  assert.deepEqual((await table(await text(e.stream())).getRow(0)).cells,['\uFEFFdata'])
})

test('full scan and edited stream validate the last record across checkpoints',async()=>{
  const n=16384
  const row='東京,"a""b\nx",'+ 'z'.repeat(46)+'\r\n'
  const input=Buffer.from(row.repeat(n))
  const t=new LazyTable({size:input.length,read:async(p,l)=>input.subarray(p,p+l)},
    {indexBudgetBytes:2400,cacheBytes:4096})
  const last=await t.getRow(n-1)
  assert.equal(last.id.end,input.length)
  assert.equal(t.stats().indexedRows,n)
  assert.equal(t.stats().bytesRead,input.length)
  t.replaceRow(last.id,['Tokyo','42'])
  const output=await buffer(t.stream())
  assert.deepEqual(output,Buffer.concat([input.subarray(0,-64),Buffer.from('Tokyo,42\r\n')]))
  assert.equal(t.stats().bytesRead,2*input.length)
})

test('package metadata, license and translated examples agree',async()=>{
  const {readFile}=await import('node:fs/promises')
  const read=name=>readFile(new URL(name,import.meta.url),'utf8')
  const pkg=JSON.parse(await read('package.json'))
  assert.equal(pkg.license,'MIT')
  assert.match(await read('LICENSE'),/Copyright \(c\) 2026 clipass/)
  assert.equal(pkg.scripts.prepare,'npm run build')
  const examples=await Promise.all(['README.md','README.ja.md'].map(async name=>
    (await read(name)).split("```js").slice(1).map(block => block.split("```")[0])))
  assert.deepEqual(examples[0],examples[1])
  assert.match(examples[0][0],/await readRow\(/)
  assert.match(examples[0][0],/await readRows\(/)
  assert.match(examples[0][1],/delimiter: '\\t'/)
  assert.match(examples[0][2],/await table.replaceRowAt/)
  assert.match(examples[0][2],/appendRow/)
})

test('public entry points resolve to matching JS and declarations in dist', async () => {
  const pkg = JSON.parse(await readFile(new URL('package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.files.includes('dist'))
  assert.ok(pkg.files.includes('examples'))
  const common = ['readRow', 'readRows', 'CsvSyntaxError', 'RowTooLargeError']
  const entries = {
    '.': ['openCsv', 'withCsv', 'LazyTable'],
    './browser': ['openBlob', 'LazyTable', 'BlobSource'],
    './read': ['openBlob', 'ReadTable']
  }
  assert.deepEqual(Object.keys(pkg.exports).sort(), Object.keys(entries).sort())
  for (const [key, names] of Object.entries(entries)) {
    const specifier = pkg.name + key.slice(1)
    const target = pkg.exports[key]
    assert.match(target.import, /^\.\/dist\/\w+\.js$/)
    assert.equal(target.types, target.import.replace(/\.js$/, '.d.ts'))
    assert.ok((await readFile(new URL(target.types, import.meta.url))).length)
    assert.equal(import.meta.resolve(specifier), new URL(target.import, import.meta.url).href)
    assert.deepEqual(Object.keys(await import(specifier)).sort(), [...common, ...names].sort())
  }
})

test('Node stream operators retain bytes and await an async reducer', async () => {
  const t = table('東京,1\nOsaka,2\n', 2)
  try {
    const chunks = await t.stream().filter(chunk => chunk.length > 0).take(1).toArray()
    assert.equal(chunks.length, 1)
    assert.ok(chunks[0] instanceof Uint8Array)
    const size = await t.stream().reduce(async (total, chunk) => total + chunk.byteLength, 0)
    assert.equal(size, Buffer.byteLength('東京,1\nOsaka,2\n'))
  } finally {
    await t.close()
  }
})

test('inserted IDs survive sibling shifts and deletion of the original anchor', async () => {
  const t = table('a\nb')
  const { id } = await t.getRow(1)
  const first = t.insertBefore(id, ['first'])
  const last = t.insertBefore(id, ['last'])
  const snapshot = t.stream()
  t.deleteRow(id)
  t.insertBefore(last, ['middle'])
  t.deleteRow(first)
  t.replaceRow(last, ['updated'])
  assert.equal((await t.getRow(2)).id, last)
  assert.equal(await text(snapshot), 'a\nfirst\nlast\nb')
  assert.equal(await text(t.stream()), 'a\nmiddle\nupdated\n')
  t.deleteRow(last)
  assert.throws(() => t.replaceRow(last, ['stale']), /deleted/)
  assert.equal(await text(t.stream()), 'a\nmiddle\n')
  await t.close()
})

test('strict indexed seeks resume inside quoted UTF-8 and between CR and LF', async()=>{
  for (const cell of ['x'.repeat(62)+'😀', 'x'.repeat(61)]) {
    const bytes=Buffer.from('"'+cell+'"\r\nlast')
    const t=new LazyTable({size:bytes.length,async read(i,n){return bytes.subarray(i,i+n)}},
      {strict:true,indexBudgetBytes:48})
    await t.getRow(1)
    assert.deepEqual((await t.getRow(0)).cells,[cell])
    await t.close()
  }
})

test('openCsv rejects directories and missing paths at open time', async () => {
  await assert.rejects(openCsv('.'), { code: 'EISDIR' })
  await assert.rejects(openCsv('missing-r16.csv'), { code: 'ENOENT' })
})

test('invalid cells and row IDs leave edits untouched', async () => {
  const t = table('a\nb\n'), other = table('a\n')
  const { id } = await t.getRow(0)
  const removed = t.appendRow(['x'])
  t.deleteRow(removed)
  const deleted = (await t.getRow(1)).id
  t.deleteRow(deleted)
  for (const bad of [null, 0, {}, { ...id }, removed, deleted, (await other.getRow(0)).id, other.appendRow(['x'])]) {
    for (const op of ['replaceRow', 'insertBefore', 'deleteRow'])
      assert.throws(() => t[op](bad, ['y']), Error)
  }
  for (const edit of [c => t.replaceRow(id, c), c => t.insertBefore(id, c), c => t.appendRow(c)]) {
    const cells = ['a', 42]
    Object.defineProperty(cells, 0, { get() { this.length = 1; return 'a' } })
    for (const bad of [cells, [], [2], new Array(2), null, 'abc'])
      assert.throws(() => edit(bad), TypeError)
  }
  assert.equal(await text(t.stream()), 'a\n')
  await other.close()
  await t.close()
})

test('ID edits suggest their positional equivalents and cells need an explicit replacement', async t => {
  const { openBlob } = await import('lazy-csv/browser')
  for (const csv of [table('a\nb'), openBlob(new Blob(['a\nb']))]) {
    t.after(() => csv.close())
    for (const method of ['deleteRow', 'replaceRow', 'insertBefore']) {
      for (const n of [0, 1]) {
        assert.throws(() => csv[method](n, ['x']),
          { name: 'TypeError', message: new RegExp(`row ID.*${method}At`, 'i') })
      }
    }
    const { id, cells } = await csv.getRow(0)
    cells[0] = 'edited'
    assert.deepEqual(await Array.fromAsync(csv.rows({ limit: 1 }), row => row.cells), [['a'], ['b']])
    csv.replaceRow(id, cells)
    cells[0] = 'changed again'
    assert.deepEqual((await csv.getRow(0)).cells, ['edited'])
  }
})

test('rows rejects extra arguments and all three entries diagnose misplaced signals before reading', async t => {
  const data = 'a\nb\nc'
  const blob = new Blob([data])
  for (const csv of [table(data), (await import('lazy-csv/browser')).openBlob(blob),
    (await import('lazy-csv/read')).openBlob(blob)]) {
    t.after(() => csv.close())
    const signal = AbortSignal.abort()
    for (const extra of [{ signal }, signal, {}, null, false, undefined]) {
      const it = csv.rows({ start: 1, end: 3 }, extra)
      await assert.rejects(it.next(), { name: 'TypeError', message: /rows\(.*signal/ })
    }
    await assert.rejects(csv.rows({ end: 0 }, undefined, { signal }).next(), TypeError)
    await assert.rejects(csv.rows({ end: 0 }).next({ signal }), /rows\(\{ signal \}\)/)
    const hint = { name: 'TypeError', message: /\{ signal \}/ }
    for (const extra of [signal, { signal }, { signal: null }, new AbortController().signal]) {
      await assert.rejects(csv.getRow(0, {}, extra), hint)
      await assert.rejects(csv.validate({}, extra), hint)
      await assert.rejects(csv.getRow(0, undefined, 7, extra), hint)
      await assert.rejects(csv.validate({}, 'metadata', extra), hint)
      const it = csv.rows()
      await assert.rejects(it.next(extra), { name: 'TypeError', message: /rows\(\{ signal \}\)/ })
      assert.equal((await it.next()).done, true)
    }
    assert.equal(csv.stats().reads, 0)
  }
})

test('rows next preserves generator control flow and queues misplaced signals', async t => {
  const csv = table('a\nb\nc', 1)
  t.after(() => csv.close())
  const it = csv.rows()
  assert.equal(it[Symbol.asyncIterator](), it)
  const first = it.next(undefined)
  const second = it.next({ metadata: true })
  const invalid = assert.rejects(it[Symbol.asyncIterator]().next({ signal: AbortSignal.abort() }),
    { name: 'TypeError', message: /rows\(\{ signal \}\)/ })
  const after = it.next()
  assert.deepEqual((await first).value.cells, ['a'])
  assert.deepEqual((await second).value.cells, ['b'])
  await invalid
  assert.equal((await after).done, true)
  assert.equal(csv.stats().indexedRows, 2)

  const early = csv.rows()
  const numeric = csv.rows()
  await assert.rejects(numeric.next(1), TypeError)
  assert.equal((await numeric.next()).done, true)
  await early.next()
  assert.deepEqual(await early.return('stop'), { done: true, value: 'stop' })
  assert.equal((await early.next()).done, true)
  const failure = Error('stop')
  await assert.rejects(csv.rows().throw(failure), error => error === failure)
  const live = csv.rows({ end: 1 })
  const { id } = (await live.next()).value
  csv.replaceRow(id, ['changed'])
  assert.equal((await live.next()).done, true)
})

test('rows captures bounds and the live signal before the first pull', async t => {
  const csv = table('a\nb\nc\nd')
  t.after(() => csv.close())
  const controller = new AbortController()
  const range = { start: 0, end: 2, get unknownKey() { throw Error('unused') } }
  const first = csv.rows(range)
  range.start = 2
  range.end = 4
  const second = csv.rows(range)
  range.signal = controller.signal
  const pending = csv.rows(range)
  range.signal = undefined
  controller.abort(Error('cancel before next'))
  await assert.rejects(pending.next(), error => error === controller.signal.reason)
  assert.equal(csv.stats().reads, 0)
  assert.deepEqual(await Array.fromAsync(first, row => row.cells[0]), ['a', 'b'])
  assert.deepEqual(await Array.fromAsync(second, row => row.cells[0]), ['c', 'd'])
})

test('rows reads options at call time and reports a getter failure on first pull', async t => {
  const csv = table('a\nb')
  t.after(() => csv.close())
  const failure = Error('range unavailable')
  let calls = 0
  const it = csv.rows({ get start() { calls++; throw failure } })
  assert.equal(calls, 1)
  await assert.rejects(it.next(), error => error === failure)
  assert.equal(csv.stats().reads, 0)
})

test('invalid bounds, abort and repeated close', async () => {
  const t = table('a\nb\n', 1)
  for (const n of [-1, .1, NaN, Infinity, '1']) {
    await assert.rejects(t.getRow(n), RangeError)
    for (const key of ['start', 'end'])
      await assert.rejects(t.rows({ [key]: n }).next(), RangeError)
  }
  await assert.rejects(t.getRow(Number.MAX_SAFE_INTEGER), RangeError)
  const signal = AbortSignal.abort()
  await assert.rejects(t.rows({ signal }).next(), { name: 'AbortError' })
  await assert.rejects(t.validate({ signal }), { name: 'AbortError' })
  const ac = new AbortController(), it = t.rows({ signal: ac.signal })
  const { id } = (await it.next()).value
  const output = text(t.stream())
  ac.abort()
  await assert.rejects(it.next(), { name: 'AbortError' })
  assert.equal(await output, 'a\nb\n')
  assert.equal(await t.validate(), 2)
  await Promise.all([t.close(), t.close()])
  for (const f of [() => t.appendRow(['x']), () => t.replaceRow(id, ['x']), () => t.deleteRow(id),
    () => t.insertBefore(id, ['x']), () => t.stream()]) assert.throws(f, /Closed/)
  await assert.rejects(t.getRow(0), /Closed/)
  await assert.rejects(t.rows().next(), /Closed/)
  await assert.rejects(t.validate(), /Closed/)
})

test('tiny and maximum safe budgets on a small source', async () => {
  const bytes = Buffer.from('a\nb\n'), max = Number.MAX_SAFE_INTEGER
  const source = { size: 4, async read(p, n) { return bytes.subarray(p, p+n) } }
  for (const key of ['cacheBytes', 'indexBudgetBytes', 'recentRows', 'maxRowBytes']) {
    for (const n of [-1, 0, 1, max]) {
      const make = () => new LazyTable(source, { [key]: n })
      if (n < 0 || (key === 'cacheBytes' && !n) || (key === 'indexBudgetBytes' && n < 24)
        || (key === 'recentRows' && n === max)) {
        assert.throws(make, RangeError)
        continue
      }
      const t = make()
      assert.ok(t.stats().indexBytes <= 41)
      if (key === 'maxRowBytes' && n < 2) {
        await assert.rejects(t.getRow(0), e => {
          assert.ok(e instanceof RowTooLargeError)
          assert.equal(e.bytes, 2)
          assert.equal(e.limit, n)
          t.replaceRow(e.id, ['ok'])
          return true
        })
        assert.deepEqual((await t.getRow(0)).cells, ['ok'])
      } else assert.deepEqual((await t.getRow(1)).cells, ['b'])
      await t.close()
    }
  }
})

test('strict errors across checkpoint 64 with one-byte reads', async () => {
  for (const [suffix, code, offset] of [['x"', 'BARE_QUOTE', 64], ['\rx', 'BARE_CR', 63],
    ['""x', 'AFTER_QUOTE', 65], ['"x', 'UNCLOSED_QUOTE', 65], [[0xe2], 'INVALID_UTF8', 64]]) {
    const bytes = Buffer.concat([Buffer.from('\uFEFF' + 'a'.repeat(59) + '\n'), Buffer.from(suffix)])
    const t = new LazyTable({ size: bytes.length, async read(p, n) { return bytes.subarray(p, p+n) } },
      { strict: true, cacheBytes: 1, indexBudgetBytes: 48 })
    await t.getRow(0)
    for (const run of [() => t.validate(), () => t.getRow(1), () => text(t.stream())])
      await assert.rejects(run(), e => e instanceof CsvSyntaxError && e.code === code &&
        e.rowIndex === 1 && e.byteOffset === offset)
    await t.close()
  }
})

test('quoted runs resume across checkpoints and decode escaped quotes after a seek', async () => {
  const field = 'a'.repeat(62) + '"\n京' + 'b'.repeat(130) + '"'
  const bytes = Buffer.from('0\n"' + field.replaceAll('"', '""') + '",tail\r\n2\n')
  const t = new LazyTable({
    size: bytes.length,
    async read(p,n) { return bytes.subarray(p,p+n) }
  }, { strict: true, cacheBytes: 65 })
  assert.equal(await t.validate(), 3)
  assert.deepEqual((await t.getRow(1)).cells, [field, 'tail'])
  await t.close()
})

test('deletions only need the original line ending when inserting before them', async () => {
  const t = table('a\r\nb\r\nc\r\nd')
  const ids = []
  for (let i = 0; i < 4; i++) ids.push((await t.getRow(i)).id)
  t.insertBefore(ids[1], ['new'])
  for (const i of [0, 1, 3]) t.deleteRow(ids[i])
  t.appendRow(['last'])
  assert.equal(await text(t.stream()), 'new\r\nc\r\nlast')
  await t.close()
})

test('word scans preserve field starts, record boundaries and strict error offsets', async () => {
  const prefix = ('a'.repeat(63)+'\n').repeat(63)
  const t = table(prefix+'b'.repeat(63)+',"x\ny"\nlast',4096,64)
  assert.deepEqual((await t.getRow(64)).cells,['last'])
  assert.deepEqual((await t.getRow(63)).cells,['b'.repeat(63),'x\ny'])
  assert.deepEqual((await t.getRow(31)).cells,['a'.repeat(63)])
  await t.close()

  for (let lane=0;lane<4;lane++) {
    const bytes = Buffer.from('abc;"x\ny"\r\n'+'z'.repeat(4085+lane)+'!'.repeat(4096))
    bytes[4096+lane] = 0xff
    const strict = new LazyTable({size:bytes.length,async read(p,n){return bytes.subarray(p,p+n)}},
      {delimiter:';',strict:true})
    await assert.rejects(strict.validate(),{code:'INVALID_UTF8',rowIndex:1,byteOffset:4096+lane})
    await strict.close()
  }
})

test('first insertions stay local to their replacement groups and tables', async () => {
  const a = table('a\nb\n'), b = table('c\n')
  const first = (await a.getRow(0)).id, second = (await a.getRow(1)).id
  a.replaceRow(first, ['A'])
  a.replaceRow(second, ['B'])
  b.replaceRow((await b.getRow(0)).id, ['C'])
  const x = a.insertBefore(first, ['x'])
  a.insertBefore(second, ['y'])
  assert.equal(await text(a.stream()), 'x\nA\ny\nB\n')
  a.deleteRow(x)
  assert.equal(await text(a.stream()), 'A\ny\nB\n')
  assert.equal(await text(b.stream()), 'C\n')
  await a.close()
  await b.close()
})

import { withCsv } from 'lazy-csv'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('withCsv diagnoses a misplaced or missing callback before opening the path', async () => {
  const expected = { name: 'TypeError', message: /withCsv\(path, callback, options\?\)/ }
  await assert.rejects(withCsv(import.meta.filename, { strict: true }, () => {}), expected)
  await assert.rejects(withCsv('.'), expected)
})

test('withCsv awaits a thenable before closing and returns its resolved value', async () => {
  let opened
  const result = await withCsv(import.meta.filename, table => {
    opened = table
    return { then(resolve, reject) { table.getRow(0).then(resolve, reject) } }
  })
  assert.equal(result.id.index, 0)
  await assert.rejects(opened.getRow(0), /Closed/)
})

test('withCsv forwards options, waits for save and closes on success and failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in'), out = join(dir, 'out')
  await writeFile(src, 'a;b\n')
  let current
  const result = await withCsv(src, async table => {
    current = table
    const row = await table.getRow(0)
    table.replaceRow(row.id, ['x;y', 'z'])
    const saving = table.save(out)
    table.appendRow(['later'])
    await saving
    return row.cells
  }, { delimiter: ';' })
  assert.deepEqual(result, ['a','b'])
  assert.equal(await readFile(out, 'utf8'), '"x;y";z\n')
  assert.throws(() => current.stream(), /Closed/)
  for (const path of [src, out]) {
    await assert.rejects(withCsv(src, table => {
      current = table
      return table.save(path)
    }), { code: 'EEXIST' })
    await assert.rejects(current.save(path), /Closed/)
  }
  assert.equal(await readFile(src, 'utf8'), 'a;b\n')
  assert.equal(await readFile(out, 'utf8'), '"x;y";z\n')
  await assert.rejects(withCsv(src, table => {
    current = table
    throw Error('stop')
  }), /stop/)
  assert.throws(() => current.stream(), /Closed/)
  assert.deepEqual((await readdir(dir)).sort(), ['in','out'])
})

test('withCsv preserves single failures and reports callback then close when both fail', async () => {
  const path = import.meta.filename
  const failure = Object.freeze(new CsvSyntaxError('BARE_QUOTE', 0, 1))
  const closing = Object.freeze(Error('close failed'))
  const fail = () => { throw failure }
  let calls = 0
  function withFailedClose(run) {
    return withCsv(path, table => {
      const close = table.close.bind(table)
      table.close = async () => {
        calls++
        await close()
        throw closing
      }
      return run(table)
    })
  }

  await assert.rejects(withCsv(path, fail), error => error === failure)
  await assert.rejects(withFailedClose(() => 42), error => error === closing)
  for (const [run, reason] of [
    [fail, failure],
    [() => Promise.reject(undefined), undefined]
  ]) {
    await assert.rejects(withFailedClose(run), error => {
      assert.ok(error instanceof AggregateError)
      assert.equal(error.errors.length, 2)
      assert.equal(error.errors[0], reason)
      assert.equal(error.errors[1], closing)
      assert.equal(error.cause, reason)
      return true
    })
  }
  assert.equal(calls, 3)
})

test('save cleans up after a partial read failure and supports empty output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'out')
  const broken = new LazyTable({ size: 200000, async read(p,n) {
    if (p) throw Error('broken source')
    return Buffer.alloc(n, 65)
  }})
  await assert.rejects(broken.save(path), /broken source/)
  await broken.close()
  assert.deepEqual(await readdir(dir), [])
  const empty = table('')
  await empty.save(path)
  assert.equal(await readFile(path, 'utf8'), '')
  await empty.close()
})

import { link, mkdir, symlink } from 'node:fs/promises'
import { relative } from 'node:path'

test('save refuses aliases and invalid destinations without leaving staging files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in'), sub = join(dir, 'sub')
  await mkdir(sub)
  await writeFile(src, 'original')
  await link(src, join(dir, 'hard'))
  const aliases = [src, dir + '/./in', sub + '/../in', join(dir, 'hard'), sub]
  if (process.platform !== 'win32') {
    await symlink(src, join(dir, 'soft'))
    aliases.push(join(dir, 'soft'))
  }
  const before = (await readdir(dir)).sort()
  await withCsv(relative(process.cwd(), src), async table => {
    table.appendRow(['changed'])
    for (const path of [...aliases, src + '/', dir + '/new/', dir + '/missing/out', join(dir, 'a'.repeat(300))])
      await assert.rejects(table.save(path))
    assert.deepEqual((await readdir(dir)).sort(), before)
    assert.deepEqual(await readdir(sub), [])
    const path = relative(process.cwd(), join(sub, '日本 語.csv'))
    await table.save(path)
    assert.equal(await readFile(path, 'utf8'), 'original\nchanged')
  })
  assert.equal(await readFile(src, 'utf8'), 'original')
})

test('concurrent saves and stream retain independent snapshots during reads and edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in'), a = join(dir, 'a'), b = join(dir, 'b')
  await writeFile(src, '\uFEFFa\r\nb\r\nc')
  await withCsv(src, async table => {
    const first = (await table.getRow(0)).id
    const inserted = table.insertBefore(first, ['before'])
    const tail = table.appendRow(['tail'])
    const stream = buffer(table.stream())
    const saves = Promise.allSettled([table.save(a), table.save(a)])
    table.replaceRow(inserted, ['new'])
    table.deleteRow(first)
    table.replaceRow(tail, ['end'])
    const rows = table.rows()
    const next = rows.next()
    const read = table.getRow(1)
    const second = table.save(b)
    table.replaceRow(tail, ['later'])
    const [results, bytes, row, original] = await Promise.all([saves, stream, next, read, second])
    await rows.return()
    assert.deepEqual(row.value.cells, ['new'])
    assert.deepEqual(original.cells, ['b'])
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal(results.find(r => r.status === 'rejected').reason.code, 'EEXIST')
    assert.deepEqual(await readFile(a), bytes)
    assert.equal(bytes.toString(), '\uFEFFbefore\r\na\r\nb\r\nc\ntail')
    assert.equal(await readFile(b, 'utf8'), '\uFEFFnew\r\nb\r\nc\nend')
  }, { strict: true, cacheBytes: 1 })
  assert.deepEqual((await readdir(dir)).sort(), ['a','b','in'])
})

test('save rolls back late syntax errors after writing complete chunks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in')
  for (const strict of [true, false]) {
    await writeFile(src, 'a\n'.repeat(40000) + (strict ? 'bad"' : '"open'))
    await withCsv(src, async table => {
      table.replaceRow((await table.getRow(0)).id, ['edited'])
      if (!strict) table.appendRow(['tail'])
      await assert.rejects(table.save(join(dir, 'out')), strict ? { code: 'BARE_QUOTE' } : /Unclosed/)
      assert.deepEqual(await readdir(dir), ['in'])
    }, { strict })
  }
})

test('save matches stream byte for byte for BOM and raw ranges', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in')
  for (const [i, input] of [Buffer.from([255,0,13,10]), '\uFEFF', 'drop\n\uFEFFkeep', csv].entries()) {
    await writeFile(src, input)
    await withCsv(src, async table => {
      if (i === 1) table.appendRow(['only'])
      if (i === 2) table.deleteRow((await table.getRow(0)).id)
      const path = join(dir, String(i))
      const [bytes] = await Promise.all([buffer(table.stream()), table.save(path)])
      assert.deepEqual(await readFile(path), bytes)
      assert.deepEqual(bytes, Buffer.from([input, '\uFEFFonly', '\uFEFF\uFEFFkeep', input][i]))
    }, { cacheBytes: 2 })
  }
})

test('withCsv handles early close, drains an unreturned save and handles failed opens', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in')
  let called = false
  const run = () => { called = true }
  await assert.rejects(withCsv(src, run), { code: 'ENOENT' })
  await writeFile(src, 'a')
  await assert.rejects(withCsv(src, run, { delimiter: '"' }))
  assert.equal(called, false)
  assert.equal(await withCsv(src, async table => { await table.close(); return 7 }), 7)
  let late
  assert.equal(await withCsv(src, table => {
    late = table.save(join(dir, 'out')).catch(error => error)
    return 42
  }), 42)
  assert.equal(await readFile(join(dir, 'out'), 'utf8'), 'a')
  assert.equal(await late, undefined)
})

test('withCsv propagates late strict failure after both snapshot saves clean up', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in')
  const input = 'a\n'.repeat(40000) + 'bad"'
  await writeFile(src, input)
  let current, failure
  await assert.rejects(withCsv(src, async table => {
    current = table
    const first = table.save(join(dir, 'original'))
    table.appendRow(['tail'])
    const results = await Promise.allSettled([first, table.save(join(dir, 'edited'))])
    for (const { status, reason } of results) {
      assert.equal(status, 'rejected')
      assert.ok(reason instanceof CsvSyntaxError)
      assert.deepEqual([reason.code, reason.rowIndex, reason.byteOffset], ['BARE_QUOTE', 40000, 80003])
    }
    failure = results[1].reason
    throw failure
  }, { strict: true }), error => error === failure)
  await assert.rejects(current.getRow(0), /Closed table/)
  assert.deepEqual(await readdir(dir), ['in'])
  assert.equal(await readFile(src, 'utf8'), input)
})

test('snapshots isolate empty insert lists across replacement and deletion groups', async () => {
  const t = table('a\nb\nc\n')
  const { id: a } = await t.getRow(0)
  const { id: b } = await t.getRow(1)
  const { id: c } = await t.getRow(2)
  t.replaceRow(a, ['A'])
  t.deleteRow(b)
  t.replaceRow(c, ['C'])
  const first = t.stream()
  const added = t.insertBefore(a, ['x'])
  const second = t.stream()
  t.deleteRow(added)
  const third = t.stream()
  t.insertBefore(c, ['y'])
  t.replaceRow(a, ['new'])
  assert.equal(await text(first), 'A\nC\n')
  assert.equal(await text(second), 'x\nA\nC\n')
  assert.equal(await text(third), 'A\nC\n')
  assert.equal(await text(t.stream()), 'new\ny\nC\n')
  await t.close()
})

test('invalid sizes identify the source or option', () => {
  const source = { size: 0, async read() { return new Uint8Array() } }
  for (const key of ['indexBudgetBytes', 'cacheBytes', 'recentRows', 'maxRowBytes'])
    assert.throws(() => new LazyTable(source, { [key]: -1 }), { name: 'RangeError', message: new RegExp(key) })
  assert.throws(() => new LazyTable(source, { cacheBytes: 0 }), /cacheBytes/)
  assert.throws(() => new LazyTable({ ...source, size: NaN }), /source\.size/)
})

import fsPromises, { utimes } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'

test('TSV example checks every logical record before reporting success', async t => {
  const log = t.mock.method(console, 'log', () => {})
  const write = fsPromises.writeFile
  let data = 'city\tvalue\n"To\nkyo"\t1\nOsaka,2\n'
  const fixture = t.mock.method(fsPromises, 'writeFile', path => write(path, data))
  syncBuiltinESMExports()
  try {
    await assert.rejects(import('./examples/tsv-validate.mjs?mixed'), /row 2.*expected 2 columns/i)
    assert.ok(!log.mock.calls.some(call => call.arguments[0] === 'rows:'))
    data = 'city\tvalue\n"To\nkyo"\t1\nOsaka\t2\n'
    await import('./examples/tsv-validate.mjs?valid')
    assert.deepEqual(log.mock.calls.at(-1).arguments, ['rows:', 3])
  } finally {
    fixture.mock.restore()
    syncBuiltinESMExports()
  }
})

test('async disposal drains concurrent saves even if one fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const existing = join(dir, 'existing')
  await writeFile(existing, '')
  const a = join(dir, 'a'), b = join(dir, 'b')
  const csv = table('one')
  const first = csv.save(a)
  csv.appendRow(['two'])
  const second = csv.save(b)
  const failure = assert.rejects(csv.save(existing), { code: 'EEXIST' })
  const closing = csv[Symbol.asyncDispose]()
  assert.equal(closing, csv.close())
  await assert.rejects(csv.save(join(dir, 'late')), /Closed/)
  await closing
  await Promise.all([first, second, failure])
  assert.equal(await readFile(a, 'utf8'), 'one')
  assert.equal(await readFile(b, 'utf8'), 'one\ntwo')
})

test('cleanup failure warns without replacing save success or link errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const out = join(dir, 'out'), csv = table('ok')
  const error = Error('cleanup failed')
  const warnings = []
  const cleanup = t.mock.method(fsPromises, 'rm', async () => { throw error })
  t.mock.method(process, 'emitWarning', warning => warnings.push(warning))
  syncBuiltinESMExports()
  try {
    await csv.save(out)
    assert.equal(await readFile(out, 'utf8'), 'ok')
    await assert.rejects(csv.save(out), { code: 'EEXIST' })
    assert.deepEqual(warnings, [error, error])
  } finally {
    cleanup.mock.restore()
    syncBuiltinESMExports()
    await csv.close()
  }
})

test('checkFileChanges detects growth and same-size mtime changes on disk reads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'in')
  for (const changed of ['ab', 'b']) {
    await writeFile(path, 'a')
    await utimes(path, 10000, 10000)
    await withCsv(path, async csv => {
      await writeFile(path, changed)
      await utimes(path, 10000, changed.length === 2 ? 10000 : 20000)
      await assert.rejects(csv.getRow(0), /Source file changed/)
    }, { checkFileChanges: true })
  }
})

import { readRow, readRows } from 'lazy-csv'

test('extra signals cannot read or edit a table or start a stream', async t => {
  for (const entry of ['lazy-csv', 'lazy-csv/browser']) {
    const { LazyTable } = await import(entry)
    const csv = new LazyTable({ size: 1, async read() { return Buffer.from('a') } })
    t.after(() => csv.close())
    const id = csv.appendRow(['b'])
    const extra = { signal: AbortSignal.abort() }
    const hint = { name: 'TypeError', message: /signal.*getRow/i }
    assert.throws(() => csv.stream(extra), hint)
    assert.throws(() => csv.deleteRow(id, extra), hint)
    assert.throws(() => csv.appendRow(['x'], extra), hint)
    await assert.rejects(csv.deleteRowAt(0, extra), hint)
    for (const op of ['insertBefore', 'replaceRow']) {
      assert.throws(() => csv[op](id, ['x'], extra), hint)
      await assert.rejects(csv[op + 'At'](0, ['x'], extra), hint)
    }
    assert.equal(csv.stats().reads, 0)
    assert.equal(await text(csv.stream()), 'a\nb')
  }
})

test('extra signals cannot open a table, run a callback or write a file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'missing')
  const csv = table('data')
  t.after(() => csv.close())
  const source = { size: 0, async read() { assert.fail() } }
  const blob = new Blob()
  const signal = AbortSignal.abort()
  const hint = { name: 'TypeError', message: /signal.*getRow/i }
  for (const extra of [signal, { signal }, { get signal() { assert.fail() } }]) {
    await assert.rejects(openCsv(path, extra), hint)
    await assert.rejects(withCsv(path, assert.fail, extra), hint)
    await assert.rejects(openCsv(path, {}, extra), hint)
    await assert.rejects(withCsv(path, assert.fail, {}, undefined, extra), hint)
    await assert.rejects(csv.save(path, { overwrite: true }, extra), hint)
    assert.throws(() => new LazyTable(source, {}, extra), hint)
    for (const entry of ['lazy-csv/browser', 'lazy-csv/read']) {
      const { openBlob, ReadTable, LazyTable } = await import(entry)
      assert.throws(() => openBlob(blob, extra), hint)
      assert.throws(() => openBlob(blob, {}, extra), hint)
      const Table = ReadTable ?? LazyTable
      assert.throws(() => new Table(source, {}, extra), hint)
    }
  }
  assert.equal(csv.stats().reads, 0)
  assert.deepEqual(await readdir(dir), [])
})

test('one-shot reads validate and capture the signal on all three entries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'in'), data = 'a;b\nc;d'
  await writeFile(path, data)
  for (const entry of ['lazy-csv', 'lazy-csv/read', 'lazy-csv/browser']) {
    const { readRow, readRows } = await import(entry)
    const input = entry === 'lazy-csv' ? path : new Blob([data])
    const signal = AbortSignal.abort()
    for (const [read, target] of [[readRow, 0], [readRows, [0]], [readRows, []]]) {
      for (const extra of [signal, { signal }, undefined])
        await assert.rejects(read(input, target, {}, extra), { name: 'TypeError', message: /\{ signal \}/ })
    }
    await assert.rejects(readRow(input, 0, { signal }), { name: 'AbortError' })
    for (const positions of [[0, 1], []]) {
      await assert.rejects(readRows(input, positions, { signal }), error => error === signal.reason)
      await assert.rejects(readRows(input, positions, { signal: {} }),
        { name: 'TypeError', message: /AbortSignal/ })
    }
    const controller = new AbortController(), reason = { stop: true }
    const options = { signal: controller.signal, delimiter: ';', unknownKey: 1 }
    assert.deepEqual(await readRow(input, 1, options), ['c', 'd'])
    const pending = readRows(input, [1, 0], options)
    options.signal = new AbortController().signal
    controller.abort(reason)
    await assert.rejects(pending, error => error === reason)
  }
})

test('one-shot reads honor the captured signal while waiting for close on all three entries', async t => {
  const { ReadTable } = await import('lazy-csv/read')
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'in'), data = 'a\nb'
  await writeFile(path, data)
  const close = ReadTable.prototype.close
  for (const entry of ['lazy-csv', 'lazy-csv/read', 'lazy-csv/browser']) {
    const { readRow, readRows } = await import(entry)
    const input = entry === 'lazy-csv' ? path : new Blob([data])
    for (const [read, positions] of [[readRow, 1], [readRows, [1, 0]], [readRows, []]]) {
      const started = Promise.withResolvers(), release = Promise.withResolvers()
      const closing = t.mock.method(ReadTable.prototype, 'close', async function () {
        const done = close.call(this)
        started.resolve()
        await release.promise
        return done
      })
      const controller = new AbortController(), reason = Error('cancel during close')
      const options = { signal: controller.signal }
      const pending = read(input, positions, options)
      await started.promise
      options.signal = new AbortController().signal
      controller.abort(reason)
      release.resolve()
      await assert.rejects(pending, error => error === reason)
      assert.equal(closing.mock.callCount(), 1)
      closing.mock.restore()
    }
  }
})

test('one-shot reads use file options and preserve order and duplicates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'in')
  await assert.rejects(readRow(path, 0), {code:'ENOENT'})
  await writeFile(path, 'a;b\nc;d')
  const options = { delimiter: ';', checkFileChanges: true }
  assert.deepEqual(await readRow(path, 1, options), ['c','d'])
  assert.deepEqual(await readRows(path, [1,0,1], options), [['c','d'],['a','b'],['c','d']])
  assert.deepEqual(await readRows(path, []), [])
  await assert.rejects(readRow(path, 2), RangeError)
  await assert.rejects(readRows(path, [0,-1]), RangeError)
})

test('positional edits follow shifts and reject missing targets without changes', async () => {
  const csv = table('a\nb\nc\n')
  const id = await csv.insertBeforeAt(1, ['x'])
  await csv.replaceRowAt(2, ['B'])
  await csv.deleteRowAt(3)
  csv.replaceRow(id, ['X'])
  await assert.rejects(csv.deleteRowAt(3), RangeError)
  await assert.rejects(csv.replaceRowAt(-1, ['z']), RangeError)
  await assert.rejects(csv.insertBeforeAt(3, ['z']), RangeError)
  await assert.rejects(csv.replaceRowAt(0, []), TypeError)
  assert.equal(await text(csv.stream()), 'a\nX\nB\n')
  await csv.close()
  await assert.rejects(csv.deleteRowAt(0), /Closed/)
})

test('overwrite replaces the path while pending and later reads use the open file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'in')
  await writeFile(path, 'a\nb\nc\n')
  const csv = await openCsv(path, {cacheBytes:1, checkFileChanges:true})
  t.after(() => csv.close())
  const before = csv.stream()
  await csv.insertBeforeAt(0, ['longer'])
  await assert.rejects(csv.save(path, {overwrite:false}), {code:'EEXIST'})
  const reading = csv.getRow(3)
  await csv.save(path, {overwrite:true})
  assert.deepEqual((await reading).cells, ['c'])
  assert.equal(await text(before), 'a\nb\nc\n')
  assert.deepEqual((await csv.getRow(2)).cells, ['b'])
  csv.appendRow(['d'])
  const saving = csv.save(path, {overwrite:true})
  await csv.close()
  await saving
  assert.equal(await readFile(path, 'utf8'), 'longer\na\nb\nc\nd\n')
})

test('overwrite snapshots an oversized row edit while a later row is being located', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'in')
  // Header and quoted row together occupy exactly 24 blocks. "last" needs a fresh read.
  const huge = '"' + '京\n""'.repeat(2 ** 18 - 2) + '"\r\n'
  const input = '\uFEFFhead\n' + huge + 'last'
  await writeFile(path, input)
  const csv = await openCsv(path, { strict: true, checkFileChanges: true, maxRowBytes: 8, cacheBytes: 65536 })
  t.after(() => csv.close())
  const original = csv.stream()
  let id
  await assert.rejects(csv.getRow(1), error => {
    assert.ok(error instanceof RowTooLargeError)
    assert.equal(error.bytes, Buffer.byteLength(huge))
    id = error.id
    return true
  })
  csv.insertBefore(id, ['before'])
  csv.replaceRow(id, ['short'])
  assert.equal(csv.stats().bytesRead, Buffer.byteLength(input) - 4)
  const reading = csv.getRow(3)
  const saving = csv.save(path, { overwrite: true })
  csv.replaceRow(id, ['later'])
  const [row] = await Promise.all([reading, saving])
  assert.deepEqual(row.cells, ['last'])
  assert.equal(await readFile(path, 'utf8'), '\uFEFFhead\nbefore\r\nshort\r\nlast')
  assert.deepEqual(await buffer(original), Buffer.from(input))
  assert.deepEqual((await csv.getRow(2)).cells, ['later'])
  csv.deleteRow(id)
  assert.deepEqual((await csv.getRow(2)).cells, ['last'])
  assert.equal(await text(csv.stream()), '\uFEFFhead\nbefore\r\nlast')
})

test('close drains a failed overwrite and its cleanup before reporting a source close error', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'out')
  await writeFile(path, 'unchanged')
  for (const fault of ['zero', 'resize']) {
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    const bytes = Buffer.from('a\nb\nc\nd\n')
    const failure = Error('close failed')
    let calls = 0
    const csv = new LazyTable({
      size: bytes.length,
      async read(p) {
        if (p === 5) {
          started.resolve()
          await release.promise
          if (fault === 'zero') return new Uint8Array()
          this.size++
        }
        return bytes.subarray(p, p + 1)
      },
      async close() {
        calls++
        assert.deepEqual(await readdir(dir), ['out'])
        throw failure
      }
    }, { cacheBytes: 4 })
    const saved = assert.rejects(csv.save(path, { overwrite: true }),
      fault === 'zero' ? /Invalid source read/ : /Source size changed/)
    await started.promise
    const closing = csv.close()
    assert.equal(csv.close(), closing)
    release.resolve()
    await Promise.all([saved, assert.rejects(closing, error => error === failure)])
    assert.equal(calls, 1)
    assert.equal(await readFile(path, 'utf8'), 'unchanged')
  }
})

test('default save copies an unparsed tail while validation and strict save reject it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const out = join(dir, 'out')
  const csv = table('ok\n"bad')
  t.after(() => csv.close())
  await csv.replaceRowAt(0, ['new'])
  await csv.save(out)
  assert.equal(await readFile(out, 'utf8'), 'new\n"bad')
  const unclosed = { code: 'UNCLOSED_QUOTE', rowIndex: 1, byteOffset: 7 }
  await assert.rejects(csv.validate(), unclosed)
  await assert.rejects(csv.getRow(1), unclosed)
  csv.appendRow(['next'])
  await assert.rejects(buffer(csv.stream()), unclosed)
  await withCsv(out, async strict => {
    await strict.replaceRowAt(0, ['ok'])
    await assert.rejects(strict.save(join(dir, 'strict')), { code: 'UNCLOSED_QUOTE' })
  }, { strict: true })
  assert.deepEqual(await readdir(dir), ['out'])
})

test('failed overwrite preserves the original and cleans up temporary files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'in')
  const original = 'a\n"unfinished'
  await writeFile(path, original)
  await withCsv(path, async csv => {
    await csv.replaceRowAt(0, ['changed'])
    await assert.rejects(csv.save(path, {overwrite:true}), CsvSyntaxError)
  }, {strict:true, cacheBytes:1})
  await withCsv(path, csv => assert.rejects(csv.save(dir, {overwrite:true})))
  assert.equal(await readFile(path, 'utf8'), original)
  assert.deepEqual(await readdir(dir), ['in'])
})

test('Windows input handle closes before rename and a failed rename permits retry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const path = join(dir, 'input'), out = join(dir, 'output')
  await writeFile(path, 'a\nb\nc\n')
  await writeFile(out, 'old')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const opening = t.mock.method(fsPromises, 'open')
  syncBuiltinESMExports()
  let csv
  try {
    // Exercise the Windows branch on POSIX too.
    Object.defineProperty(process, 'platform', {value:'win32'})
    csv = await openCsv(path, {cacheBytes:1, checkFileChanges:true})
  } finally {
    Object.defineProperty(process, 'platform', platform)
    opening.mock.restore()
    syncBuiltinESMExports()
  }
  t.after(() => csv.close())
  const input = await opening.mock.calls[0].result
  const before = csv.stream()
  await csv.replaceRowAt(0, ['longer'])
  await csv.save(out, {overwrite:true})
  assert.equal(await readFile(out, 'utf8'), 'longer\nb\nc\n')
  assert.ok(input.fd >= 0)
  const failure = Object.assign(Error('busy'), {code:'EBUSY'})
  const rename = t.mock.method(fsPromises, 'rename', async () => {
    assert.equal(input.fd, -1)
    throw failure
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(csv.save(path, {overwrite:true}), error => error === failure)
  } finally {
    rename.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(await readFile(path, 'utf8'), 'a\nb\nc\n')
  assert.deepEqual((await csv.getRow(2)).cells, ['c'])
  await csv.save(path, {overwrite:true})
  assert.equal(await text(before), 'a\nb\nc\n')
  assert.equal(await readFile(path, 'utf8'), 'longer\nb\nc\n')
  await csv.close()
  assert.deepEqual((await readdir(dir)).sort(), ['input', 'output'])
})

test('out-of-range errors name the requested zero-based position', async () => {
  await assert.rejects(table('a\nb\n').getRow(88),
    { name: 'RangeError', message: 'Row 88 is out of range (positions are zero-based and include the header)' })
})

test('invalid row positions name the value and the requirement', async () => {
  const csv = table('a\nb\n')
  await assert.rejects(csv.getRow('1'), { name: 'RangeError', message: /Invalid row "1":/ })
  for (const n of [-1, 1.1, NaN])
    await assert.rejects(csv.getRow(n), { name: 'RangeError',
      message: `Invalid row ${n}: positions must be nonnegative safe integers, ` +
        'zero-based and including the header' })
  await assert.rejects(csv.rows({ start: -1 }).next(), { name: 'RangeError',
    message: 'Invalid row range (start=-1, end=undefined): start and end must be ' +
      'nonnegative safe integers with start <= end ' +
      '(positions are zero-based and include the header)' })
  await assert.rejects(csv.rows({ start: 2, end: 1 }).next(),
    /Invalid row range \(start=2, end=1\)/)
  await assert.rejects(csv.rows({ end: 1.5 }).next(),
    /Invalid row range \(start=0, end=1\.5\)/)
})

test('save to an existing path explains the choice without staging paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in.csv'), out = join(dir, 'out.csv')
  await writeFile(src, 'a\n')
  await withCsv(src, async table => {
    await table.save(out)
    await assert.rejects(table.save(out), error =>
      error.code === 'EEXIST' &&
      error.path === out &&
      error.message.includes('Destination already exists') &&
      error.message.includes('{ overwrite: true }') &&
      !error.message.includes('.lazy-csv-') &&
      error.cause?.code === 'EEXIST')
  })
  assert.deepEqual((await readdir(dir)).sort(), ['in.csv', 'out.csv'])
})

test('invalid edit arguments explain themselves', () => {
  const t = table('a\nb\n')
  assert.throws(() => t.appendRow([]), /at least one string cell/)
  assert.throws(() => t.appendRow([1]), /Expected string cells/)
})

test('wrong argument shapes reject instead of selecting defaults', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in.tsv')
  await writeFile(src, 'x\ty\n')
  // A bare delimiter string must not silently become comma options.
  for (const bad of ['\t', null, [], 42, AbortSignal.abort()]) {
    await assert.rejects(openCsv(src, bad), TypeError)
    await assert.rejects(readRow(src, 0, bad), TypeError)
    await assert.rejects(readRows(src, [0], bad), TypeError)
    await assert.rejects(withCsv(src, () => {}, bad), TypeError)
  }
  await assert.rejects(openCsv(src, '\t'), /Expected options object; for TSV pass \{ delimiter: '\\t' \}/)
  for (const bad of ['', 42, null, {}])
    await assert.rejects(readRows(src, bad), /Expected positions to be an array/)
  for (const bad of ['false', 1, null])
    await assert.rejects(openCsv(src, { checkFileChanges: bad }),
      /Expected boolean checkFileChanges option/)
  assert.deepEqual(await readRow(src, 0, { delimiter: '\t', checkFileChanges: true }), ['x', 'y'])
  assert.deepEqual(await readRow(src, 0, { delimiter: '\t', unknownKey: 1 }), ['x', 'y'])
  assert.deepEqual(await readRow(src, 0, { delimeter: '\t', strict: true }), ['x\ty'])

  const csv = await openCsv(src, { delimiter: '\t' })
  t.after(() => csv.close())
  await assert.rejects(csv.save(new URL('out.tsv', import.meta.url)),
    { name: 'TypeError', message: /path.*string.*fileURLToPath/i })
  assert.equal(csv.stats().reads, 0)
  await assert.rejects(csv.save(join(dir, 'out.tsv'), true), /pass \{ overwrite: true \} instead/)
  await assert.rejects(csv.save(join(dir, 'out.tsv'), null), /Expected save options object/)
  await assert.rejects(csv.save(join(dir, 'out.tsv'), { overwrite: 'false' }),
    /Expected boolean overwrite option/)
})

test('invalid argument errors name the expected shape', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'in.csv')
  await writeFile(src, 'a\n')
  await assert.rejects(readRow(src, Symbol()),
    { name: 'RangeError', message: /Invalid row Symbol\(\)/ })
  const csv = table('a\nb\n')
  await assert.rejects(csv.getRow(Symbol()), { name: 'RangeError', message: /Invalid row Symbol\(\)/ })
  await assert.rejects(csv.rows({ start: Symbol() }).next(),
    { name: 'RangeError', message: /Invalid row range \(start=Symbol\(\), end=undefined\)/ })
  await assert.rejects(csv.rows({ end: Symbol() }).next(),
    { name: 'RangeError', message: /Invalid row range \(start=0, end=Symbol\(\)\)/ })
})

test('one-shot reads capture positions and file options before opening', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'in')
  await writeFile(path, 'a;b\nc;d')
  const positions = [0,1]
  const options = { delimiter: ';' }
  const rows = readRows(path, positions, options)
  positions.reverse()
  options.delimiter = ','
  assert.deepEqual(await rows, [['a','b'],['c','d']])
})

test('openCsv captures inherited strict settings before awaiting I/O', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'in')
  await writeFile(path, 'a"')
  const options = Object.create({ strict: true })
  const pending = openCsv(path, options)
  options.strict = false
  const table = await pending
  t.after(() => table.close())
  await assert.rejects(table.getRow(0), { code: 'BARE_QUOTE' })
})

test('abort wins over a pending read failure and the queue recovers', async t => {
  for (const read of [(csv, o) => csv.getRow(0, o), (csv, o) => csv.rows(o).next(), (csv, o) => csv.validate(o)]) {
    const started = Promise.withResolvers(), pending = Promise.withResolvers()
    const csv = new LazyTable({ size: 1, read() {
      started.resolve()
      return pending.promise
    } })
    t.after(() => csv.close())
    const controller = new AbortController(), reason = Error('stop'), io = Error('I/O')
    const result = read(csv, { signal: controller.signal })
    await started.promise
    controller.abort(reason)
    pending.reject(io)
    await assert.rejects(result, e => e === reason)
    await assert.rejects(csv.getRow(0), e => e === io)
  }
})

test('extra rows and options fail before side effects, unrelated metadata is allowed', async t => {
  const extra = { get delimiter() { assert.fail() } }
  const hint = { name: 'TypeError', message: /pass .*options/ }
  for (const entry of ['lazy-csv/browser', 'lazy-csv/read']) {
    const { openBlob } = await import(entry)
    assert.throws(() => openBlob(new Blob(), {}, extra), hint)
  }
  await assert.rejects(openCsv('missing', {}, extra), hint)
  await assert.rejects(withCsv('missing', assert.fail, {}, { checkFileChanges: true }), hint)
  const csv = table('a')
  t.after(() => csv.close())
  const id = csv.appendRow(['b'], undefined, { metadata: true })
  assert.throws(() => csv.appendRow(['C'], ['D']), /one row/)
  assert.throws(() => csv.deleteRow(id, id), /one row/)
  await assert.rejects(csv.deleteRowAt(0, 1), /one row index/)
  assert.throws(() => csv.replaceRow(id, ['x'], ['y']), /one row/)
  await assert.rejects(csv.insertBeforeAt(0, ['x'], ['y']), /one row/)
  await assert.rejects(csv.getRow(0, {}, { end: 1 }), hint)
  await assert.rejects(csv.validate({}, { strict: true }), hint)
  await assert.rejects(csv.rows().next({ start: 1 }), /pass rows/)
  assert.throws(() => csv.stream(extra), hint)
  await assert.rejects(csv.save('unused', {}, { overwrite: true }), hint)
  assert.equal(csv.stats().reads, 0)
  assert.equal(await text(csv.stream()), 'a\nb')
})

test('save resolves Windows drive-relative paths and preserves POSIX filenames', async () => {
  const { savePath } = LazyTable
  const { win32, posix } = await import('node:path')
  for (const name of ['D:out.csv', 'd:sub\\out.csv', 'D:\\out.csv', '\\\\host\\share\\out.csv'])
    assert.equal(savePath(name, win32), win32.resolve(name))
  assert.equal(savePath('D:out.csv', posix), process.cwd() + '/D:out.csv')
  assert.equal(savePath('/link/../out', posix), '/link/../out')
})

test('checkFileChanges detects a nanosecond difference hidden by mtimeMs', async t => {
  const handle = await import('node:fs/promises').then(fs => fs.open(new URL(import.meta.url)))
  const proto = Object.getPrototypeOf(handle)
  await handle.close()
  const stat = proto.stat
  let ns = 1700000000000000000n
  t.mock.method(proto, 'stat', async function (options) {
    const result = await stat.call(this, options)
    result.mtimeNs = ns++
    result.mtimeMs = options?.bigint ? 1700000000000n : 1700000000000
    return result
  })
  await withCsv(import.meta.filename, async csv => {
    await assert.rejects(csv.getRow(0), /Source file changed/)
  }, { checkFileChanges: true })
})

test('extra string arguments fail before edits or reads', async t => {
  const csv = table('a')
  t.after(() => csv.close())
  const hint = { name: 'TypeError', message: /one row array/ }
  assert.throws(() => csv.appendRow(['x'], 'y'), hint)
  const id = csv.appendRow(['b'])
  assert.throws(() => csv.replaceRow(id, ['x'], undefined, ''), hint)
  assert.throws(() => csv.insertBefore(id, ['x'], 'y'), hint)
  await assert.rejects(csv.insertBeforeAt(0, ['x'], 'y'), hint)
  await assert.rejects(csv.replaceRowAt(0, ['x'], 'y'), hint)
  assert.equal(csv.stats().reads, 0)
  assert.equal(await text(csv.stream()), 'a\nb')
})

test('invalid stream and edit arguments fail before reads or edits', async t => {
  for (const entry of ['lazy-csv', 'lazy-csv/browser']) {
    const { LazyTable } = await import(entry)
    const csv = new LazyTable({ size: 1, async read() { return Buffer.from('a') } })
    t.after(() => csv.close())
    assert.throws(() => csv.stream(1, 2), { name: 'TypeError', message: /stream.*rows/ })
    for (const value of [42, false, 0, true, null]) {
      assert.throws(() => csv.appendRow(['C'], value), /one row/)
      await assert.rejects(csv.deleteRowAt(0, value), /one row index/)
    }
    assert.equal(csv.stats().reads, 0)
    assert.equal(await text(csv.stream()), 'a')
  }
})

test('save rejects signal before overwriting', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'out')
  await writeFile(path, 'old')
  const csv = table('new')
  t.after(() => csv.close())
  for (const options of [{ signal: AbortSignal.abort() }, { overwrite: true, get signal() { assert.fail() } }])
    await assert.rejects(csv.save(path, options), { name: 'TypeError', message: /signal.*getRow/ })
  assert.equal(csv.stats().reads, 0)
  assert.equal(await readFile(path, 'utf8'), 'old')
})

test('Blob slice must return an ArrayBuffer from arrayBuffer()', async t => {
  for (const entry of ['lazy-csv/browser', 'lazy-csv/read']) {
    const { openBlob } = await import(entry)
    const csv = openBlob({ size: 1, slice: () => ({ arrayBuffer: async () => 1 }) })
    t.after(() => csv.close())
    await assert.rejects(csv.getRow(0), { name: 'TypeError', message: /ArrayBuffer/ })
  }
})
