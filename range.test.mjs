import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { buffer } from 'node:stream/consumers'
import { LazyTable } from 'lazy-csv'
import { openBlob } from 'lazy-csv/browser'

function table(input, options={}) {
  const b=Buffer.from(input)
  return new LazyTable({size:b.length,read:async(p,n)=>b.subarray(p,p+n)},options)
}

test('accept actual Uint8Array from other realms but reject other views and spoofs',async()=>{
  const foreign=runInNewContext('new Uint8Array([97,10])')
  const source=part=>new LazyTable({size:2,read:async()=>part})
  const t=source(foreign)
  assert.deepEqual((await t.getRow(0)).cells,['a'])
  for(const part of [new Uint8ClampedArray(2),new Int8Array(2),new DataView(new ArrayBuffer(2)),
    {[Symbol.toStringTag]:'Uint8Array',length:2}]) {
    await assert.rejects(source(part).getRow(0),/Invalid source read/)
  }
})

test('short reads advance by the actual Uint8Array length even with a shadowed length', async () => {
  const bytes = Buffer.from('a\nb\n')
  for (const stall of [false, true]) {
    const offsets = []
    const t = new LazyTable({ size: bytes.length, async read(p) {
      assert.ok(offsets.length < bytes.length, 'short read did not advance')
      offsets.push(p)
      let calls = 0
      return Object.defineProperty(bytes.subarray(p, p + 1), 'length', {
        get() { return stall ? Number(++calls < 4) : 2 }
      })
    } })
    assert.deepEqual((await t.getRow(0)).cells, ['a'])
    assert.deepEqual(offsets, [0, 1, 2, 3])
    assert.equal(t.stats().bytesRead, bytes.length)
    assert.deepEqual(await buffer(t.stream()), bytes)
    await t.close()
  }
})

test('shadowed length cannot hide empty or oversized source responses on retry', async () => {
  const parts = [new Uint8Array(0), new Uint8Array(3), Buffer.from('x\n')]
  const t = new LazyTable({ size: 2, async read() {
    return Object.defineProperty(parts.shift(), 'length', { value: 2 })
  } })
  await assert.rejects(t.getRow(0), /Invalid source read/)
  await assert.rejects(t.getRow(0), /Invalid source read/)
  assert.equal(t.stats().indexedBytes, 0)
  assert.deepEqual((await t.getRow(0)).cells, ['x'])
  await t.close()
})

test('a 4 GiB block cannot wrap the word scan and skip the first newline', async () => {
  // Model just the first checkpoint interval. A correct scan stops at byte 2.
  const size = 2 ** 32 + 1
  const prefix = new Uint8Array(65537).fill(97)
  prefix[1] = prefix[65536] = 10
  Object.defineProperty(prefix, 'length', { value: size })
  const reader = { async hasBom() { return false }, async at() { return prefix } }
  const locator = new Locator(reader, size, 17 * 65536, 0, new Dialect())
  assert.deepEqual(await locator.find(0), { index: 0, start: 0, end: 2 })
})

test('wide edits preserve every empty cell, including trailing cells and an empty last row', async () => {
  const t = table('x\r\n', { strict: true, delimiter: '\t', maxRowBytes: 3 })
  const cells = Array(50000).fill('')
  cells[25000] = '猫\t"'
  t.replaceRow((await t.getRow(0)).id, cells)
  t.appendRow([''])
  const expected = '""\t'.repeat(25000) + '"猫\t"""' + '\t""'.repeat(24999) + '\r\n""\r\n'
  const output = await buffer(t.stream())
  assert.deepEqual(output, Buffer.from(expected))
  const copy = table(output, { strict: true, delimiter: '\t' })
  assert.deepEqual((await copy.getRow(0)).cells, cells)
  assert.deepEqual((await copy.getRow(1)).cells, [''])
  await Promise.all([t.close(), copy.close()])
})

test('default TSV output preserves original bytes by row and re-encodes every replacement cell', async t => {
  const bytes = Buffer.from([0xff, 9, 49, 10])
  const csv = table(bytes, { delimiter: '\t' })
  t.after(() => csv.close())
  const { id, cells } = await csv.getRow(0)
  assert.deepEqual(cells, ['\ufffd', '1'])
  assert.deepEqual(await buffer(csv.stream()), bytes)
  cells[1] = '2'
  csv.replaceRow(id, cells)
  assert.deepEqual(await buffer(csv.stream()), Buffer.from([0xef, 0xbf, 0xbd, 9, 50, 10]))
  await assert.rejects(csv.validate(), { code: 'INVALID_UTF8', rowIndex: 0, byteOffset: 0 })
})

test('source row limit protects allocation and supplies an editable original ID',async()=>{
  const {RowTooLargeError}=await import('lazy-csv')
  const huge='\uFEFF"'+('猫\n'.repeat(300000))+'"\r\n'
  const input=huge+'last'
  const t=table(input,{cacheBytes:1024,maxRowBytes:4})
  let id
  await assert.rejects(t.getRow(0),e=>{
    assert.ok(e instanceof RowTooLargeError)
    assert.ok(e instanceof RangeError)
    assert.equal(e.bytes,Buffer.byteLength(huge))
    assert.equal(e.limit,4)
    id=e.id
    return true
  })
  assert.equal(t.stats().bytesRead,Buffer.byteLength(input))
  assert.deepEqual((await t.getRow(1)).cells,['last'])
  await assert.rejects(t.getRow(2),e=>e instanceof RangeError && !(e instanceof RowTooLargeError))
  assert.deepEqual(await buffer(t.stream()),Buffer.from(input))
  t.replaceRow(id,['replacement'])
  assert.deepEqual((await t.getRow(0)).cells,['replacement'])
  assert.equal((await buffer(t.stream())).toString(),'\uFEFFreplacement\r\nlast')
  t.deleteRow(id)
  assert.deepEqual((await t.getRow(0)).cells,['last'])
  for (const limit of [-1,1.5,NaN,Infinity]) assert.throws(()=>table('',{maxRowBytes:limit}),RangeError)
})

