import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { LazyTable, withCsv } from 'lazy-csv'

function random(seed) {
  return n => {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0
    return Math.floor(seed*n/2**32)
  }
}
function memory(input,options={},short=Infinity) {
  const b=Buffer.from(input)
  return new LazyTable({size:b.length,read:async(p,n)=>b.subarray(p,p+Math.min(n,short))}, options)
}

// Independent whole-string grammar. Quoted content is matched before the
// unquoted suffix. The terminator is handled separately from the field.
function reference(input) {
  const rows=[]
  let p=input.startsWith('\uFEFF')?1:0
  const field=/(?:"((?:[^"]|"")*)")?([^,\n]*)(,|\n|$)/y
  while(p<input.length) {
    const row=[]
    for (;;) {
      field.lastIndex=p
      const [,quoted='',suffix,separator]=field.exec(input)
      p=field.lastIndex
      row.push(quoted.replaceAll('""','"')+(separator==='\n'?suffix.replace(/\r$/,''):suffix))
      if(separator!==',') break
    }
    rows.push(row)
  }
  return rows
}

test('seeded CSV grammar, exact pass-through and random restarts',async()=>{
  const rand=random(98123)
  const tokens=['','a','12"',' "x','"x""z"suffix','"\r\n"','"a,b"','孤😀','\r','"x"\t"', 'a\rb','""','a""','"\n"','\uFEFFz']
  for(let trial=0;trial<100;trial++) {
    let csv=rand(2)?'\uFEFF':''
    for(let n=1+rand(14);n>0;n--) {
      csv+=Array.from({length:1+rand(6)},()=>tokens[rand(tokens.length)]).join(',')
      if(n>1||rand(2)) csv+=rand(2)?'\r\n':'\n'
    }
    const expected=reference(csv)
    const hot=rand(4)
    const t=memory(csv,{cacheBytes:[1,2,7,64][rand(4)],indexBudgetBytes:24*(hot+1+rand(5)),recentRows:hot},1+rand(4))
    await assert.rejects(t.getRow(expected.length),RangeError)
    for(let i=expected.length-1;i>=0;i--) {
      for(const n of [i,rand(expected.length)]) assert.deepEqual((await t.getRow(n)).cells,expected[n],JSON.stringify(csv))
    }
    assert.deepEqual(await buffer(t.stream()),Buffer.from(csv))
    await t.close()
  }
})

test('large multiline field spanning many checkpoints',async()=>{
  const value='猫😀,\n"'.repeat(120000)
  const input='"'+value.replaceAll('"','""')+'",x\r\nend'
  const t=memory(input,{cacheBytes:4093,indexBudgetBytes:65536},701)
  assert.deepEqual((await t.getRow(1)).cells,['end'])
  assert.deepEqual((await t.getRow(0)).cells,[value,'x'])
  assert.deepEqual(await buffer(t.stream()),Buffer.from(input))
})

