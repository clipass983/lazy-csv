import test from 'node:test'
import assert from 'node:assert/strict'
import { buffer } from 'node:stream/consumers'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LazyTable, CsvSyntaxError, openCsv, RowTooLargeError } from 'lazy-csv'
import { openBlob, CsvSyntaxError as WebError } from 'lazy-csv/browser'

function source(input, options={}) {
  const bytes=Buffer.from(input)
  return new LazyTable({
    size:bytes.length,
    async read(p,n) { return bytes.subarray(p,p+Math.min(n,7)) }
  },{cacheBytes:3,strict:true,...options})
}

function fails(code,row,byte) {
  return e=>{
    assert.ok(e instanceof CsvSyntaxError && e instanceof SyntaxError)
    assert.deepEqual([e.code,e.rowIndex,e.byteOffset],[code,row,byte])
    return true
  }
}

test('invalid delimiter and strict options fail before input is read',()=>{
  for(const delimiter of ['',null,3,'||','"','\r','\n','猫','\0','\x7f']) {
    assert.throws(()=>source('',{delimiter}),RangeError)
  }
  for(const strict of [null,0,'true']) assert.throws(()=>source('',{strict}),TypeError)
})

test('all supported delimiters round-trip arbitrary cells and preserve bytes',async()=>{
  for(let code=9;code<=126;code++) {
    if((code<32 && code!==9)||code===34) continue
    const d=String.fromCharCode(code)
    const input='\uFEFF"one"'+d+'"two"\r\n"original"'
    const t=source(input,{delimiter:d,cacheBytes:1})
    assert.deepEqual(await buffer(t.stream()),Buffer.from(input))
    const first=await t.getRow(0)
    assert.deepEqual(first.cells,['one','two'])
    const values=['','x'+d+'y','a,b','"quoted"','1\r2','a\nb','😀','\uFEFFdata']
    t.replaceRow(first.id,values)
    t.insertBefore(first.id,['new'])
    const added=t.appendRow(['last'])
    t.replaceRow(added,values)
    const out=await buffer(t.stream())
    const reopened=source(out,{delimiter:d})
    assert.deepEqual(await Array.fromAsync(reopened.rows(),r=>r.cells),[['new'],values,['original'],values])
  }
})