test('iterate a lazy visible half-open range, replace rows, stop early and interleave',async()=>{
  const t=table('first\n"second\nline"\nthird\nlast',{cacheBytes:2})
  const first=(await t.getRow(0)).id
  t.insertBefore(first,['header'])
  t.appendRow(['tail'])
  const seen=[]
  for await(const row of t.rows({start:1,end:3})) {
    seen.push(row.cells[0])
    t.replaceRow(row.id,['changed'])
  }
  assert.deepEqual(seen,['first','second\nline'])
  assert.equal(t.stats().indexedRows,2)
  t.deleteRow(first)
  const a=t.rows({start:1}), b=t.rows({start:2})
  assert.deepEqual((await a.next()).value.cells,['changed'])
  assert.deepEqual((await b.next()).value.cells,['third'])
  assert.deepEqual((await a.next()).value.cells,['third'])
  assert.deepEqual((await b.next()).value.cells,['last'])
  assert.deepEqual((await a.next()).value.cells,['last'])
  assert.deepEqual((await a.next()).value.cells,['tail'])
  assert.equal((await a.next()).done,true)
  assert.deepEqual(await Array.fromAsync(t.rows({start:99})),[])
  const lazy=table('x\n'.repeat(100000),{cacheBytes:8})
  for await(const row of lazy.rows()) {assert.deepEqual(row.cells,['x']);break}
  assert.equal(lazy.stats().indexedRows,1)
  assert.equal(lazy.stats().bytesRead,8)
})

test('ranges distinguish EOF from input errors and reject structural edits',async()=>{
  for(const end of [1,undefined]) for(const op of ['insert','append','delete']) {
    const t=table('a\nb')
    const it=t.rows({end})
    const {id}=(await it.next()).value
    if(op==='insert') t.insertBefore(id,['x'])
    if(op==='append') t.appendRow(['z'])
    if(op==='delete') t.deleteRow(id)
    await assert.rejects(it.next(),/positions changed/)
    await t.close()
  }
  const live=table('a\nb'), controller=new AbortController()
  const last=live.rows({end:1,signal:controller.signal})
  await last.next()
  controller.abort()
  await assert.rejects(last.next(),{name:'AbortError'})
  await live.close()
  const t=table('abc')
  for(const range of [{start:-1},{start:2,end:1},{end:1.5},{start:NaN}])
    await assert.rejects(t.rows(range).next(),RangeError)
  assert.equal((await t.rows({start:1,end:1}).next()).done,true)
  assert.equal(t.stats().reads,0)
  await t.close()
  await assert.rejects(t.rows().next(),/Closed/)
  const broken=new LazyTable({size:1,read:async()=>{throw RangeError('source failure')}})
  await assert.rejects(broken.rows().next(),/source failure/)
})

test('rows stops at the first short read invalidated by an edit before malformed CSV', async () => {
  const bytes = Buffer.from('ok\nb"ad\n')
  let reads = 0
  const t = new LazyTable({ size: bytes.length, async read(p) {
    if (++reads === 1) t.appendRow(['tail'])
    return bytes.subarray(p, p + 1)
  } }, { strict: true })
  const rows = t.rows({ start: 1 })
  await assert.rejects(rows.next(), /positions changed/)
  assert.equal(reads, 1)
  assert.equal((await rows.next()).done, true)
  await assert.rejects(t.getRow(1), /BARE_QUOTE/)
})

test('queued rows detects structural edits before reading', async () => {
  const t = table('a\n')
  const pull = t.rows().next()
  t.appendRow(['tail'])
  await assert.rejects(pull, /positions changed/)
  assert.equal(t.stats().reads, 0)
})

test('abort a short read midway through a cold seek, then resume correctly',async()=>{
  const controller=new AbortController()
  const bytes=Buffer.from('a\n'.repeat(900))
  let count=0
  const t=new LazyTable({size:bytes.length,async read(p) {
    if(++count===250) controller.abort(new Error('stop'))
    return bytes.subarray(p,p+1)
  }},{cacheBytes:128,indexBudgetBytes:480})
  await t.getRow(0)
  await assert.rejects(t.rows({start:800,signal:controller.signal}).next(),/stop/)
  assert.equal(count,250)
  assert.equal(t.stats().indexedRows,64)
  await assert.rejects(t.rows({signal:controller.signal}).next(),/stop/)
  assert.equal(count,250)
  assert.equal((await t.getRow(800)).id.start,1600)
  assert.equal((await t.getRow(1)).id.start,2)
})

test('sequential restarts use the previous original end without changing index allocation',async()=>{
  const rows=['a,12"','"b\nc",d','猫😀','"a""b",x','末尾']
  const input=rows.join('\r\n')
  for (const recentRows of [0,1,2]) {
    const t=table(input,{indexBudgetBytes:24*(1+recentRows),recentRows,cacheBytes:1})
    await t.getRow(4)
    const before=t.stats()
    const values=await Array.fromAsync(t.rows(),r=>r.cells)
    assert.deepEqual(values,[['a','12"'],['b\nc','d'],['猫😀'],['a"b','x'],['末尾']])
    assert.ok(t.stats().parsedBytes-before.parsedBytes<=Buffer.byteLength(input))
    assert.equal(t.stats().indexBytes,before.indexBytes)
  }
})

test('tail replacement by ID survives shifting, deletion and snapshots',async()=>{
  const t=table('')
  const a=t.appendRow(['a']), b=t.appendRow(['b'])
  const c=t.insertBefore(b,['c'])
  const snapshot=t.stream()
  t.deleteRow(a)
  t.replaceRow(b,['B'])
  t.replaceRow(c,['C'])
  assert.equal((await buffer(snapshot)).toString(),'a\nc\nb')
  assert.equal((await buffer(t.stream())).toString(),'C\nB')
  assert.equal((await t.getRow(1)).id,b)
  assert.throws(()=>t.replaceRow(a,['oops']))
})

