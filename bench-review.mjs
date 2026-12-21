import assert from 'node:assert/strict'
import { LazyTable } from 'lazy-csv'
import { Reader } from './dist/source.js'
import { Dialect } from './dist/dialect.js'
import { Locator } from './dist/csv.js'
import { pathToFileURL } from 'node:url'

const now = () => performance.now()
const block = Buffer.from(('東京,"a""b\nx",'+ 'z'.repeat(46)+'\r\n').repeat(1024))
const source = { size: 64*1024**2, read: async () => block }
const old = process.argv[2] && (await import(pathToFileURL(process.argv[2]))).Locator
for (const Type of old ? [old,Locator,Locator,old,old,Locator] : [Locator,Locator,Locator]) {
  const l = new Type(new Reader(source,65536,source.size),source.size,8388608,0,new Dialect())
  const start = now()
  assert.equal((await l.find(1048575)).end,source.size)
  console.log(Type===Locator?'current':'baseline',now()-start)
}

const b = Buffer.from('x\n'.repeat(20000))
const t = new LazyTable({size:b.length,read:async(p,n)=>b.subarray(p,p+n)})
const ids = []
for (let i=0;i<20000;i++) ids.push((await t.getRow(i)).id)
async function measure() {
  const a=now()
  for (let i=0;i<1000;i++) await t.getRow(19000+i)
  const c=now()
  let bytes=0
  for await (const chunk of t.stream()) bytes+=chunk.length
  assert.equal(bytes,40000)
  console.log({lookupMs:c-a,outputMs:now()-c,bytes,rssKiB:process.resourceUsage().maxRSS})
}
await measure()
const a=now()
for (const id of ids) t.replaceRow(id,['y'])
console.log('editMs',now()-a)
await measure()
await t.close()
