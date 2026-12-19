import { mkdtemp, open, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const [baseline,file,mode]=process.argv.slice(2)
const size=32*1024**2
if (!file) {
  const dir=await mkdtemp('./lazy-dialect-')
  try {
    const path=dir+'/data.csv'
    const block=Buffer.from(('東京,"a""b\nx",'+ 'z'.repeat(46)+'\r\n').repeat(16384))
    assert.equal(block.length,1048576)
    const fd=await open(path,'w')
    try {
      for(let i=0;i<size/block.length;i++) await fd.writeFile(block)
    } finally {await fd.close()}
    const cases=['default','strict','validate']
    if(baseline) cases.unshift('baseline')
    for(const test of [...cases,...cases.reverse()]) {
      const child=spawnSync(process.execPath,[import.meta.filename,baseline??'',path,test],{stdio:'inherit'})
      assert.equal(child.status,0)
    }
  } finally {await rm(dir,{recursive:true,force:true})}
} else {
  const {openCsv}=await import(mode==='baseline'?pathToFileURL(baseline):'lazytable')
  const now=()=>performance.now()
  const begin=now()
  const t=await openCsv(file,mode==='baseline'||mode==='default'?{}:{strict:true})
  try {
    if(mode==='validate') assert.equal(await t.validate(),size/64)
    else assert.equal((await t.getRow(size/64-1)).id.end,size)
    const ms=now()-begin
    const before=t.stats()
    assert.equal(before.indexedRows,size/64)
    if(mode==='validate') {
      assert.equal(await t.validate(),size/64)
      assert.equal(t.stats().bytesRead,before.bytesRead)
    }
    console.log(mode,ms.toFixed(2),'ms',before.bytesRead,'B',before.indexBytes,'index B',
      process.resourceUsage().maxRSS,'KiB peak')
  } finally {await t.close()}
}
