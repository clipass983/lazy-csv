import assert from 'node:assert/strict'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const { openCsv, LazyTable } = await import(process.argv[2] ? pathToFileURL(process.argv[2]) : 'lazytable')
const now = () => performance.now()
const peak = () => process.resourceUsage().maxRSS
const empty = () => new LazyTable({ size:0, read:async()=>assert.fail() })
const table = empty()
const ids = []
let start = now()
for (let i=0;i<50000;i++) ids.push(table.appendRow(['a']))
console.log('append', (now()-start).toFixed(2), peak())
start = now()
for (let i=0;i<2000;i++) table.replaceRow(ids[49999-i], [String(i)])
console.log('tail replace', (now()-start).toFixed(2), peak())
assert.deepEqual((await table.getRow(48000)).cells,['1999'])
await table.close()

const dir = await mkdtemp('./lazy-range-')
try {
  const path = dir+'/records.csv'
  const fd = await open(path,'w')
  const block = Buffer.from(('東京,"a""b\nx",'+ 'z'.repeat(46)+'\r\n').repeat(16384))
  assert.equal(block.length,1048576)
  try {
    for (let i=0;i<8;i++) await fd.writeFile(block)
  } finally { await fd.close() }
  const t=await openCsv(path,{indexBudgetBytes:3072,cacheBytes:4096})
  const last=await t.getRow(131071)
  assert.equal(last.id.end,8388608)
  for (const method of ['getRow','rows']) {
    if (method==='rows' && !t.rows) continue
    await t.getRow(131071)
    const before=t.stats()
    start=now()
    let n=32768
    if (method==='getRow') {
      for (;n<36864;n++) assert.equal((await t.getRow(n)).id.start,n*64)
    } else {
      for await (const row of t.rows({start:n,end:36864})) assert.equal(row.id.start,n++*64)
    }
    assert.equal(n,36864)
    const after=t.stats()
    console.log(method,(now()-start).toFixed(2),after.bytesRead-before.bytesRead,
      after.parsedBytes-before.parsedBytes,after.reads-before.reads,peak())
  }
  await t.close()
} finally { await rm(dir,{recursive:true,force:true}) }