test('Blob range shares the byte limit and oversize error contract',async()=>{
  const {RowTooLargeError}=await import('lazy-csv/browser')
  const t=openBlob(new Blob(['猫\r\nx']),{maxRowBytes:4,cacheBytes:1})
  await assert.rejects(t.rows().next(),e=>e instanceof RowTooLargeError && e.bytes===5)
  assert.deepEqual(await Array.fromAsync(t.rows({start:1,end:5}),r=>r.cells),[['x']])
  await t.close()
})

for (const [action, expected] of [['deleteRow','def'], ['insertBefore','new'], ['replaceRow','new']]) {
  test(`getRow observes ${action} during the body read after a cached seek`,async()=>{
    const bytes=Buffer.from('abc\ndef\n')
    let edit
    const t=new LazyTable({size:bytes.length,async read(p,n){
      if(p===1 && edit) {
        edit()
        edit=undefined
      }
      return bytes.subarray(p,p+n)
    }},{cacheBytes:1,recentRows:2})
    const {id}=await t.getRow(0)
    edit=()=>action==='deleteRow' ? t.deleteRow(id) : t[action](id,['new'])
    const row=await t.getRow(0)
    assert.deepEqual(row.cells,[expected])
    assert.deepEqual(row,await t.getRow(0))
    await t.close()
  })
}

test('getRow cancellation covers cached, inserted, invalid and empty positions',async()=>{
  const c=new AbortController(), reason={stop:true}
  const t=table('a\n',{recentRows:1})
  assert.equal(t.getRow.length,1)
  const {id}=await t.getRow(0)
  c.abort(reason)
  await assert.rejects(t.getRow(0,c),e=>e===reason)
  await assert.rejects(t.getRow(-1,c),e=>e===reason)
  await assert.rejects(t.getRow(-1,{}),RangeError)
  t.insertBefore(id,['added'])
  await assert.rejects(t.getRow(0,c),e=>e===reason)
  const late=new AbortController()
  const pending=t.getRow(0,late)
  queueMicrotask(()=>late.abort(reason))
  await assert.rejects(pending,e=>e===reason)
  await t.close()
  const empty=openBlob(new Blob([]))
  assert.equal(empty.getRow.length,1)
  await assert.rejects(empty.getRow(0,c),e=>e===reason)
  await assert.rejects(empty.getRow(0,new AbortController()),RangeError)
  await empty.close()
})

test('getRow with a live signal preserves byte limits, editable IDs and strict errors',async()=>{
  const {RowTooLargeError,CsvSyntaxError}=await import('lazy-csv')
  const {signal}=new AbortController()
  const t=table('a\nbb\n"bad',{maxRowBytes:2,strict:true})
  assert.deepEqual((await t.getRow(0,{signal})).cells,['a'])
  await assert.rejects(t.getRow(1,{signal}),e=>{
    assert.ok(e instanceof RowTooLargeError)
    t.replaceRow(e.id,['fixed'])
    return true
  })
  assert.deepEqual((await t.getRow(1,{signal})).cells,['fixed'])
  await assert.rejects(t.getRow(2,{signal}),CsvSyntaxError)
  await t.close()
})

for(const phase of ['seek','decode']) for(const fail of [false,true]) {
  for(const mode of ['abort','retry',...(fail?['current']:[])]) {
    test(`getRow ${phase} with ${fail?'failure':'bytes'}: ${mode}`,async()=>{
      const data=Buffer.from('abc\ndef\n')
      const entered=Promise.withResolvers(), release=Promise.withResolvers()
      const failure=Error('read failed'), reason=Error('cancelled')
      let armed=false, reads=0, closes=0
      const t=new LazyTable({size:data.length,async read(p){
        if(armed && ++reads===1){
          entered.resolve(p)
          await release.promise
          if(fail) throw failure
        }
        return data.subarray(p,p+1)
      },close(){closes++}},{cacheBytes:1,recentRows:2})
      const {id}=await t.getRow(0)
      armed=true
      const n=phase==='seek'?1:0
      const active=new AbortController(), queued=new AbortController()
      const pending=t.getRow(n,{signal:active.signal})
      assert.equal(await entered.promise,n?4:0)
      const waiting=t.getRow(2,{signal:queued.signal})
      const follower=t.getRow(0)
      queued.abort(reason)
      if(mode!=='current'){
        const added=t.insertBefore(id,['new'])
        t.replaceRow(added,['inserted'])
        t.replaceRow(id,['original'])
      }else t.replaceRow(id,['original'])
      if(mode!=='retry') active.abort(reason)
      const closing=t.close()
      assert.equal(t.close(),closing)
      await assert.rejects(t.getRow(0,queued),/Closed table/)
      assert.equal(closes,0)
      release.resolve()
      if(mode==='retry') assert.deepEqual((await pending).cells,[n?'original':'inserted'])
      else await assert.rejects(pending,e=>e===reason)
      await assert.rejects(waiting,e=>e===reason)
      assert.deepEqual((await follower).cells,[mode==='current'?'original':'inserted'])
      await closing
      assert.equal(reads,mode==='retry' && !fail?4:1)
      assert.equal(closes,1)
    })
  }
}

for(const strict of [false,true]) {
  test(`seek resumes at complete records across split bytes, strict=${strict}`,async()=>{
    const prefix='\uFEFFa\r\n', quoted='"猫\n犬"\r\n'
    const data=Buffer.from(prefix+quoted+'end')
    const first=Buffer.byteLength(prefix), second=first+Buffer.byteLength(quoted)
    let stop, controller
    const t=new LazyTable({size:data.length,async read(p){
      if(p===stop) controller.abort()
      return data.subarray(p,p+1)
    }},{strict,cacheBytes:1,indexBudgetBytes:24})
    for(const [offset,bytes,rows] of [[1,0,0],[first+2,first,1],
      [second-1,first,1],[second+1,second,2]]) {
      stop=offset
      controller=new AbortController()
      await assert.rejects(t.getRow(2,controller),{name:'AbortError'})
      const s=t.stats()
      assert.deepEqual([s.indexedBytes,s.indexedRows],[bytes,rows])
      assert.ok(s.indexBytes<=24)
    }
    stop=-1
    const before=t.stats().parsedBytes
    assert.deepEqual((await t.getRow(2)).cells,['end'])
    assert.equal(t.stats().parsedBytes-before,3)
    assert.deepEqual((await t.getRow(1)).cells,['猫\n犬'])
    assert.deepEqual((await t.getRow(0)).cells,['a'])
    assert.equal(await t.validate(),3)
    await t.close()
  })
}