test('TSV and semicolon options are isolated and used by real Node files and Blob',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'lazy-dialect-'))
  try {
    const path=join(dir,'data.tsv')
    await writeFile(path,'a\tb,c\n"a\tb"\t"c\nd"\n')
    const t=await openCsv(path,{delimiter:'\t',strict:true,cacheBytes:1})
    const w=openBlob(new Blob(['a;b,c\r\n"1;2";"b\n3"']),{delimiter:';',strict:true,cacheBytes:2})
    try {
      const [a,b]=await Promise.all([t.getRow(1),w.getRow(1)])
      assert.deepEqual(a.cells,['a\tb','c\nd'])
      assert.deepEqual(b.cells,['1;2','b\n3'])
      t.replaceRow(a.id,['x,y','a\tb'])
      w.replaceRow(b.id,['x,y','a;b'])
      assert.equal((await buffer(t.stream())).toString(),'a\tb,c\nx,y\t"a\tb"\n')
      assert.equal(await new Response(w.stream()).text(),'a;b,c\r\nx,y;"a;b"')
    } finally { await t.close();await w.close() }
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('restart inside UTF-8, CRLF, quoted content and escapes at every byte',async()=>{
  const record='é;€;😀;\u0800;\ud7ff;\u{10000};\u{10ffff};"\u0800😀""x;\r\ny"\r\n'
  const expected=['é','€','😀','\u0800','\ud7ff','\u{10000}','\u{10ffff}','\u0800😀"x;\r\ny']
  for(let i=0;i<Buffer.byteLength(record);i++) {
    const csv='p'.repeat(63-i)+'\n'+record+'last'
    for(const cacheBytes of [1,5,64]) {
      const t=source(csv,{delimiter:';',cacheBytes,indexBudgetBytes:48})
      assert.equal(t.stats().stride,64)
      assert.deepEqual((await t.getRow(2)).cells,['last'])
      assert.deepEqual((await t.getRow(1)).cells,expected)
      assert.deepEqual(await buffer(t.stream()),Buffer.from(csv))
    }
  }
})

test('lazy strict diagnostics match in seeks, rows and streams, including after edits',async()=>{
  const prefix='\uFEFF"京\n都";x\r\n'
  const start=Buffer.byteLength(prefix)
  for(const [invalid,code,offset] of [
    ['12"\nx','BARE_QUOTE',2],[' "x"','BARE_QUOTE',1],['"x" text','AFTER_QUOTE',3],
    ['x;"a"z','AFTER_QUOTE',5],['"x";"','UNCLOSED_QUOTE',5],['x\ry','BARE_CR',1],
    ['x\r','BARE_CR',1],['"x"\r','BARE_CR',3],['x,"b"','BARE_QUOTE',2]
  ]) {
    for(const cacheBytes of [1,2,101]) {
      const t=source(prefix+invalid,{delimiter:';',cacheBytes})
      const check=fails(code,1,start+offset)
      const stream=t.stream()
      assert.equal(t.stats().bytesRead,0)
      await assert.rejects(buffer(stream),check)
      await assert.rejects(t.getRow(3),check)
      const first=await t.getRow(0)
      assert.equal(t.stats().indexedBytes,start)
      t.insertBefore(first.id,['a'])
      t.replaceRow(first.id,['b'])
      t.appendRow(['z'])
      await assert.rejects(t.getRow(2),check)
      await assert.rejects(t.rows({start:2}).next(),check)
      await assert.rejects(buffer(t.stream()),check)
      assert.deepEqual((await t.getRow(1)).cells,['b'])
    }
  }
})

test('invalid UTF-8 offsets are absolute across split BOM, quoting and short reads',async()=>{
  const samples=[
    [[0x80],0],[[0xc0,0xaf],0],[[0xc1,0xbf],0],[[0xf5,0x80,0x80,0x80],0],
    [[0xff],0],[[0xe0,0x9f,0xbf],1],[[0xed,0xa0,0x80],1],[[0xf0,0x8f,0x80,0x80],1],
    [[0xf4,0x90,0x80,0x80],1],[[0xf0,0x90,0x80,0x2c],3],[[0xc2,10],1],
    [[0xf0,0x90,0x80],3],[[0xe1,0x80],2],[[0xc2],1],[[0xef,0xbb],2]
  ]
  for(const [bytes,offset] of samples) {
    for(const prefix of ['','\uFEFFabc\r\n"','a'.repeat(63)]) {
      const data=Buffer.concat([Buffer.from(prefix),Buffer.from(bytes)])
      const match=fails('INVALID_UTF8',prefix.includes('\n')?1:0,Buffer.byteLength(prefix)+offset)
      const t=source(data,{cacheBytes:1})
      await assert.rejects(t.getRow(10),match)
      await assert.rejects(buffer(t.stream()),match)
      const web=openBlob(new Blob([data]),{strict:true,cacheBytes:2})
      await assert.rejects(new Response(web.stream()).arrayBuffer(),match)
    }
  }
  assert.equal(WebError,CsvSyntaxError)
})

test('UTF-8 acceptance matches fatal TextDecoder for deterministic binary samples',async()=>{
  let seed=215
  const rand=n=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0;return Math.floor(seed*n/2**32)}
  const fatal=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
  for(let i=0;i<1000;i++) {
    const b=Uint8Array.from({length:1+rand(6)},()=>128+rand(128))
    const data=Buffer.concat([Buffer.from('x'),b])
    const t=source(data,{cacheBytes:1+rand(4),indexBudgetBytes:24})
    let decoded
    try {decoded=fatal.decode(data)} catch {
      await assert.rejects(t.getRow(0),e=>e.code==='INVALID_UTF8')
      continue
    }
    assert.deepEqual((await t.getRow(0)).cells,[decoded])
  }
})

test('strict mode validates skipped oversized records and streams without materializing',async()=>{
  const input='x'.repeat(100000)+';y\nlast'
  const t=source(input,{maxRowBytes:4,delimiter:';',cacheBytes:1024})
  await assert.rejects(t.getRow(0),RowTooLargeError)
  assert.deepEqual((await t.getRow(1)).cells,['last'])
  assert.deepEqual(await buffer(t.stream()),Buffer.from(input))
  const broken=source(input.replace(';','"'),{maxRowBytes:4,cacheBytes:1024})
  await assert.rejects(broken.getRow(1),fails('BARE_QUOTE',0,100000))
})