test('seeded 5000 mixed operations against a flat array and serialized bytes',async()=>{
  const rand=random(702)
  const rows=Array.from({length:350},(_,i)=>[String(i)])
  const serialize=()=>rows.map(row=>row.map(s=>s===''||/[",\r\n]/.test(s)?'"'+s.split('"').join('""')+'"':s).join(',')+'\n').join('')
  const t=memory(serialize(),{cacheBytes:97,recentRows:5,indexBudgetBytes:240})
  const first=await t.getRow(0)
  t.replaceRow(first.id,rows[0]=['early'])
  assert.equal(t.stats().indexedRows,1)
  for(let i=0;i<5000;i++) {
    const n=rand(rows.length)
    const row=await t.getRow(n)
    assert.deepEqual(row.cells,rows[n])
    const cells=[String(i),['','京','"x','a,b','line\n2','\r'][rand(6)]]
    const op=rand(100)
    if(op<22) {t.insertBefore(row.id,cells);rows.splice(n,0,cells)}
    else if(op<49) {t.deleteRow(row.id);rows.splice(n,1)}
    else if(op<73) {t.replaceRow(row.id,cells);rows[n]=cells}
    else if(op<90) {t.appendRow(cells);rows.push(cells)}
    else if(op<92) assert.equal((await buffer(t.stream())).toString(),serialize())
  }
  assert.equal((await buffer(t.stream())).toString(),serialize())
  for(let i=0;i<rows.length;i++) assert.deepEqual((await t.getRow(i)).cells,rows[i])
  await assert.rejects(t.getRow(rows.length),RangeError)
})

test('positional edits capture a reusable cell array before looking up the row', async () => {
  const { openBlob } = await import('lazy-csv/browser')
  const pick = random(0x4ce17b2d)
  const input = 'a\nb\nc\n'
  for (const table of [memory(input, { cacheBytes: 1 }), openBlob(new Blob([input]))]) {
    const model = await Array.fromAsync(table.rows())
    const cells = ['']
    for (let step = 0; step < 64; step++) {
      const i = pick(model.length)
      cells[0] = 'row' + step
      const requested = cells.slice()
      const insert = pick(2)
      const pending = insert ? table.insertBeforeAt(i, cells) : table.replaceRowAt(i, cells)
      cells[0] = 'next request'
      if (insert) model.splice(i, 0, { id: await pending, cells: requested })
      else {
        await pending
        model[i].cells = requested
      }
      assert.deepEqual(await table.getRow(i), model[i])
      if (step % 3 === 2 && model.length > 1) {
        const [removed] = model.splice(pick(model.length), 1)
        table.deleteRow(removed.id)
      }
    }
    assert.deepEqual(await Array.fromAsync(table.rows()), model)
    assert.equal(String(await buffer(table.stream())), model.map(r => r.cells[0] + '\n').join(''))
    await table.close()
  }
})

test('close during positional lookup prevents a prepared edit from committing', async () => {
  for (const method of ['insertBeforeAt', 'replaceRowAt']) {
    const table = memory('original')
    const pending = table[method](0, ['changed'])
    const closing = table.close()
    await assert.rejects(pending, /Closed table/)
    await closing
  }
})

test('short reads, transient failure and invalid responses do not poison the frontier',async()=>{
  const bytes=Buffer.from('one\ntwo\nthree')
  for(const bad of [()=>{throw Error('I/O')},()=>new Uint8Array(),()=>new Uint8Array(99)]) {
    let fail=true
    const t=new LazyTable({size:bytes.length,async read(p) {
      if(fail && p===6) {fail=false;return bad()}
      return bytes.subarray(p,p+1)
    }},{cacheBytes:2,indexBudgetBytes:24})
    await t.getRow(0)
    await assert.rejects(t.getRow(2))
    assert.equal(t.stats().indexedRows,1)
    assert.deepEqual((await t.getRow(2)).cells,['three'])
    assert.deepEqual(await buffer(t.stream()),bytes)
  }
})

test('parallel rows and streams observe their snapshots',async()=>{
  const input='a,b\n'.repeat(120)
  const t=memory(input,{cacheBytes:3,indexBudgetBytes:48,recentRows:1},1)
  const old=t.stream()
  t.replaceRow((await t.getRow(0)).id,['changed'])
  const [a,b,...rows]=await Promise.all([buffer(old),buffer(t.stream()),...[119,0,1,90].map(n=>t.getRow(n))])
  assert.equal(a.toString(),input)
  assert.equal(b.toString(),'changed\n'+input.slice(4))
  assert.deepEqual(rows.map(r=>r.cells[0]),['a','changed','a','a'])
})

test('deleting a prefix does not turn cell data into a BOM',async()=>{
  const t=memory('remove\n\uFEFFliteral,1\n',{cacheBytes:1})
  t.deleteRow((await t.getRow(0)).id)
  const out=await buffer(t.stream())
  assert.deepEqual(reference(out.toString()),[['\uFEFFliteral','1']])
})

test('reject sparse cells, missing anchors and malformed source reads',async()=>{
  const t=memory('a')
  assert.throws(()=>t.appendRow(new Array(1)),TypeError)
  assert.throws(()=>t.insertBefore(undefined,['x']))
  const malformed=new LazyTable({size:1,read:async()=>({})})
  await assert.rejects(malformed.getRow(0),/Invalid source read/)
})

test('close drains accepted requests and concurrent close callers await source close',async()=>{
  const started=Promise.withResolvers(), release=Promise.withResolvers()
  let done=false, calls=0
  const t=new LazyTable({size:1,read:async()=>Buffer.from('a'),
    async close(){calls++;started.resolve();await release.promise;done=true}})
  const pending=t.getRow(0)
  const closing=t.close()
  const again=t.close().then(()=>done)
  await assert.rejects(t.getRow(0),/Closed/)
  assert.throws(()=>t.stream(),/Closed/)
  assert.throws(()=>t.appendRow(['x']),/Closed/)
  assert.deepEqual((await pending).cells,['a'])
  await started.promise
  assert.equal(t.close(),closing)
  release.resolve()
  assert.equal(await again,true)
  await closing
  assert.equal(calls,1)
})

test('short seeks use a smaller block, replay from a compact cache stays exact',async()=>{
  const input='ab😀\n'.repeat(30000)
  const t=memory(input,{recentRows:16})
  await t.getRow(29999)
  const prev=t.stats().bytesRead
  assert.deepEqual((await t.getRow(1500)).cells,['ab😀'])
  assert.ok(t.stats().bytesRead-prev<=8192)
  assert.deepEqual((await t.getRow(1500)).cells,['ab😀'])
  assert.deepEqual(await buffer(t.stream()),Buffer.from(input))
})

test('parallel close waits for in-flight source reads and propagates close failure',async()=>{
  let release,started
  const gate=new Promise(r=>{release=r})
  const start=new Promise(r=>{started=r})
  let active=false
  const t=new LazyTable({size:1,async read(){
    active=true;started();await gate;active=false;return Uint8Array.of(120)
  },async close(){assert.equal(active,false);throw Error('close failed')}})
  const bytes=buffer(t.stream())
  await start
  const close=t.close()
  await new Promise(r=>setImmediate(r))
  release()
  await assert.rejects(close,/close failed/)
  await assert.rejects(t.close(),/close failed/)
  assert.equal((await bytes).toString(),'x')
})

test('stream failures leave the cache reusable, and chunks never alias it',async()=>{
  const input=Buffer.from('a\nb\nc\n')
  let fail=true
  const t=new LazyTable({size:input.length,async read(p,n){
    if(fail && p===2){fail=false;throw Error('transient error')}
    return input.subarray(p,p+n)
  }},{cacheBytes:2})
  await assert.rejects(buffer(t.stream()),/transient error/)
  const emitted=await buffer(t.stream())
  emitted.fill(0)
  assert.deepEqual((await t.getRow(2)).cells,['c'])
  assert.deepEqual(await buffer(t.stream()),input)
  await t.close()
})

test('large append batch, snapshot across flush and defensive cell copies',async()=>{
  const t=memory('')
  const cells=['東京,one']
  for(let i=0;i<10000;i++) t.appendRow(cells)
  cells[0]='mutated'
  const old=t.stream()
  t.deleteRow((await t.getRow(9999)).id)
  assert.equal((await buffer(old)).toString(),Array(10000).fill('"東京,one"').join('\n'))
  assert.equal((await buffer(t.stream())).toString(),Array(9999).fill('"東京,one"').join('\n'))
})

test('1000 edit histories preserve visible IDs, cells and serialized rows', async () => {
  const { openBlob } = await import('lazy-csv/browser')
  const pick = random(1800327)
  for (let run = 0; run < 1000; run++) {
    const bom = run % 2 ? '\uFEFF' : ''
    const eol = ['', '\n', '\r\n'][run % 3]
    const bytes = Buffer.from(bom + 'a\r\nb\nc' + eol)
    const table = new LazyTable({
      size: bytes.length, read: async (i,n) => bytes.subarray(i,i+n)
    }, { cacheBytes: 1 + pick(10), indexBudgetBytes: 96, recentRows: pick(3) })
    const model = []
    for (let i = 0; i < 3; i++) model.push(await table.getRow(i))
    const deleted = []
    for (let step = 0; step < 32; step++) {
      const i = pick(model.length)
      const cells = [String(step), ['x', '', '"', '\r', '\na', '\uFEFFz', '猫,犬'][pick(7)]]
      const op = model.length ? pick(6) : 0
      if (!op) model.push({ id: table.appendRow(cells), cells })
      else if (op <= 2) {
        let id = model[i].id
        for (let j = 0; j <= op; j++) {
          const inserted = [...cells, String(j)]
          id = table.insertBefore(id, inserted)
          model.splice(i, 0, { id, cells: inserted })
        }
        table.deleteRow(id)
        deleted.push(model.splice(i, 1)[0].id)
      } else if (op === 3) {
        table.deleteRow(model[i].id)
        deleted.push(model.splice(i, 1)[0].id)
      } else if (op === 4) {
        table.replaceRow(model[i].id, cells)
        model[i].cells = cells
      } else if (deleted.length) {
        const id = deleted[pick(deleted.length)]
        assert.throws(() => table.insertBefore(id, cells), /deleted/i)
        assert.throws(() => table.replaceRow(id, cells), /deleted/i)
        assert.throws(() => table.deleteRow(id), /deleted/i)
      }
      if (model.length) {
        const k = pick(model.length)
        assert.deepEqual(await table.getRow(k), model[k], String(run))
      }
    }
    assert.deepEqual(await Array.fromAsync(table.rows()), model, String(run))
    const saved = openBlob(new Blob([await buffer(table.stream())]), { strict: true })
    assert.deepEqual(await Array.fromAsync(saved.rows(), r => r.cells), model.map(r => r.cells), String(run))
    await saved.close()
    await table.close()
  }
})

test('repeated edits by ID match a flat array, stream bytes and reopened saves', async t => {
  const pick = random(0x5eb138c9)
  const dir = await mkdtemp(join(tmpdir(), 'csv-edits-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // Keep expected spellings independent of the writer, including untouched bare empties.
  const edits = [
    { cells: [''], raw: '""' },
    { cells: ['a,b', ''], raw: '"a,b",""' },
    { cells: ['"x"', '京\r\n北'], raw: '"""x""","京\r\n北"' },
    { cells: ['\uFEFF', 'z'], raw: '"\uFEFF",z' }
  ]
  for (let run = 0; run < 48; run++) {
    const bom = run % 2 ? '\uFEFF' : ''
    const final = ['', '\n', '\r\n'][run % 3]
    const model = [
      { cells: ['first', ''], raw: '"first",', end: '\r\n' },
      { cells: ['\uFEFFx', 'q"\nz'], raw: '\uFEFFx,"q""\nz"', end: '\n' },
      { cells: [''], raw: '', end: '\r\n' },
      { cells: ['last'], raw: 'last', end: final }
    ]
    function bytes() {
      // Tail rows share the file's final ending. Only the last may lack a separator.
      const body = model.map(({ raw, end }, i) =>
        raw + ((end ?? final) || (i + 1 < model.length ? '\n' : ''))).join('')
      const prefix = bom || (body.startsWith('\uFEFF') ? '\uFEFF' : '')
      return Buffer.from(prefix + body)
    }
    const table = memory(bytes(), { strict: !!(run & 4), cacheBytes: 1 + pick(7) })
    try {
      for (const [i, row] of model.entries()) row.id = (await table.getRow(i)).id
      for (let round = 0; round < 8; round++) {
        const label = 'run ' + run + ', round ' + round
        const i = pick(model.length)
        const target = model[i]
        const alias = (await table.getRow(i)).id
        assert.deepEqual(alias, target.id, label)
        for (const id of [target.id, alias]) {
          const edit = edits[pick(edits.length)]
          table.replaceRow(id, edit.cells)
          Object.assign(target, edit)
          assert.deepEqual((await table.getRow(i)).cells, edit.cells, label)
        }
        const edit = edits[pick(edits.length)]
        if (pick(2)) {
          const id = table.insertBefore(target.id, edit.cells)
          const end = target.end === '' ? '\n' : target.end
          model.splice(i, 0, { id, end, ...edit })
        } else {
          model.push({ id: table.appendRow(edit.cells), ...edit })
        }
        const expected = bytes(), snapshot = table.stream()
        const removed = pick(3) ? target : model[pick(model.length)]
        const id = removed === target ? alias : removed.id
        table.deleteRow(id)
        model.splice(model.indexOf(removed), 1)
        assert.throws(() => table.replaceRow(removed.id, edit.cells), /deleted/i, label)
        assert.throws(() => table.insertBefore(id, edit.cells), /deleted/i, label)
        assert.throws(() => table.deleteRow(removed.id), /deleted/i, label)
        assert.deepEqual(await buffer(snapshot), expected, label)
        assert.deepEqual(await Array.fromAsync(table.rows()), model.map(({ id, cells }) => ({ id, cells })), label)
        assert.deepEqual(await buffer(table.stream()), bytes(), label)
      }
      const file = join(dir, run + '.csv')
      await table.save(file)
      assert.deepEqual(await readFile(file), bytes(), 'save ' + run)
      const saved = await withCsv(file, csv => Array.fromAsync(csv.rows(), r => r.cells), { strict: true })
      assert.deepEqual(saved, model.map(r => r.cells), 'reopen ' + run)
    } finally { await table.close() }
  }
})

test('gate concurrent source reads across edits and close in every queue order', async () => {
  const input = Buffer.from('a\nb\nc\nd')
  function* orders(keys) {
    if (!keys) yield ''
    for (const k of keys)
      for (const rest of orders(keys.replace(k, ''))) yield k + rest
  }
  for (const order of orders('grvs')) {
    for (const edit of ['none','replace','insert','delete','append']) {
      for (const close of [false, true]) {
        const gate = Promise.withResolvers(), blocked = Promise.withResolvers()
        let holding = false, waiting = 0, closed = false
        const table = new LazyTable({
          size: input.length,
          async read(i,n) {
            assert.equal(closed, false)
            if (holding) {
              if (++waiting === 2) blocked.resolve()
              await gate.promise
              waiting--
            }
            return input.subarray(i,i+n)
          },
          async close() {
            assert.equal(waiting, 0)
            closed = true
          }
        }, { cacheBytes: 2, strict: true })
        const { id } = await table.getRow(1)
        await table.getRow(2)
        holding = true
        const iter = table.rows({ start: 1 })
        const ops = { g: () => table.getRow(1), r: () => iter.next(), v: () => table.validate(), s: () => buffer(table.stream()) }
        const jobs = {}
        for (const key of order) jobs[key] = ops[key]()
        const snapshot = jobs.s
        await blocked.promise
        if (edit === 'replace') table.replaceRow(id, ['X'])
        if (edit === 'insert') table.insertBefore(id, ['X'])
        if (edit === 'delete') table.deleteRow(id)
        if (edit === 'append') table.appendRow(['X'])
        const done = close && table.close()
        const structural = ['insert','delete','append'].includes(edit)
        const expected = { replace:'X', insert:'X', delete:'c' }[edit] ?? 'b'
        const row = structural
          ? assert.rejects(jobs.r, { name:'Error', message:/positions changed/ })
          : jobs.r.then(r => assert.deepEqual(r.value.cells, [expected]))
        gate.resolve()
        await Promise.all([row, jobs.g.then(r => assert.deepEqual(r.cells, [expected])),
          jobs.v.then(n => assert.equal(n, 4)), snapshot.then(b => assert.deepEqual(b, input), error => {
            assert.ok(close)
            assert.equal(error.constructor, Error)
            assert.match(error.message, /Closed table/)
          }), done])
        if (close) {
          await assert.rejects(table.getRow(0), /Closed table/)
          await assert.rejects(table.rows().next(), /Closed table/)
          await assert.rejects(table.validate(), /Closed table/)
          assert.throws(() => table.stream(), /Closed table/)
          assert.throws(() => table.deleteRow(id), /Closed table/)
        }
        await table.close()
      }
    }
  }
})

test('cancelling a blocked web stream preserves snapshots across seeded edits', async () => {
  const { LazyTable: WebTable } = await import('lazy-csv/browser')
  const pick = random(0x138e74b9)
  for (const strict of [false, true]) for (const fail of [false, true]) {
    const model = ['one', 'two', 'three']
    const serialize = () => Buffer.from(model.map(value => value + '\r\n').join(''))
    const input = serialize()
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    let blocked = false
    const table = new WebTable({
      size: input.length,
      async read(p) {
        if (!blocked && p === 1) {
          blocked = true
          started.resolve()
          await release.promise
          if (fail) throw Error('cancelled read failed')
        }
        return input.subarray(p, p + 1)
      }
    }, { strict, cacheBytes: 3 })
    const reader = table.stream().getReader()
    const pending = reader.read()
    await started.promise
    const cancelled = reader.cancel()
    const snapshots = []
    for (let step = 0; step < 32; step++) {
      if (step % 8 === 0) snapshots.push([table.stream(), serialize()])
      const i = pick(model.length), value = '京' + step
      switch (model.length ? pick(4) : 0) {
        case 0: table.appendRow([value]); model.push(value); break
        case 1: await table.insertBeforeAt(i, [value]); model.splice(i, 0, value); break
        case 2: await table.replaceRowAt(i, [value]); model[i] = value; break
        case 3: await table.deleteRowAt(i); model.splice(i, 1); break
      }
    }
    release.resolve()
    await cancelled
    assert.equal((await pending).done, true)
    for (const [stream, expected] of snapshots) assert.deepEqual(await buffer(stream), expected)
    assert.deepEqual(await buffer(table.stream()), serialize())
    assert.deepEqual(await Array.fromAsync(table.rows(), row => row.cells[0]), model)
    await table.close()
  }
})

test('breaking a Node stream leaves concurrent and later snapshots readable', async () => {
  const bytes = Buffer.from('a\n' + 'b'.repeat(100000))
  const table = new LazyTable({
    size: bytes.length, read: async (i,n) => bytes.subarray(i,i+n)
  }, { cacheBytes: 4096 })
  const id = table.appendRow(['old'])
  const saved = buffer(table.stream())
  const partial = table.stream()
  for await (const chunk of partial) {
    assert.ok(chunk.length && chunk.length < bytes.length)
    table.replaceRow(id, ['new'])
    break
  }
  assert.ok(partial.destroyed)
  assert.deepEqual(await saved, Buffer.concat([bytes, Buffer.from('\nold')]))
  assert.deepEqual(await buffer(table.stream()), Buffer.concat([bytes, Buffer.from('\nnew')]))
  await table.close()
})

test('indexed short row crossing a 4 KiB boundary keeps continuation reads compact',async()=>{
  const input=Buffer.from('a'.repeat(3999)+'\n'+'b'.repeat(199)+'\n'+'c\n'.repeat(40000))
  const t=new LazyTable({size:input.length,async read(offset,length){
    return input.subarray(offset,offset+length)
  }})
  await t.getRow(40001)
  const before=t.stats().bytesRead
  assert.deepEqual((await t.getRow(1)).cells,['b'.repeat(199)])
  assert.ok(t.stats().bytesRead-before<=3*4096)
  await t.close()
})

for (const [kind, token, code] of [
  ['quoted newline', 'x\ny', 'INVALID_UTF8'],
  ['escaped quote', '""', 'AFTER_QUOTE'],
  ['four-byte UTF-8', '😀', 'INVALID_UTF8']
]) {
  test(`strict queue recovery inside ${kind} across the first checkpoint`, {timeout:15000}, async () => {
    const pick = random(0x37c5a + token.length)
    for (const at of [63,64,65]) for (const shift of [-1,0,1])
    for (const bad of [false,true]) for (const fail of [false,true])
    for (const abort of [false,true]) {
      const label = JSON.stringify({kind,at,shift,bad,fail,abort})
      const data = Buffer.from('a\nb\n"' + 'p'.repeat(at-6) + token + 'z",c\r\nd\ne\nf\n')
      if (bad) data[at] = code === 'AFTER_QUOTE' ? 120 : 255
      const gate = Promise.withResolvers(), release = Promise.withResolvers()
      const failure = Error('transient'), reason = Error('obsolete')
      let armed = true, closes = 0
      const resumed = []
      const t = new LazyTable({size:data.length, async read(p,n) {
        assert.equal(closes,0)
        if (!armed) resumed.push(p)
        if (armed && p === at) {
          armed = false
          gate.resolve()
          await release.promise
          if (fail) throw failure
        }
        return data.subarray(p,p+n)
      }, async close(){ closes++ }}, {strict:true,cacheBytes:1})
      assert.equal(t.stats().stride,64)
      const fresh = memory(data,{strict:true,cacheBytes:128})
      const anchor = (await t.getRow(0)).id
      const edit = (table,id) => {
        if (shift < 0) table.deleteRow(id)
        else if (shift > 0) table.insertBefore(id,['new'])
        else table.replaceRow(id,['changed'])
      }
      edit(fresh,(await fresh.getRow(0)).id)
      const active = new AbortController(), waiting = new AbortController()
      const pending = t.getRow(4,active)
      await gate.promise
      const queued = t.getRow(3,waiting)
      const order = Array.from({length:6+shift},(_,i)=>i)
      for (let i=order.length-1;i>0;i--) {
        const j = pick(i+1)
        ;[order[i],order[j]] = [order[j],order[i]]
      }
      const replay = table => [table.validate(),table.getRow(4),table.getRow(2+shift),
        ...order.map(i=>table.getRow(i)),table.validate()]
      const results = Promise.allSettled([pending,queued,...replay(t)])
      edit(t,anchor)
      waiting.abort(reason)
      if (abort) active.abort(reason)
      const drain = pick(2)
      const closing = drain && t.close()
      if (drain) await assert.rejects(t.getRow(0),/Closed table/)
      assert.equal(closes,0)
      release.resolve()
      const [first,skipped,...actual] = await results
      assert.equal(skipped.reason,reason,label)
      if (abort) assert.equal(first.reason,reason,label)
      else if (fail && !shift) assert.equal(first.reason,failure,label)
      if (abort || fail) assert.equal(resumed[0],4,label)
      const expected = await Promise.allSettled(replay(fresh))
      const check = (result,syntax) => {
        if (!syntax) {
          assert.equal(result.status,'fulfilled',label)
          return result.value
        }
        const e = result.reason
        assert.deepEqual([e?.name,e?.code,e?.rowIndex,e?.byteOffset],
          ['CsvSyntaxError',code,2,at],label)
      }
      if (!abort && (!fail || shift))
        assert.deepEqual(check(first,bad),check(expected[1],bad),label)
      for (const [i,n] of [null,4,2+shift,...order,null].entries()) {
        const syntax = bad && (n===null || n>=2+shift)
        const value = check(actual[i],syntax)
        assert.deepEqual(value,check(expected[i],syntax),label)
        if (!bad && n===null) assert.equal(value,6,label)
      }
      await (closing || t.close())
      await assert.rejects(t.validate(),/Closed table/)
      assert.equal(closes,1)
      await fresh.close()
    }
  })
}

test('read and browser agree with a cell model before edits and after streaming', async () => {
  const { openBlob: read } = await import('lazy-csv/read')
  const { openBlob: edit } = await import('lazy-csv/browser')
  const pick = random(0xdec29)
  const tokens = ['', 'x', '😀', '"', '\r', 'a\nb', '\uFEFF', 'a'.repeat(67)]
  for (let trial = 0; trial < 80; trial++) {
    const delimiter = [',', '\t', '|', ' ', ';'][trial % 5]
    const options = { delimiter, strict: !!(trial & 1), cacheBytes: [1, 3, 17, 4096][pick(4)],
      recentRows: pick(4), indexBudgetBytes: 128 }
    const cells = () => Array.from({length: 1 + pick(4)}, () =>
      pick(5) ? tokens[pick(tokens.length)] : delimiter)
    const model = Array.from({length: trial % 16}, cells)
    const input = model.map((row, i) => row.map(s =>
      s && !/["\r\n\uFEFF]/.test(s) && s !== delimiter && pick(2)
        ? s : '"' + s.replaceAll('"', '""') + '"'
    ).join(delimiter) + (i === model.length - 1 && pick(2) ? '' : pick(2) ? '\r\n' : '\n'))
    const blob = new Blob([pick(2) ? '\uFEFF' : '', ...input])
    const original = read(blob, options), table = edit(blob, options)
    const count = model.length
    async function check(t) {
      const rows = await Array.fromAsync(t.rows())
      assert.deepEqual(rows.map(r => r.cells), model, 'trial ' + trial)
      await assert.rejects(t.getRow(model.length), RangeError)
      return rows.map(r => r.id)
    }
    const ids = await check(table)
    assert.deepEqual(await check(original), ids)
    assert.equal(await original.validate(), count)
    await original.close()
    for (let step = 0; step < 32; step++) {
      const i = pick(ids.length), row = cells()
      switch (ids.length ? pick(4) : 0) {
        case 0:
          ids.push(table.appendRow(row))
          model.push(row)
          break
        case 1:
          ids.splice(i, 0, table.insertBefore(ids[i], row))
          model.splice(i, 0, row)
          break
        case 2:
          table.replaceRow(ids[i], row)
          model[i] = row
          break
        case 3:
          table.deleteRow(ids.splice(i, 1)[0])
          model.splice(i, 1)
      }
      if (ids.length) {
        const j = pick(ids.length)
        assert.deepEqual(await table.getRow(j), {id: ids[j], cells: model[j]})
      }
    }
    assert.equal(await table.validate(), count)
    assert.deepEqual(await check(table), ids)
    const reopened = read(await new Response(table.stream()).blob(), options)
    await check(reopened)
    assert.equal(await reopened.validate(), model.length)
    await Promise.all([table.close(), reopened.close()])
  }
})
