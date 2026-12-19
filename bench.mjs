import { mkdtempSync, openSync, writeSync, closeSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { openCsv } from 'lazytable'
import assert from 'node:assert/strict'
const now = () => performance.now()
const [file, mode, slots] = process.argv.slice(2)
if (!file) {
  const dir = mkdtempSync('./lazy-')
  try {
    const path = dir+'/data.csv'
    const block = Buffer.from(('東京,"a""b\nx",'+ 'z'.repeat(46)+'\r\n').repeat(16384))
    assert.equal(block.length, 1048576)
    function run(mode, hot) {
      const p = spawnSync(process.execPath,[import.meta.filename,path,mode,hot],{stdio:'inherit'})
      assert.equal(p.status,0)
    }
    for (const mb of ((process.env.PREFIX_ONLY || process.env.FULL_ONLY) ? [10240] : (process.env.SMALL_ONLY || process.env.EXPORT_ONLY) ? [64] : [64,10240])) {
      const fd = openSync(path,'w')
      try {
        for(let i=0;i<mb;i++) {
          let offset=0
          while(offset<block.length) {
            const written=writeSync(fd,block,offset,block.length-offset)
            assert.ok(written>0)
            offset+=written
          }
        }
      } finally { closeSync(fd) }
      console.log(statSync(path).size)
      if (mb===64) run('export',0)
      if (mb===10240) {
        if (!process.env.FULL_ONLY) run('prefix',0)
        if (!process.env.PREFIX_ONLY) run('full',0)
      }
      else if (!process.env.EXPORT_ONLY) for (const mode of ['focus','move','random','sequence'])
        for (const hot of [0,256,256,0]) run(mode,hot)
    }
  } finally { rmSync(dir,{recursive:true,force:true}) }
} else {
  const start = now()
  const t = await openCsv(file,['prefix','export','full'].includes(mode)?{}:{
    indexBudgetBytes:24576,cacheBytes:4096,recentRows:+slots
  })
  if (mode==='full') {
    const size = statSync(file).size
    const last = await t.getRow(size/64-1)
    assert.equal(last.id.end,size)
    assert.deepEqual(last.cells,['東京','a"b\nx','z'.repeat(46)])
    const b = t.stats()
    console.log('last',{ms:now()-start,...b,rssKiB:process.resourceUsage().maxRSS})
    t.replaceRow(last.id,['Tokyo','42'])
    const begin = now()
    let length=0, suffix=Buffer.alloc(0)
    for await (const chunk of t.stream()) {
      length+=chunk.length
      suffix=chunk.length>=10 ? chunk.subarray(-10) : Buffer.concat([suffix,chunk]).subarray(-10)
    }
    assert.equal(length,size-64+10)
    assert.equal(suffix.toString(),'Tokyo,42\r\n')
    console.log('output',{ms:now()-begin,length,read:t.stats().bytesRead-b.bytesRead,
      rssKiB:process.resourceUsage().maxRSS})
  } else if (mode==='export') {
    t.replaceRow((await t.getRow(10)).id,['Tokyo','42'])
    let length=0
    const prefix=[]
    for await (const chunk of t.stream()) {
      if (length<704) prefix.push(chunk)
      length+=chunk.length
    }
    assert.equal(length,67108864-64+10)
    assert.equal(Buffer.concat(prefix).subarray(640,650).toString(),'Tokyo,42\r\n')
    console.log({length,ms:now()-start,...t.stats(),rssKiB:process.resourceUsage().maxRSS})
  } else if (mode==='prefix') {
    t.replaceRow((await t.getRow(10)).id,['Tokyo','42'])
    const edit = now()-start
    const stream = t.stream()
    let first
    for await(const chunk of stream) { first=chunk.length; break }
    console.log({edit,first,ms:now()-start,...t.stats(),rssKiB:process.resourceUsage().maxRSS})
  } else {
    const N = 1048576
    await t.getRow(N-1)
    const build = now()-start
    const b = t.stats()
    let seed=123
    const times=[]
    const begin=now()
    for(let i=0;i<2000;i++) {
      seed=(Math.imul(seed,1664525)+1013904223)>>>0
      const u=seed/2**32
      const n=mode==='sequence'?i:mode==='random'?Math.floor(u*N):
        12345+Math.floor(u*128)+(mode==='move'?Math.floor(i/250)*100000:0)
      const a=now()
      const row=await t.getRow(n)
      times.push(now()-a)
      assert.equal(row.id.start,n*64)
    }
    const elapsed=now()-begin
    const e=t.stats()
    times.sort((a,b)=>a-b)
    console.log(mode,slots,b.stride,b.bytesRead,build.toFixed(1),e.bytesRead-b.bytesRead,
      e.parsedBytes-b.parsedBytes,e.hits,elapsed.toFixed(1),times[1899].toFixed(3),process.resourceUsage().maxRSS)
  }
  await t.close()
}
