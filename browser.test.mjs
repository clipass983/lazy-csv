import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { openBlob, BlobSource, LazyTable } from 'lazytable/browser'
import { LazyTable as NodeTable } from 'lazytable'

const bytes = async stream => new Uint8Array(await new Response(stream).arrayBuffer())
const encode = s => new TextEncoder().encode(s)

test('File and Blob share Node CSV parsing, IDs, snapshot semantics and output bytes',async()=>{
  const input='\uFEFF"name","京😀\nx"\r\npipe,12"\r\nlast,3'
  const blob=new Blob([input])
  const web=openBlob(new File([blob],'tiny.csv'),{cacheBytes:1,recentRows:2})
  const node=new NodeTable(new BlobSource(blob),{cacheBytes:3})
  const old=web.stream()
  assert.ok(old instanceof ReadableStream)
  assert.ok(node.stream() instanceof Readable)
  assert.equal(web.stats().bytesRead,0)
  for(const t of [web,node]) {
    const first=await t.getRow(0)
    assert.deepEqual(first.cells,['name','京😀\nx'])
    t.insertBefore(first.id,['before'])
    t.replaceRow(first.id,['new','a,b'])
    t.appendRow(['tail'])
    assert.deepEqual((await t.getRow(2)).cells,['pipe','12"'])
    t.deleteRow((await t.getRow(2)).id)
    assert.deepEqual((await t.getRow(3)).cells,['tail'])
  }
  assert.deepEqual(await bytes(old),encode(input))
  const expected=encode('\uFEFFbefore\r\nnew,"a,b"\r\nlast,3\ntail')
  assert.deepEqual(await bytes(web.stream()),expected)
  assert.deepEqual(new Uint8Array(await buffer(node.stream())),expected)
  await Promise.all([web.close(),node.close()])
})

test('slice bounds, pull backpressure, cancellation and output isolation',async()=>{
  const slices=[]
  class Tracked extends Blob {
    slice(start,end) {slices.push([start,end]);return super.slice(start,end)}
    arrayBuffer(){throw Error('whole file requested')}
  }
  const t=openBlob(new Tracked(['x\n'.repeat(50000)]),{cacheBytes:1024})
  const reader=t.stream().getReader()
  await Promise.resolve()
  assert.deepEqual(slices,[])
  const part=await reader.read()
  part.value[0]=65
  await reader.cancel()
  assert.deepEqual(slices,[[0,1024]])
  assert.deepEqual((await t.getRow(0)).cells,['x'])
  await t.close()
  assert.throws(()=>t.stream(),/Closed/)
})

test('web stream errors and empty Blob append',async()=>{
  const t=new LazyTable({size:1,read:async()=>{throw Error('unreadable')}})
  await assert.rejects(t.stream().getReader().read(),/unreadable/)
  await t.close()
  const e=openBlob(new Blob())
  e.appendRow(['東京'])
  const parts=[]
  await e.stream().pipeTo(new WritableStream({write(chunk){parts.push(chunk)}}))
  assert.deepEqual(parts,[encode('東京')])
  await e.close()
})
