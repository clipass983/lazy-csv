import test from 'node:test'
import assert from 'node:assert/strict'
import { buffer } from 'node:stream/consumers'
import { LazyTable } from 'lazy-csv'
const text = async stream => (await buffer(stream)).toString()

function table(s, block=3, stride=4, hot=0) {
  const bytes=Buffer.from(s)
  return new LazyTable({
    size: bytes.length,
    async read(p,n) { return bytes.subarray(p,p+Math.min(n,5)) }
  },{cacheBytes:block,indexBudgetBytes:24*(hot+Math.ceil(bytes.length/stride)+1),recentRows:hot})
}

const csv='\uFEFF"京😀","x""y\r\nz",\r\n\nA,"B,C"\n"終"'
test('restart across all byte boundaries and short reads',async()=>{
  const expected=[['京😀','x"y\r\nz',''],[''],['A','B,C'],['終']]
  for(let block=1;block<=12;block++) for(let stride=1;stride<=16;stride++) {
    const t=table(csv,block,stride)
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
  assert.match(await read('LICENSE'),/Copyright \(c\) 2026 clipasu/)
  assert.equal(pkg.scripts.prepare,'npm run build')
  const examples=await Promise.all(['README.md','README.ja.md'].map(async name=>
    (await read(name)).split('```js')[1].split('```')[0]))
  assert.equal(examples[0],examples[1])
  assert.match(examples[0],/appendRow/)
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