test('failed read retains prefix and strict validation still rejects malformed suffix',async()=>{
  const data=Buffer.from('a\nb\nc"d\n')
  for(const strict of [false,true]){
    let fail=true
    const t=new LazyTable({size:data.length,async read(p,n){
      if(p===4 && fail){fail=false;throw Error('interrupted')}
      return data.subarray(p,p+n)
    }},{strict,cacheBytes:2})
    await assert.rejects(t.getRow(2),/interrupted/)
    assert.equal(t.stats().indexedRows,2)
    const syntax={code:'BARE_QUOTE',rowIndex:2,byteOffset:5}
    if(strict) await assert.rejects(t.getRow(2),syntax)
    else assert.deepEqual((await t.getRow(2)).cells,['c"d'])
    await assert.rejects(t.validate(),syntax)
    assert.equal(t.stats().indexedRows,strict?2:3)
    assert.deepEqual((await t.getRow(1)).cells,['b'])
    await t.close()
  }
})

test('unfinished giant record cannot advance the frontier',async()=>{
  const data=Buffer.from('"'+ 'x\n'.repeat(524288)+'"')
  const c=new AbortController()
  const t=new LazyTable({size:data.length,async read(p,n){
    if(p===524288)c.abort()
    return data.subarray(p,p+n)
  }},{strict:true})
  await assert.rejects(t.getRow(0,c),{name:'AbortError'})
  assert.equal(t.stats().indexedBytes,0)
  assert.equal(t.stats().indexedRows,0)
  assert.equal(await t.validate(),1)
  assert.equal((await t.getRow(0)).cells[0].length,1048576)
  await t.close()
})

test('cancelled seek keeps original ranks across edit, snapshot and queued close',async()=>{
  const data=Buffer.from('a\nb\nc\nd\n')
  const entered=Promise.withResolvers(), release=Promise.withResolvers()
  const c=new AbortController()
  let armed=true
  const t=new LazyTable({size:data.length,async read(p,n){
    if(armed && p===6){armed=false;entered.resolve();await release.promise}
    return data.subarray(p,p+n)
  }},{strict:true,cacheBytes:2})
  const {id}=await t.getRow(0)
  const pending=t.getRow(3,c)
  await entered.promise
  const snapshot=t.stream()
  t.insertBefore(id,['new'])
  c.abort()
  release.resolve()
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(t.stats().indexedRows,3)
  assert.deepEqual(await buffer(snapshot),data)
  const retry=t.getRow(3), closing=t.close()
  assert.deepEqual((await retry).cells,['c'])
  await closing
  await assert.rejects(t.getRow(3),/Closed/)
})

test('stats publish completed blocks during seek and exclude a failing block',async()=>{
  const data=Buffer.from('a\nb\nc\nd"')
  let mid
  const t=new LazyTable({size:data.length,async read(p,n){
    if(p===4) mid=t.stats()
    return data.subarray(p,p+n)
  }},{strict:true,cacheBytes:4})
  await assert.rejects(t.getRow(3),{code:'BARE_QUOTE',rowIndex:3,byteOffset:7})
  for(const s of [mid,t.stats()]) assert.deepEqual([s.indexedRows,s.indexedBytes],[2,4])
  await assert.rejects(t.validate(),{code:'BARE_QUOTE',rowIndex:3,byteOffset:7})
  await t.close()
})

test('deleted originals do not round appended positions past the safe integer boundary', async () => {
  const size = Number.MAX_SAFE_INTEGER
  const t = new LazyTable({
    size,
    async read(p,n) {
      assert(Number.isSafeInteger(p) && p >= 0 && p+n <= size)
      return new Uint8Array(n).fill(10)
    }
  }, {cacheBytes: 8})
  for (let i=0; i<2; i++) t.deleteRow((await t.getRow(0)).id)
  // Simulate a confirmed prefix of one-byte empty records, leaving a real EOF read.
  t.locator.pos = t.locator.count = size-3
  const ids = ['a','b','c'].map(s => t.appendRow([s]))
  assert.equal((await t.getRow(size)).id, ids[2])
  assert.equal((await t.getRow(size-1)).id, ids[1])
  await assert.rejects(t.getRow(size+1), RangeError)
  await t.close()
})

test('an open-ended range includes the last safe visible position', async () => {
  const last = Number.MAX_SAFE_INTEGER
  const t = new LazyTable({size: last, async read() { assert.fail('already at EOF') }})
  t.locator.pos = t.locator.count = last
  const id = t.appendRow(['last'])
  assert.deepEqual(await Array.fromAsync(t.rows({start:last})), [{id,cells:['last']}])
  await assert.rejects(t.rows({end:last+1}).next(), RangeError)
  await t.close()
})

test('a cell getter closing the table prevents pending edits from committing', async () => {
  for (const method of ['appendRow','insertBefore','replaceRow']) {
    const t = table('a')
    const id = (await t.getRow(0)).id
    const cells = ['b']
    Object.defineProperty(cells, 0, {get() { t.close(); return 'b' }})
    assert.throws(() => method === 'appendRow' ? t.appendRow(cells) : t[method](id,cells), /Closed/)
    assert.deepEqual(t.edits.snapshot(), {groups:[],tail:[]})
    await t.close()
  }
})