test('BOM-only strict streams and concurrent validation have independent state',async()=>{
  for(const s of ['','\uFEFF']) {
    const t=source(s,{cacheBytes:1})
    t.appendRow(['😀'])
    assert.equal((await buffer(t.stream())).toString(),s+'😀')
  }
  const input='\uFEFF'+'1;"京\n都";😀\r\n'.repeat(300)
  const t=source(input,{delimiter:';',cacheBytes:5,recentRows:1,indexBudgetBytes:96})
  const first=await t.getRow(0)
  const before=t.stream()
  t.deleteRow(first.id)
  const [raw,changed,last]=await Promise.all([buffer(before),buffer(t.stream()),t.getRow(298)])
  assert.equal(raw.toString(),input)
  assert.equal(changed.toString(),'\uFEFF'+'1;"京\n都";😀\r\n'.repeat(299))
  assert.deepEqual(last.cells,['1','京\n都','😀'])
})

test('strict edits reject unpaired surrogates before changing the snapshot',async()=>{
  const t=source('ok')
  const row=await t.getRow(0)
  for(const bad of ['\ud800','\udfff','a\ud800x']) {
    assert.throws(()=>t.appendRow([bad]),TypeError)
    assert.throws(()=>t.insertBefore(row.id,[bad]),TypeError)
    assert.throws(()=>t.replaceRow(row.id,[bad]),TypeError)
  }
  assert.equal((await buffer(t.stream())).toString(),'ok')
  t.appendRow(['😀'])
  assert.equal((await buffer(t.stream())).toString(),'ok\n😀')
})

test('permissive mode keeps loose quotes, CR and original malformed bytes',async()=>{
  const bytes=Buffer.concat([Buffer.from('a;12"\n"x"suffix;y\rz\n'),Buffer.from([0xff])])
  const t=source(bytes,{strict:false,delimiter:';'})
  assert.deepEqual(await Array.fromAsync(t.rows(),r=>r.cells),[['a','12"'],['xsuffix','y\rz'],['�']])
  assert.deepEqual(await buffer(t.stream()),bytes)
})

test('deleting a blank row preserves leading U+FEFF, NULs and a final empty field', async () => {
  for (const delimiter of ['\t', ' ', '~']) {
    const last = '\uFEFF\0' + delimiter + '"a""' + delimiter + '\r\n\0b"' + delimiter
    const cells = ['\uFEFF\0', 'a"' + delimiter + '\r\n\0b', '']
    const options = { delimiter, cacheBytes: 1 }
    const t = source('\n' + last, options)
    assert.equal(await t.validate(), 2)
    assert.deepEqual((await t.getRow(1)).cells, cells)
    await t.deleteRowAt(0)
    const out = await buffer(t.stream())
    assert.deepEqual(out, Buffer.from('\uFEFF' + last))
    const reopened = source(out, options)
    assert.deepEqual(await Array.fromAsync(reopened.rows(), r => r.cells), [cells])
    await reopened.close()
    await t.close()
  }
})

test('truncated UTF-8 leaves the closing quote and NUL intact in loose TSV', async () => {
  const header = Buffer.from('\uFEFFh\r\n')
  const row = Buffer.from([0x22, 0xe2, 0x82, 0x22, 9, 0xc2, 0, 9, 10])
  const t = source(Buffer.concat([header, row, Buffer.from('end')]),
    { delimiter: '\t', strict: false, cacheBytes: 1 })
  await assert.rejects(t.validate(), fails('INVALID_UTF8', 1, header.length + 3))
  assert.deepEqual((await t.getRow(1)).cells, ['\uFFFD', '\uFFFD\0', ''])
  await t.replaceRowAt(2, ['new\0value'])
  assert.deepEqual(await buffer(t.stream()), Buffer.concat([header, row, Buffer.from('new\0value')]))
  await t.close()
})

test('failed strict scan counts examined bytes but does not commit bad checkpoints',async()=>{
  const t=source('ok\nwrong"end',{cacheBytes:100})
  await assert.rejects(t.getRow(1),fails('BARE_QUOTE',1,8))
  assert.equal(t.stats().parsedBytes,9)
  assert.equal(t.stats().indexedRows,0)
  assert.deepEqual((await t.getRow(0)).cells,['ok'])
  await assert.rejects(t.validate(),fails('BARE_QUOTE',1,8))
  assert.equal(t.stats().indexedRows,1)
})

test('edit during a failing strict lookup re-resolves the row position',async()=>{
  const t=source('a\nb"',{cacheBytes:2})
  const id=(await t.getRow(0)).id
  const pending=t.getRow(1)
  await Promise.resolve()
  t.insertBefore(id,['x'])
  assert.deepEqual((await pending).cells,['a'])
  await t.close()
})

