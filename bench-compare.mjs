// From project root: npm run build && node bench-compare.mjs
// Set BENCH_OUTPUT to choose a new results file. Revisions use content hashes even outside Git.
// Optional BEFORE=./before/dist/index.js node bench-compare.mjs (same API).
// One file at a time, warm OS cache expected. Fresh worker per trial, rotating order.
// First = open through decoded last row (known ordinal), including all preprocessing.
// Then 256 (huge 8) seeded lookups, replace that last row by handle, drain to SHA-256.
// No fsync or disk output. Plain controls require unquoted comma fields and final LF.
// Full materializes all cells; offset scans LF only and decodes requested records.
// Parsed B = locator counter vs LF scan + requested CSV spans vs full split input.
// Counts exclude output serialization and aren't equivalent units of CPU work.
import fs from 'node:fs'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const MiB = 2 ** 20
const cases = [['fixed', 1/16], ['japanese',16], ['mixed',16], ['huge',16],
  ['fixed',16], ['variable',256], ['fixed',1024]]
function random(seed) {
  return n => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) % n
  }
}
function generate(path, shape, size) {
  const rand = random(0x5ab192), expected = createHash('sha256')
  const fd = fs.openSync(path,'wx')
  let rows = 0, left = size, batch = '', last
  try {
    while (left) {
      const city = ['東京','京都','札幌','福岡'][rand(4)]
      const note = shape === 'japanese' ? city + '配送済み'.repeat(1+rand(9))
        : shape === 'mixed' ? '"' + city + ', order\n""ready"" 🚚"'
        : 'parcel-' + rand(1e9)
      const prefix = [rows++, 1609459200+rand(1e8), rand(100000), note, ''].join(',')
      const width = shape === 'fixed' ? 256 : shape === 'huge' ? left
        : left <= 512 ? left : 192 + rand(192)
      const line = prefix + 'x'.repeat(width-1-Buffer.byteLength(prefix)) + '\n'
      left -= width
      if (!left) {
        last = createHash('sha256').update(line).digest('hex')
        expected.update(batch).update('updated,1,2,done,x\n')
      }
      batch += line
      if (!left || batch.length >= MiB) {
        if (left) expected.update(batch)
        fs.writeFileSync(fd,batch)
        batch = ''
      }
    }
  } finally { fs.closeSync(fd) }
  assert.equal(fs.statSync(path).size,size)
  return { rows, last, digest: expected.digest('hex') }
}
function summary(a) {
  const b = a.toSorted((x,y)=>x-y), q = p => b[Math.ceil(p*b.length)-1]
  return {mean:a.reduce((x,y)=>x+y)/a.length, median:(q(.5)+b[b.length>>1])/2,
    p95:q(.95), p99:q(.99)}
}
async function trial({path,shape,size,rows,last,digest,method}) {
  const lazy = ['after','before'].includes(method)
  const api = lazy && await import(method === 'after' ? './dist/index.js' : process.env.BEFORE)
  const rand = random(0x8a321)
  const queries = Array.from({length:shape==='huge'?8:256},()=>rand(rows))
  let table, fd, data, offsets, bytesRead=0, parsedBytes=0, buildMs=null
  const counters = () => lazy ? table.stats() : {bytesRead,parsedBytes,indexBytes: offsets?.byteLength ?? 0}
  function read(start,n) {
    const buf = Buffer.allocUnsafe(n)
    for (let i=0;i<n;) {
      const got = fs.readSync(fd,buf,i,n-i,start+i)
      if (!got) throw Error('short input')
      bytesRead += got
      i += got
    }
    return buf
  }
  function lookup(i) {
    if (lazy) return table.getRow(i)
    if (data) return {cells:data[i],id:i}
    const n = offsets[i+1]-offsets[i]
    parsedBytes += n
    return {cells:read(offsets[i],n).toString('utf8',0,n-1).split(','),id:i}
  }
  global.gc()
  const initial = process.memoryUsage()
  const start = performance.now()
  if (lazy) table = await api.openCsv(path)
  else if (method === 'full') {
    data = fs.readFileSync(path,'utf8').split('\n')
    data.pop()
    for (let i=0;i<data.length;i++) data[i]=data[i].split(',')
    bytesRead = parsedBytes = size
    buildMs = performance.now()-start
    assert.equal(data.length,rows)
  } else {
    fd = fs.openSync(path,'r')
    offsets = new Uint32Array(rows+1)
    let j=0
    for (let pos=0;pos<size;pos+=65536) {
      const block=read(pos,Math.min(65536,size-pos))
      for (let i=block.indexOf(10);i>=0;i=block.indexOf(10,i+1)) offsets[++j]=pos+i+1
    }
    parsedBytes=size
    buildMs=performance.now()-start
    assert.equal(j,rows)
  }
  const target=await lookup(rows-1)
  const firstMs=performance.now()-start, first=counters(), memory=process.memoryUsage()
  const encoded = target.cells.map(s=>/[",\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s).join(',')+'\n'
  assert.equal(createHash('sha256').update(encoded).digest('hex'),last)
  const samples=[]
  for (const i of queries) {
    const t=performance.now()
    const row=await lookup(i)
    samples.push(performance.now()-t)
    assert.equal(row.cells[0],String(i))
    assert.equal(row.cells.length,5)
  }
  const accessed=counters()
  const replacement=['updated','1','2','done','x']
  let patch
  const t=performance.now()
  if (lazy) table.replaceRow(target.id,replacement)
  else if (data) data[target.id]=replacement
  else patch={at:offsets[target.id],cells:replacement}
  const editMs=performance.now()-t, edited=counters()
  const hash=createHash('sha256')
  let outputBytes=0
  function sink(buf) { hash.update(buf); outputBytes+=buf.length }
  const out=performance.now()
  if (lazy) {
    for await (const chunk of table.stream()) sink(chunk)
  } else if (data) {
    let batch=''
    for (const row of data) {
      batch+=row.join(',')+'\n'
      if (batch.length>=65536) { sink(Buffer.from(batch)); batch='' }
    }
    sink(Buffer.from(batch))
  } else {
    for (let p=0;p<patch.at;p+=65536) sink(read(p,Math.min(65536,patch.at-p)))
    sink(Buffer.from(patch.cells.join(',')+'\n'))
  }
  assert.equal(hash.digest('hex'),digest)
  const outputMs=performance.now()-out, drained=counters()
  if (lazy) await table.close()
  if (fd!==undefined) fs.closeSync(fd)
  return {method,firstMs,buildMs,firstMiBs:size/MiB*1000/firstMs,first,initial,memory,
    reaccessMs:summary(samples),samples,accessed,editMs,edited,outputBytes,outputMs,
    outputMiBs:outputBytes/MiB*1000/outputMs,drained,peakKiB:process.resourceUsage().maxRSS}
}
if (process.argv[2]) fs.writeFileSync(process.argv[3],JSON.stringify(await trial(JSON.parse(process.argv[2]))),{flag:'wx'})
else {
  const output=process.env.BENCH_OUTPUT ?? 'bench-compare.'+Date.now()+'.json'
  function revision(dir, extension) {
    const hash=createHash('sha256')
    for (const name of fs.readdirSync(dir).filter(n=>n.endsWith(extension)).sort())
      hash.update(name+'\0').update(fs.readFileSync(dir+'/'+name)).update('\0')
    return hash.digest('hex')
  }
  const report={version:JSON.parse(fs.readFileSync('package.json')).version,
    sourceSha256:revision('src','.ts'),buildSha256:revision('dist','.js'),
    node:process.version,platform:os.platform(),kernel:os.release(),cpu:os.cpus()[0].model,
    before:process.env.BEFORE??null, cases:[]}
  fs.writeFileSync(output,JSON.stringify(report),{flag:'wx'})
  console.log(output)
  const path='./.compare-'+process.pid+'.csv'
  for (const [shape,mib] of cases) {
    const size=mib*MiB
    assert(!fs.existsSync(path))
    try {
      const spec={shape,size,...generate(path,shape,size)}
      const methods=['after']
      if (process.env.BEFORE) methods.push('before')
      if (shape!=='mixed') {
        methods.push('offset')
        if (mib<1024) methods.push('full') // 1 GiB exceeds V8 string limit
      }
      const trials=[]
      for (let round=0;round<3;round++) {
        for (const method of methods) {
          const [code]=await once(spawn(process.execPath,['--expose-gc',fileURLToPath(import.meta.url),
            JSON.stringify({...spec,path,method}),path+'.json'],{stdio:'inherit'}),'exit')
          assert.equal(code,0)
          trials.push(JSON.parse(fs.readFileSync(path+'.json')))
          fs.unlinkSync(path+'.json')
        }
        methods.push(methods.shift())
      }
      report.cases.push({...spec,trials})
      fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n')
      console.log(shape,mib,trials.length)
    } finally { fs.rmSync(path,{force:true}) }
  }
}