test('index allocation at slot and stride boundaries with recent rows', async () => {
  for (const recentRows of [0, 1, 3]) {
    const min = 24 * (recentRows + 1)
    assert.throws(() => table('x', { recentRows, indexBudgetBytes: min - 1 }),
      { name: 'RangeError', message: new RegExp(`indexBudgetBytes.*${min} bytes`) })
    for (const indexBudgetBytes of [min, min + 23, min + 24, 65536]) {
      for (const size of [0, 1, 63, 64, 65, 127, 128, 129]) {
        const t = table('\n'.repeat(size), { recentRows, indexBudgetBytes, strict: true })
        const { stride, indexBytes } = t.stats()
        assert.equal(indexBytes, 17 * Math.ceil(size / stride) + 24 * Math.min(size, recentRows))
        assert.ok(indexBytes <= indexBudgetBytes)
        assert.equal(await t.validate(), size)
        if (size) await t.getRow(size - 1)
        assert.equal(t.stats().indexBytes, indexBytes)
        await t.close()
      }
    }
  }
})

test('strict validation retries a split BOM or UTF-8 sequence after failure or cancellation', async () => {
  const b = Buffer.from('\uFEFF' + 'a\n'.repeat(30) + '"猫"\n')
  for (const offset of [1, 2, 65, 66]) for (const cancel of [true, false]) {
    const ac = new AbortController(), reason = Error('interrupted')
    let once = true
    const t = new LazyTable({ size: b.length, async read(p) {
      if (once && p === offset) {
        once = false
        if (!cancel) throw reason
        ac.abort(reason)
      }
      return b.subarray(p, p+1)
    } }, { strict: true, cacheBytes: 1 })
    const pending = t.validate({ signal: ac.signal })
    const retry = t.validate()
    await assert.rejects(pending, e => e === reason)
    assert.equal(await retry, 31)
    assert.deepEqual((await t.getRow(30)).cells, ['猫'])
    assert.deepEqual(await buffer(t.stream()), b)
    await t.close()
  }
})

test('repeated edited ranges and snapshots track a flat TSV model under a tight budget', async () => {
  const model = Array.from({ length: 37 }, (_, i) => String(i))
  const encode = () => model.map(v => v + '\tok\r\n').join('')
  const t = table(encode(), { delimiter: '\t', strict: true, indexBudgetBytes: 72, recentRows: 2 })
  for (let i = 0; i < 2000; i++) {
    const n = i * 17 % model.length
    const { id } = await t.getRow(n)
    const added = t.insertBefore(id, [String(-i), 'ok'])
    model.splice(n, 0, String(-i))
    const before = i % 100 === 0 && t.stream()
    const expected = before && encode()
    t.deleteRow(added)
    model.splice(n, 1)
    t.replaceRow(id, [String(i), 'ok'])
    model[n] = String(i)
    if (before) assert.equal((await buffer(before)).toString(), expected)
    const rows = []
    for await (const row of t.rows({ start: n, end: n + 3 })) rows.push(row.cells)
    assert.deepEqual(rows, model.slice(n, n + 3).map(v => [v, 'ok']))
  }
  assert.equal((await buffer(t.stream())).toString(), encode())
  await t.close()
})

test('boundary and local rows stay cached and forward reads preserve every byte', async () => {
  const rows = Array.from({length:4096}, (_, i) => String(i).padEnd(126, 'x'))
  const t = table(rows.join('\r\n')+'\r\n', {indexBudgetBytes: 24})
  const check = async i => assert.deepEqual((await t.getRow(i)).cells, [rows[i]])
  for (let i=0; i<rows.length; i++) await check(i)
  const {reads, bytesRead} = t.stats()
  assert.equal(reads, 8)
  for (const i of [511,512,511,512,1900,1,3100,1024,4095]) await check(i)
  assert.equal(t.stats().reads, reads)
  assert.equal(t.stats().bytesRead, bytesRead)
})

test('overlapping compact and full blocks prefer the longest view and preserve held views', async () => {
  const { Reader } = await import('./dist/source.js')
  const bytes = Buffer.alloc(120000)
  for (let i=0; i<bytes.length; i++) bytes[i]=i%251
  const r = new Reader({size:bytes.length, async read(p,n){return bytes.subarray(p,p+n)}},5000,bytes.length)
  const held = await r.at(4200,true)
  await r.at(9000)
  await r.at(4200,true)
  assert.equal((await r.at(5500)).length,4500)
  assert.equal(r.reads,2)
  for(let p=10000;p<bytes.length;p+=5000) await r.at(p)
  assert.deepEqual(Buffer.from(held),bytes.subarray(4200,8192))
})

test('validation uses bulk reads in either mode and preserves the regular cache', async () => {
  const m=1048576, bytes=Buffer.alloc(4*m,'x'.repeat(126)+'\r\n')
  for (const strict of [false,true]) for (const cacheBytes of [65536,2*m]) {
    const calls=[]
    const t=new LazyTable({size:bytes.length, async read(p,n){
      calls.push([p,n])
      return bytes.subarray(p,p+n)
    }},{strict,cacheBytes})
    assert.equal(await t.validate(),bytes.length/128)
    const width=Math.max(m,cacheBytes)
    assert.deepEqual(calls,Array.from({length:bytes.length/width},(_,i)=>[i*width,width]))
    assert.equal(t.stats().indexedBytes,strict?bytes.length:0)
    assert.equal(t.stats().bytesRead,bytes.length)
    if (!strict && cacheBytes===65536) {
      await t.getRow(0)
      await t.validate()
      const count=calls.length
      await t.getRow(0)
      assert.equal(calls.length,count)
    }
  }
})

test('successful validation keeps the bulk buffer only for single-block loose rescans', async () => {
  const m=1048576, bytes=Buffer.alloc(2*m,'x'.repeat(126)+'\r\n')
  for (const strict of [false,true]) for (const size of [128,m,m+1,2*m]) {
    const calls=[]
    const t=new LazyTable({size,async read(p,n){
      calls.push([p,n])
      return bytes.subarray(p,p+n)
    }},{strict})
    const scan=size<=m ? [[0,size]] : [[0,m],[m,size-m]]
    const retained=!strict && size<=m ? size : 0
    for (let pass=1;pass<=2;pass++) {
      assert.equal(await t.validate(),Math.ceil(size/128))
      const repeat=pass===2 && !strict && size>m
      assert.deepEqual(calls,repeat ? [...scan,...scan] : scan)
      assert.equal(t.stats().reads,calls.length)
      assert.equal(t.stats().bytesRead,repeat ? size*2 : size)
      assert.equal(t.reader.bulkBuf?.buffer.byteLength ?? 0,retained)
    }
    await t.close()
  }
})