test('edit during a failing row read re-resolves the row position',async()=>{
  let id,fail=false
  const t=new LazyTable({size:2,async read(i){
    if(fail){fail=false;t.insertBefore(id,['new']);throw Error('old read')}
    return Uint8Array.of([97,10][i])
  }},{cacheBytes:1,recentRows:1})
  id=(await t.getRow(0)).id
  fail=true
  assert.deepEqual((await t.getRow(0)).cells,['new'])
  await t.close()
})

test('strict preflight counts original records, reuses the index and ignores edits',async()=>{
  const input='\uFEFFa;b\r\n"'+('abc\n'.repeat(10000))+'";t\r\nlast;'
  const t=source(input,{delimiter:';',cacheBytes:50,indexBudgetBytes:120,maxRowBytes:12})
  const first=await t.getRow(0)
  t.deleteRow(first.id)
  t.appendRow(['x'])
  t.appendRow(['y'])
  assert.equal(await t.validate(),3)
  assert.equal(t.stats().indexedRows,3)
  assert.equal(t.stats().indexedBytes,Buffer.byteLength(input))
  const reads=t.stats().reads
  assert.equal(await t.validate(),3)
  assert.equal(t.stats().reads,reads)
  await assert.rejects(t.getRow(0),RowTooLargeError)
  assert.deepEqual((await t.getRow(1)).cells,['last',''])
  assert.deepEqual((await t.getRow(3)).cells,['y'])
  for(const s of ['', '\uFEFF','\n','\r\n','a\n\n',';','a;\n']) {
    const strict=source(s,{delimiter:';'})
    const count=(await Array.fromAsync(strict.rows())).length
    assert.equal(await source(s,{delimiter:';'}).validate(),count)
    assert.equal(await source(s,{delimiter:';',strict:false}).validate(),count)
  }
})

test('permissive preflight is independently strict and preserves permissive index',async()=>{
  const t=source('12"\nx;z',{strict:false,delimiter:';'})
  const last=await t.getRow(1)
  const before=t.stats()
  await assert.rejects(t.validate(),fails('BARE_QUOTE',0,2))
  assert.equal(t.stats().indexedRows,before.indexedRows)
  assert.equal(t.stats().indexBytes,before.indexBytes)
  t.replaceRow(last.id,['x;y'])
  assert.equal((await buffer(t.stream())).toString(),'12"\n"x;y"')
  const invalid=openBlob(new Blob([Uint8Array.of(0xff)]))
  await assert.rejects(invalid.validate(),fails('INVALID_UTF8',0,0))
})

test('validation cancellation, retry, queue ordering and close',async()=>{
  const abort=new AbortController()
  const data=Buffer.from('abc\n'.repeat(1024))
  let trigger=true
  const t=new LazyTable({size:data.length,async read(p,n){
    if(trigger && p>=256) {trigger=false;abort.abort(Error('cancel validation'))}
    return data.subarray(p,p+n)
  }},{strict:true,cacheBytes:64,indexBudgetBytes:240})
  await assert.rejects(t.validate({signal:abort.signal}),/cancel validation/)
  assert.equal(t.stats().indexedBytes,256)
  const all=t.validate(), last=t.getRow(1023), close=t.close()
  assert.equal(await all,1024)
  assert.equal((await last).id.start,4092)
  await close
  await assert.rejects(t.validate(),/Closed/)
})

test('exhaustive short semicolon inputs match an independent whole-string grammar',async()=>{
  // No lookahead or record-scanner logic is shared with the byte parser.
  const cell='(?:"(?:[^"]|"")*"|[^";\\r\\n]*)'
  const record=cell+'(?:;'+cell+')*'
  const grammar=new RegExp('^(?:'+record+'\\r?\\n)*'+record+'$')
  const alphabet=['x',';','"', '\r','\n']
  for(let value=0;value<5**5;value++) {
    let n=value, text=''
    for(let j=0;j<5;j++) {
      text+=alphabet[n%5]
      n=Math.floor(n/5)
    }
    const t=source(text,{delimiter:';',cacheBytes:2,indexBudgetBytes:24})
    if(grammar.test(text)) {
      const count=await t.validate()
      const rows=await Array.fromAsync(t.rows())
      assert.equal(count,rows.length,JSON.stringify(text))
    } else {
      await assert.rejects(t.validate(),CsvSyntaxError,JSON.stringify(text))
    }
  }
})

