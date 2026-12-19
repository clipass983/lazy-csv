import { mkdtemp, open, rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const { LazyTable, openCsv } = await import(process.argv[2] ? pathToFileURL(process.argv[2]) : 'lazytable')
const now = () => performance.now()
function report(label,start,t,prev=0) {
  console.log(label, (now()-start).toFixed(2),'ms', t.stats().bytesRead-prev,'bytes',process.resourceUsage().maxRSS,'KiB peak')
}
const bytes=Buffer.from('x\n'.repeat(10000))
const t=new LazyTable({size:bytes.length,read:async(p,n)=>bytes.subarray(p,p+n)})
const ids=[]
for(let i=0;i<10000;i++) ids.push((await t.getRow(i)).id)
let start=now()
for(let i=0;i<6000;i++) {
  if(i%2) t.deleteRow(ids[i])
  else t.insertBefore(ids[i],['z'])
  assert.equal((await t.getRow(9999)).id.start, i%2?19998:19996)
}
report('structural',start,t,bytes.length)
start=now()
for(let i=0;i<50000;i++) t.appendRow(['a'])
report('append',start,t,bytes.length)
start=now()
let total=0
for await(const chunk of t.stream()) total+=chunk.length
assert.equal(total,120000)
report('edited stream',start,t,bytes.length)
await t.close()

const dir=await mkdtemp('./lazy-final-')
try {
  const file=dir+'/test.csv'
  const fd=await open(file,'w')
  const block=Buffer.from(('東京,"a""b\nx",'+ 'z'.repeat(46)+'\r\n').repeat(16384))
  try { for(let i=0;i<64;i++) await fd.writeFile(block) }
  finally { await fd.close() }
  start=now()
  const f=await openCsv(file)
  const last=await f.getRow(1048575)
  assert.equal(last.id.end,67108864)
  report('scan',start,f)
  let prev=f.stats().bytesRead
  start=now()
  let seed=13
  for(let i=0;i<1000;i++) {
    seed=(Math.imul(1664525,seed)+1013904223)>>>0
    const n=seed>>>12
    assert.equal((await f.getRow(n)).id.start,n*64)
  }
  report('random',start,f,prev)
  prev=f.stats().bytesRead
  start=now()
  total=0
  for await(const chunk of f.stream()) total+=chunk.length
  assert.equal(total,67108864)
  report('export',start,f,prev)
  await f.close()
} finally { await rm(dir,{recursive:true,force:true}) }