test('aborting a bulk read publishes only completed strict records and permits retry', async () => {
  const m=1048576, bytes=Buffer.from('a\r\n'+ 'x'.repeat(m)+'\r\nz')
  for (const strict of [false,true]) {
    const c=new AbortController(), calls=[]
    const t=new LazyTable({size:bytes.length,async read(p,n){
      calls.push([p,n])
      if (p===m) c.abort()
      return bytes.subarray(p,p+n)
    }},{strict})
    await assert.rejects(t.validate(c),{name:'AbortError'})
    assert.equal(t.stats().indexedBytes,strict?3:0)
    assert.equal(t.stats().indexedRows,strict?1:0)
    assert.equal(await t.validate(),3)
    assert.deepEqual(calls,[[0,m],[m,bytes.length-m],[m,bytes.length-m]])
    assert.equal(t.reader.bulkBuf,undefined)
    assert.deepEqual((await t.getRow(2)).cells,['z'])
  }
})

test('one-byte eviction still allows replacement during a post-validation read', async () => {
  const bytes=Buffer.from('abc\ndef\n')
  let replace
  const t=new LazyTable({size:bytes.length,async read(p,n){
    assert.equal(n,1)
    if (p===1 && replace) replace()
    return bytes.subarray(p,p+n)
  }},{cacheBytes:1,recentRows:1})
  await t.validate()
  assert.equal(t.stats().reads,bytes.length)
  const {id}=await t.getRow(0)
  replace=()=>t.replaceRow(id,['edited'])
  assert.deepEqual((await t.getRow(0)).cells,['edited'])
})

test('17-byte checkpoint capacity respects the requested recent row reservation', () => {
  for (const recentRows of [0,1,17,1000]) for (const extra of [24,33,34,50,51,1024,8388608]) {
    const indexBudgetBytes=24*recentRows+extra
    const size=2**30
    const t=new LazyTable({size,read:async()=>assert.fail()},{recentRows,indexBudgetBytes})
    assert.equal(t.stats().stride,Math.ceil(size/Math.floor(extra/17)))
    assert.ok(t.stats().indexBytes<=indexBudgetBytes)
  }
})

test('a replacement during a multi-slot cache miss wins over the original read', async () => {
  const bytes=Buffer.alloc(20*65536,'a'.repeat(126)+'\r\n')
  let edit
  const t=new LazyTable({size:bytes.length,async read(p,n){
    if (edit) {
      const run=edit
      edit=undefined
      run()
    }
    return bytes.subarray(p,p+n)
  }},{recentRows:2})
  const {id}=await t.getRow(0)
  await t.getRow(bytes.length/128-1)
  edit=()=>t.replaceRow(id,['replacement'])
  assert.deepEqual((await t.getRow(0)).cells,['replacement'])
  await t.close()
})

test('a cache hit protects the oldest block from the next eviction', async () => {
  const { Reader } = await import('./dist/source.js')
  const block=65536, size=17*block
  const r=new Reader({size,async read(p,n){return new Uint8Array(n).fill(p/block)}},block,size)
  for (let i=0;i<16;i++) await r.at(i*block)
  await r.at(0)
  await r.at(16*block)
  assert.equal((await r.at(0))[0],0)
  assert.equal(r.reads,17)
  assert.equal((await r.at(block))[0],1)
  assert.equal(r.reads,18)
})

import { Reader } from './dist/source.js'
import { Locator } from './dist/csv.js'
import { Dialect, Field, Record, invalid, checkEnd } from './dist/dialect.js'
import { mkdtemp, readFile, rm } from 'node:fs/promises'

function seeded(seed) {
  return n => Math.floor((seed = (Math.imul(seed,1664525)+1013904223) >>> 0) * n / 2**32)
}

test('checkedRange matches scalar transitions, error location and chunk boundaries', async () => {
  const pick = seeded(0x473a2991)
  for (let k=0;k<1200;k++) {
    const d = new Dialect([',','|','\t','#',' ','~'][pick(6)], k%7!==0)
    const bom = k%3===0 ? '\ufeff' : ''
    const prefix = k%2 ? 'ok\r\n'.repeat(1+pick(9)) : ''
    const from = pick(Buffer.byteLength(prefix)+1)
    const frontier = prefix ? Buffer.byteLength(bom+prefix) : 0
    const row = prefix.length/4
    const width = [1,2,3,7,31,4096,4103,65536][k%8]
    const line = 'abc'+d.delimiter+'"a""b\r\né中漢字🌍"\r\n'
    const body = Buffer.from(bom+prefix+line.repeat(width>=4096 ? 200 : pick(4))+
      'x'.repeat(pick(13))+d.delimiter+['"unfinished','"a"z','a"','x\r','"ä中"','é漢字',''][pick(7)])
    if (k%4===0 || k%4===1) {
      const start = Math.max(frontier,Buffer.byteLength(bom))
      for (let j=0;j<3;j++) body[start+pick(body.length-start)] = pick(256)
    }
    const to = k%5 ? body.length : from+pick(body.length-from+1)
    const reader = new Reader({size:body.length,async read(p,n){return body.subarray(p,p+n)}},width,body.length)
    const locator = new Locator(reader,body.length,24,0,d)
    async function* scalar() {
      let state=Field, p=from, count=row
      const skip = frontier || (await reader.hasBom(0) ? 3 : 0)
      for await (const chunk of reader.range(from,to)) {
        for (let i=Math.max(0,skip-p);i<chunk.length;i++) {
          state=d.transitions[state+chunk[i]]
          if (state>=Record) {
            if (state!==Record) invalid(state,count,p+i)
            count++
            state=Field
          }
        }
        p+=chunk.length
        if (p===body.length) checkEnd(state,count,p,d.strict)
        yield chunk
      }
    }
    async function collect(iter) {
      const chunks=[]
      try { for await (const chunk of iter) chunks.push(chunk) }
      catch(e) { return [chunks,e.name,e.message,e.code,e.rowIndex,e.byteOffset] }
      return [chunks]
    }
    assert.deepEqual(await collect(locator.checkedRange(from,to,frontier,row)),await collect(scalar()),'case '+k)
  }
})

