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

test('source row limit protects allocation and supplies an editable original ID',async()=>{
  const {RowTooLargeError}=await import('lazy-csv')
  const huge='\uFEFF"'+('猫\n'.repeat(300000))+'"\r\n'
  const input=huge+'last'
  const t=table(input,{cacheBytes:1024,maxRowBytes:4})
  let id
  await assert.rejects(t.getRow(0),e=>{
    assert.ok(e instanceof RowTooLargeError)
    assert.equal(e.bytes,Buffer.byteLength(huge))
    assert.equal(e.limit,4)
    id=e.id
    return true
  })
  assert.equal(t.stats().bytesRead,Buffer.byteLength(input))
  assert.deepEqual((await t.getRow(1)).cells,['last'])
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
  for(const op of ['insert','append','delete']) {
    const t=table('a\nb')
    const it=t.rows()
    const {id}=(await it.next()).value
    if(op==='insert') t.insertBefore(id,['x'])
    if(op==='append') t.appendRow(['z'])
    if(op==='delete') t.deleteRow(id)
    await assert.rejects(it.next(),/positions changed/)
  }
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
      else await assert.rejects(pending,e=>e===(mode==='current'?failure:reason))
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
    assert.throws(() => table('x', { recentRows, indexBudgetBytes: min - 1 }), RangeError)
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