test('a seek cannot combine a stale position with a later replacement or tail',async()=>{
  for(const tail of [false,true]) {
    const bytes=Buffer.from('a\nb\nc')
    let edit
    const t=new LazyTable({size:bytes.length,async read(p,n){
      if(edit) { const run=edit; edit=undefined; run() }
      return bytes.subarray(p,p+n)
    }},{cacheBytes:1})
    const a=await t.getRow(0), b=await t.getRow(1)
    await t.getRow(2)
    t.appendRow(['last'])
    edit=()=>{
      t.deleteRow(a.id)
      t.replaceRow(b.id,['changed'])
    }
    assert.deepEqual((await t.getRow(tail?2:1)).cells,[tail?'last':'c'])
    await t.close()
  }
})

test('loose appends require a closed final field, raw snapshots stay byte exact',async()=>{
  for(const suffix of ['','\n','\r\n','""']) {
    const input='\uFEFFok\n12";"unfinished'+suffix
    const t=source(input,{strict:false,delimiter:';',cacheBytes:1})
    await t.getRow(0)
    const raw=t.stream()
    const id=t.appendRow(['next'])
    const appended=t.stream()
    t.deleteRow(id)
    await assert.rejects(buffer(appended),/Unclosed quoted field/)
    assert.deepEqual(await buffer(raw),Buffer.from(input))
    await t.close()
  }
  const t=source('\uFEFF"a"suffix;12"\r',{strict:false,delimiter:';'})
  t.appendRow(['next'])
  assert.equal(String(await buffer(t.stream())),'\uFEFF"a"suffix;12"\r\r\nnext')
})

test('all delimiters resume doubled quotes and split UTF-8 with absolute strict offsets',async()=>{
  for(const code of [9,...Array.from({length:95},(_,i)=>32+i)]) {
    if(code===34) continue
    const delimiter=String.fromCharCode(code)
    const pad='x'.repeat(59)
    const bytes=Buffer.from('\uFEFF"'+pad+'""\n🍣"'+delimiter+'終\r\nあ"')
    const t=source(bytes,{delimiter,cacheBytes:64})
    await assert.rejects(t.getRow(1),fails('BARE_QUOTE',1,bytes.length-1))
    for(let i=0;i<2;i++) assert.deepEqual((await t.getRow(0)).cells,[pad+'"\n🍣','終'])
  }
})

test('bare runs preserve special bytes at every offset in a four-byte group', async () => {
  for (let i=0;i<4;i++) {
    const prefix='x'.repeat(61+i)
    for (const strict of [false,true]) {
      const options={strict,delimiter:';',cacheBytes:128}
      const t=openBlob(new Blob([prefix+';"a""b\nc"\r\n東京;end']),options)
      assert.deepEqual((await t.getRow(1)).cells,['東京','end'])
      assert.deepEqual((await t.getRow(0)).cells,[prefix,'a"b\nc'])
      await t.close()
      for (const [byte,code] of [[34,'BARE_QUOTE'],[13,'BARE_CR'],[255,'INVALID_UTF8']]) {
        const bytes=Buffer.concat([Buffer.from(prefix),Buffer.from([byte]),Buffer.from('abcd\nlast')])
        const table=openBlob(new Blob([bytes]),options)
        if (strict) await assert.rejects(table.getRow(1),{code,byteOffset:prefix.length,rowIndex:0})
        else assert.deepEqual((await table.getRow(1)).cells,['last'])
        await table.close()
      }
    }
  }
})

test('bare runs stop at delimiters and strict errors around checkpoints', async () => {
  for (const length of [63, 64, 65]) {
    const field = 'x'.repeat(length)
    const bytes = Buffer.from(field + ',ok\n' + field + '"\n')
    const table = new LazyTable({
      size: bytes.length,
      async read(p, n) { return bytes.subarray(p, p+n) }
    }, { strict: true })
    assert.deepEqual((await table.getRow(0)).cells, [field, 'ok'])
    await assert.rejects(table.getRow(1), fails('BARE_QUOTE', 1, 2*length+4))
    await table.close()
  }
})

test('bare scan consumes a transition on the last byte of a short read exactly once', async () => {
  for (const end of [',', '\n', '\r\n', '東']) {
    const t = source('abcdef' + end + 'x', { cacheBytes: 64 })
    try {
      const split = end.includes('\n')
      assert.equal(await t.validate(), split ? 2 : 1)
      assert.deepEqual((await t.getRow(0)).cells,
        split ? ['abcdef'] : end === ',' ? ['abcdef', 'x'] : ['abcdef東x'])
      if (split) assert.deepEqual((await t.getRow(1)).cells, ['x'])
    } finally {
      await t.close()
    }
  }
})