test('every compact/full alignment returns the longest cached suffix in either load order', async () => {
  const size=4097*4098, bytes=Buffer.alloc(size)
  const source={size, async read(p,n){return bytes.subarray(p,p+Math.min(997,n))}}
  for (let i=1;i<=4096;i++) {
    const full=i*4097, compact=Math.floor(full/4096)*4096
    for (const reverse of [false,true]) {
      const r=new Reader(source,4097,size)
      const a=()=>r.at(compact,true), b=()=>r.at(full+4096)
      if (reverse) { await b(); await a() } else { await a(); await b() }
      for (const p of [compact,full,compact+4095,full+4096,compact,full]) {
        assert.equal((await r.at(p)).length,(p<full ? compact+4096 : full+4097)-p)
      }
      const right=compact+4096
      const other=new Reader(source,4097,size)
      const c=()=>other.at(right+4095,true), d=()=>other.at(full)
      if (reverse) { await d(); await c() } else { await c(); await d() }
      for (const p of [full,right,full+4096,right+4095,full,right]) {
        assert.equal((await other.at(p)).length,(p<right ? full+4097 : right+4096)-p)
      }
    }
  }
})

test('racing duplicate, covering and distinct loads choose victims on completion and drain on close', async () => {
  const size=3*1048576, pending=[]
  let closed=false
  const bytes=Buffer.alloc(size,1)
  const r=new Reader({size,async close(){closed=true},async read(p,n){
    await new Promise(resolve=>pending.push(resolve))
    assert.equal(closed,false)
    return bytes.subarray(p,p+n)
  }},65536,size)
  const requests=[r.at(4100,true),r.at(4100,true),r.at(0),r.at(70000),r.at(0,false,undefined,true)]
  // A compact view entirely inside a subsequently loaded full block.
  pending[1]()
  const held=await requests[1]
  pending[2]()
  await requests[2]
  pending[0]()
  assert.equal((await requests[0]).length,65536-4100)
  assert.equal((await r.at(4100)).length,65536-4100)
  assert.equal(r.bufs.length,2)
  const done=r.close()
  await assert.rejects(r.at(0),/Closed/)
  pending[4]()
  await requests[4]
  assert.equal(closed,false)
  pending[3]()
  await Promise.all([...requests,done])
  assert.equal(closed,true)
  assert.equal(r.bufs.length,3)
  assert.deepEqual(held,new Uint8Array(4092).fill(1))
})

test('retained cache backing stores stay bounded under mixed loads and eviction', async () => {
  const m=1048576, size=5*m+13
  const bytes=Buffer.alloc(size)
  for (let i=0;i<size;i++) bytes[i]=i%251
  for (const block of [1,4095,4096,5003,65536,1048575,m,m+73]) {
    const r=new Reader({size,async read(p,n){return bytes.subarray(p,p+Math.min(8111,n))}},block,size)
    const held=await r.at(0), bulk=await r.at(0,false,undefined,true)
    for (let i=1;i<=40;i++) {
      const p=(i*131101)%size
      const view=await r.at(p,i%3===0,undefined,i%11===0)
      assert.equal(Buffer.compare(view,bytes.subarray(p,p+view.length)),0)
      const stores=new Set([...r.bufs,r.lastBuf].map(b=>b.buffer))
      assert.ok([...stores].reduce((sum,b)=>sum+b.byteLength,0)<=Math.max(block,m))
      assert.equal(r.bulkBuf?.buffer.byteLength??0,block>=4096 && block<m ? Math.min(m,size-r.bulkBase) : 0)
    }
    for (const view of [held,bulk]) assert.equal(Buffer.compare(view,bytes.subarray(0,view.length)),0)
  }
})

test('index budgets at the hot-row cutoff include tiny sources and a split BOM', async () => {
  for (const indexBudgetBytes of [24,25,47,48,65,256,4095,65536]) {
    const cutoff=Math.floor(indexBudgetBytes/24)
    for (const size of [0,1,3,63,64,65,8193,Number.MAX_SAFE_INTEGER]) {
      const data=size===3 ? Buffer.from('\ufeff') : Buffer.alloc(Math.min(size,65),97)
      const source={size,async read(p,n){return data.subarray(p,p+n)}}
      const make=recentRows=>new LazyTable(source,{indexBudgetBytes,recentRows,cacheBytes:1,strict:true})
      assert.throws(()=>make(cutoff),RangeError)
      for (const hot of new Set([0,cutoff-1])) {
        const t=make(hot)
        assert.ok(t.stats().indexBytes<=indexBudgetBytes)
        if (size<=65) assert.equal(await t.validate(),size===0 || size===3 ? 0 : 1)
        await t.close()
      }
    }
  }
})

test('strict and loose validation after edits agree across abort, retry and late lookup', async () => {
  const m=1048576
  for (const suffix of ['last','"x"y','"a\xff','x\r']) {
    const bytes=Buffer.from('first\na\n"'+ 'x'.repeat(m)+'"\r\n'+suffix,'latin1')
    const results=[]
    for (const strict of [false,true]) {
      const c=new AbortController()
      const t=new LazyTable({size:bytes.length,async read(p,n){
        if (p===m) c.abort()
        return bytes.subarray(p,p+n)
      }},{strict})
      t.replaceRow((await t.getRow(0)).id,['new'])
      t.appendRow(['tail'])
      await assert.rejects(t.validate(c),{name:'AbortError'})
      assert.equal(t.stats().indexedBytes,strict ? 8 : 6)
      assert.equal(t.stats().indexedRows,strict ? 2 : 1)
      try { results.push(await t.validate()) }
      catch(e) {
        assert.equal(e.name,'CsvSyntaxError')
        results.push([e.code,e.rowIndex,e.byteOffset])
      }
      if (suffix==='last') {
        assert.equal(results.at(-1),4)
        assert.deepEqual((await t.getRow(3)).cells,['last'])
        assert.deepEqual((await t.getRow(4)).cells,['tail'])
      } else assert.equal(results.at(-1)[1],3)
      await t.close()
    }
    assert.deepEqual(results[0],results[1])
  }
})

