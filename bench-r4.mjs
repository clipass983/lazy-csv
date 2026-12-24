// node --expose-gc bench-r4.mjs dist read|write|encode plain|mixed
import assert from 'node:assert/strict'
import { unlink, stat } from 'node:fs/promises'
const [, , dir = 'dist', mode = 'read', shape = 'plain'] = process.argv
const { LazyTable } = await import(`./${dir}/index.js`)
const { Dialect } = await import(`./${dir}/dialect.js`)
const mixed = shape === 'mixed'
const line = mixed ? '東京,"a""b\nx",' + 'z'.repeat(46)+'\r\n' : 'x'.repeat(61)+',b\n'
const count = mode === 'read' ? 524288 : 50000
const bytes = Buffer.from(line.repeat(count))
assert.equal(bytes.length, count*64)
const t = new LazyTable({ size: bytes.length, async read(p,n){ return bytes.subarray(p,p+n) } }, {strict:mixed})
const metrics = {}
async function time(key, run) {
  global.gc()
  const start = performance.now()
  await run()
  metrics[key] = +(performance.now()-start).toFixed(3)
}
async function drain(table = t) {
  let size = 0
  for await (const chunk of table.stream()) size += chunk.length
  return size
}
if (mode === 'read') {
  await time('first',async()=>assert.equal((await t.getRow(count-1)).id.end,bytes.length))
  await time('seq',async()=>{
    let i=0
    for await (const row of t.rows({start:100,end:50100})) assert.equal(row.id.index,100+i++)
    assert.equal(i,50000)
  })
  await time('reverse',async()=>{
    for(let i=49999;i>=0;i--) assert.equal((await t.getRow(i)).id.index,i)
  })
  let seed=13
  await time('random',async()=>{
    for(let i=0;i<12000;i++){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0
      assert.equal((await t.getRow(seed>>>13)).id.index,seed>>>13)
    }
  })
  metrics.readBytes=t.stats().bytesRead
} else if(mode==='encode'){
  const d=new Dialect()
  for(const [key,cells] of Object.entries({plain:['abc','def'], delimiter:['a,b','東京\n'], quotes:['a"b','c"d']})){
    let length=0
    await time(key,()=>{for(let i=0;i<500000;i++) length+=d.encode(cells).length})
    assert.equal(length,500000*d.encode(cells).length)
    // Fresh table per shape so appended rows do not accumulate across shapes.
    const table = new LazyTable({ size: bytes.length, async read(p,n){ return bytes.subarray(p,p+n) } }, {strict:mixed})
    for(let i=0;i<50000;i++) table.appendRow(cells)
    let streamed
    await time(key+'Stream',async()=>{ streamed = await drain(table) })
    metrics[key+'StreamBytes'] = streamed
    await table.close()
  }
} else {
  const ids=[]
  for await(const row of t.rows()) ids.push(row.id)
  await time('edit',()=>{
    for(let i=0;i<count;i++){
      if(mixed && i%3===0) t.insertBefore(ids[i],['add'])
      else if(i%2) t.deleteRow(ids[i])
      else t.replaceRow(ids[i],['new','x'])
    }
  })
  let held
  global.gc()
  const heap=process.memoryUsage().heapUsed
  held=t.stream()
  global.gc()
  metrics.snapshotKB=Math.round((process.memoryUsage().heapUsed-heap)/1000)
  held.destroy()
  await time('snapshots',()=>{for(let i=0;i<12;i++) t.stream().destroy()})
  let size
  await time('stream',async()=>{size=await drain()})
  const path=`./r4-${process.pid}.csv`
  await time('save',()=>t.save(path))
  try { assert.equal((await stat(path)).size,size) } finally { await unlink(path) }
}
await t.close()
console.log(JSON.stringify({dir,mode,shape,metrics}))