test('changing Source.size during a read rejects without committing the block', async () => {
  for (const size of [2, 6]) {
    const bytes = Buffer.from('a\nb\nc\n')
    let change = true
    const input = {
      size: 4,
      async read(offset, length) {
        if (change) this.size = size
        return bytes.subarray(offset, offset + length)
      }
    }
    const table = new LazyTable(input, { cacheBytes: 2, strict: true })
    await assert.rejects(table.validate(), /Source size changed/)
    assert.equal(table.stats().indexedBytes, 0)
    await assert.rejects(buffer(table.stream()), /Source size changed/)
    change = false
    input.size = 4
    assert.deepEqual((await table.getRow(1)).cells, ['b'])
    assert.equal(await table.validate(), 2)
    await table.close()
  }
})

test('ASCII delimiter before a quoted newline across word and checkpoint boundaries', async () => {
  for (const delimiter of ['A', '#']) for (const strict of [false, true]) {
    for (let offset = 60; offset <= 64; offset++) {
      const first = 'x'.repeat(offset)
      const input = first + delimiter + '"y\nz"\r\n'
      const last = 'w'.repeat(4096 - input.length)
      const table = source(input + last, { delimiter, strict, indexBudgetBytes: 64 * 24 })
      assert.equal(await table.validate(), 2)
      assert.deepEqual((await table.getRow(1)).cells, [last])
      assert.deepEqual((await table.getRow(0)).cells, [first, 'y\nz'])
      await table.close()
    }
  }
})

test('strict UTF-8 runs resume in bare and quoted fields and retain exact error offsets', async () => {
  for (const quoted of [false, true]) {
    const field = '😀' + '日本語'.repeat(28)
    const prefix = Buffer.from('ok\n' + (quoted ? '"' : '') + field)
    for (const [tail, bad] of [
      [Buffer.from(quoted ? '\n続き",x\n' : ',x\n'), -1],
      [[0xe3, 0x80, 10], 2], [[0xe3, 34, 0x80], 1],
      [[0xed, 0xa0, 0x80], 1], [[0xe0, 0x9f, 0x80], 1], [[0xe3, 0x80], 2]
    ]) {
      const data = Buffer.concat([prefix, Buffer.from(tail)])
      const table = new LazyTable({
        size: data.length, read: async (o, n) => data.subarray(o, o + n)
      }, { strict: true })
      try {
        if (bad < 0) {
          assert.equal(await table.validate(), 2)
          assert.deepEqual((await table.getRow(1)).cells, [field + (quoted ? '\n続き' : ''), 'x'])
        } else {
          await assert.rejects(table.validate(), fails('INVALID_UTF8', 1, prefix.length + bad))
        }
      } finally { await table.close() }
    }
  }
})

test('strict UTF-8 runs match single-byte reads across index checkpoints', async () => {
  for (const quote of ['', '"']) {
    for (const offset of [2046, 2047, 2060]) {
      const field = 'a'.repeat(offset - 2 - quote.length - 30) + '日'.repeat(10)
      const prefix = Buffer.from('h\n' + quote + field)
      for (const [hex, bad] of [
        ['e0a080'], ['ed9fbf'], ['f0908080'], ['f48fbfbf'],
        ['e09fbf', 1], ['eda080', 1], ['f08fbfbf', 1], ['f4908080', 1],
        ['e18080ec2280', 4], ['ec8080e1800a', 5]
      ]) {
        const sequence = Buffer.from(hex, 'hex')
        const bytes = Buffer.alloc(8192, 97)
        bytes.set(prefix)
        bytes.set(sequence, offset)
        bytes.write(quote + '\n', offset + sequence.length)
        const fast = new LazyTable({
          size: bytes.length,
          async read(p, n) { return bytes.subarray(p, p + n) }
        }, { strict: true, indexBudgetBytes: 68 })
        assert.equal(fast.stats().stride, 2048)
        for (const table of [fast, source(bytes, { cacheBytes: 1 })]) {
          if (bad !== undefined) {
            await assert.rejects(table.validate(), fails('INVALID_UTF8', 1, offset + bad))
          } else {
            assert.equal(await table.validate(), 3)
            assert.deepEqual((await table.getRow(1)).cells, [field + sequence.toString()])
            assert.equal((await table.getRow(2)).cells[0].length,
              bytes.length - offset - sequence.length - quote.length - 1)
          }
          await table.close()
        }
      }
    }
  }
})