test('seeded array model mixes edits, validation, aborts and stream/save snapshots',async()=>{
  const pick=seeded(0x98d0ae17)
  const dir=await mkdtemp('./.model-')
  try {
    for (let run=0;run<24;run++) {
      const model=Array.from({length:12},(_,i)=>['row'+i])
      const encode=()=>model.map(cells=>cells.map(s=>/[,"\n]/.test(s) ? '"'+s.replaceAll('"','""')+'"' : s).join(',')+'\n').join('')
      const t=table(encode(),{cacheBytes:[1,5,4097,65536][run%4],strict:!!(run%2),indexBudgetBytes:72,recentRows:run%3})
      for (let step=0;step<80;step++) {
        const i=pick(model.length), cells=['n'+step,['a,b','x"y','\n','中'][pick(4)]]
        const get=async()=>{
          const row=await t.getRow(i)
          assert.deepEqual(row.cells,model[i],run+'/'+step)
          return row.id
        }
        switch (pick(9)) {
          case 0: t.insertBefore(await get(),cells); model.splice(i,0,cells); break
          case 1: if (model.length>1) { t.deleteRow(await get()); model.splice(i,1) } break
          case 2: t.replaceRow(await get(),cells); model[i]=cells; break
          case 3: t.appendRow(cells); model.push(cells); break
          case 4: assert.equal(await t.validate(),12); break
          case 5: {
            const signal=AbortSignal.abort()
            await assert.rejects(pick(2) ? t.validate({signal}) : t.getRow(i,{signal}),{name:'AbortError'})
            break
          }
          case 6: {
            const file=dir+'/'+run+'-'+step
            await t.save(file)
            assert.equal(await readFile(file,'utf8'),encode(),file)
            break
          }
          case 7: {
            const expected=encode(), stream=t.stream()
            t.appendRow(cells)
            model.push(cells)
            assert.equal((await buffer(stream)).toString(),expected)
            break
          }
          default: await get()
        }
      }
      assert.equal((await buffer(t.stream())).toString(),encode())
      await t.close()
    }
  } finally { await rm(dir,{recursive:true,force:true}) }
})

test('held stream and reader bytes survive one-byte eviction and an in-flight replacement', async () => {
  const bytes=Buffer.from('abc\ndef\n')
  for (const strict of [false,true]) {
    let edit
    const t=new LazyTable({size:bytes.length,async read(p,n){
      if (p===1 && edit) edit()
      return bytes.subarray(p,p+n)
    }},{strict,cacheBytes:1,recentRows:1})
    const {id}=await t.getRow(0)
    const held=await t.reader.at(0)
    const snapshot=t.chunks()
    const first=(await snapshot.next()).value
    await t.validate()
    edit=()=>{ edit=undefined; t.replaceRow(id,['new']) }
    assert.deepEqual((await t.getRow(0)).cells,['new'])
    assert.equal(edit,undefined)
    const parts=[first]
    for await (const part of snapshot) parts.push(part)
    assert.deepEqual(Buffer.concat(parts),bytes)
    assert.equal(held[0],97)
    assert.equal((await buffer(t.stream())).toString(),'new\ndef\n')
    await t.close()
  }
})

test('close releases input blocks and index arrays but preserves final stats', async () => {
  const t=table('a\nb\n',{recentRows:2})
  await t.getRow(1)
  await t.validate()
  const stats=t.stats()
  assert.ok(t.reader.lastBuf && t.reader.bulkBuf && stats.indexBytes)
  await t.close()
  assert.deepEqual(t.stats(),stats)
  assert.equal(t.reader.bufs.length,0)
  assert.equal(t.reader.lastBuf,undefined)
  assert.equal(t.reader.bulkBuf,undefined)
  for (const a of [t.locator.fixed,t.locator.states,t.locator.recent]) assert.equal(a.byteLength,0)
  await assert.rejects(t.getRow(1),/Closed table/)
})

test('a huge cache setting bounds reads even on a virtual large input', async () => {
  const size=Number.MAX_SAFE_INTEGER
  const t=new LazyTable({size,async read(p,n) {
    assert.ok(n<=1048576)
    return new Uint8Array(n).fill(10)
  }},{cacheBytes:size,indexBudgetBytes:24})
  assert.deepEqual((await t.getRow(0)).cells,[''])
  await t.close()
})

test('two recent slots retain alternating rows with the same remainder', async () => {
  const input=Array.from({length:128},(_,i)=>String(i).padStart(9,'0')+'\n').join('')
  async function reads(recentRows) {
    const t=table(input,{cacheBytes:16,indexBudgetBytes:120,recentRows})
    await t.getRow(127)
    const before=t.stats().reads
    for(let i=0;i<64;i++) {
      const n=i%2 ? 127 : 125
      assert.equal(Number((await t.getRow(n)).cells[0]),n)
    }
    if(recentRows) assert.equal(t.stats().hits,63)
    await t.close()
    return t.stats().reads-before
  }
  assert.ok(await reads(2)<=await reads(0))
})

test('rows rejects IDs and next rejects misplaced ranges and arrays',async()=>{
  const t=table('abcd\nx\n')
  const {id}=await t.getRow(1)
  for(const value of [id,t.appendRow(['y'])])
    await assert.rejects(t.rows(value).next(),TypeError)
  for(const value of [{start:1},[]])
    await assert.rejects(t.rows().next(value),TypeError)
  await t.close()
})

test('readRow can encounter malformed CSV before establishing EOF',async()=>{
  const {readRow,CsvSyntaxError}=await import('lazy-csv/read')
  await assert.rejects(readRow(new Blob(['"oops']),9,{strict:true}),CsvSyntaxError)
  await assert.rejects(readRow(new Blob(['ok']),9,{strict:true}),RangeError)
})
