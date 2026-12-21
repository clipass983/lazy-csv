// npm run build && node --expose-gc bench-memory.mjs
import assert from 'node:assert/strict'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { openCsv } from 'lazy-csv'

const MiB = 2 ** 20
const rowsPerBlock = MiB / 64
async function generate(path, size) {
  const block = Buffer.alloc(MiB)
  for (let i = 0; i < rowsPerBlock; i++)
    block.write(String(i).padStart(5,'0') + ',' + 'x'.repeat(57) + '\n', i * 64)
  const file = await open(path, 'w')
  try {
    for (let i = 0; i < size; i++) await file.writeFile(block)
  } finally { await file.close() }
}

async function measure(path, size, indexBudgetBytes) {
  const peak = [0,0,0]
  function sample() {
    const { heapUsed, arrayBuffers, rss } = process.memoryUsage()
    const values = [heapUsed, arrayBuffers, rss]
    values.forEach((v,i) => peak[i] = Math.max(peak[i], v))
    return values
  }
  function retained() {
    global.gc?.()
    global.gc?.()
    return sample()
  }
  const baseline = retained()
  const t = await openCsv(path, { indexBudgetBytes })
  const timer = setInterval(sample, 10)
  try {
    const count = size * rowsPerBlock
    async function check(n) {
      const row = await t.getRow(n)
      assert.equal(row.cells[0], String(n % rowsPerBlock).padStart(5,'0'))
      assert.equal(row.cells[1], 'x'.repeat(57))
    }
    await check(count-1)
    const index = t.stats().indexBytes
    assert.ok(index <= (indexBudgetBytes ?? 8 * MiB))
    const cache = t.reader.cache.byteLength // internal diagnostic, actual resident slot
    const scanned = retained()
    const ids = []
    for (let i = 0; i < 10000; i++) ids.push(t.appendRow(['added', String(i)]))
    const edited = retained()
    const stream = t.stream()
    const snapshot = retained()
    for (const id of ids) t.deleteRow(id)
    ids.length = 0
    async function drain(source, extra = 0) {
      let bytes = 0
      for await (const chunk of source) bytes += chunk.length
      assert.equal(bytes, size * MiB + extra)
    }
    await drain(stream, 108890)
    const trend = []
    for (let batch = 0; batch < 5; batch++) {
      for (let i = 0; i < 5000; i++) {
        await check(batch * 5000 + i)
        const id = t.appendRow(['temp'])
        t.replaceRow(id, [String(i)])
        if (i % 500 === 0) assert.equal((await t.getRow(count)).cells[0], String(i))
        t.deleteRow(id)
        if (i % 512 === 0) sample()
      }
      await drain(t.stream())
      trend.push(retained())
    }
    console.log(JSON.stringify({size, budget:indexBudgetBytes ?? 8*MiB, index, cache,
      baseline, scanned, edited, snapshot, trend, peak}))
  } finally {
    clearInterval(timer)
    await t.close()
  }
}

console.log(process.version, process.platform, 'GC', !!global.gc, 'bytes [heapUsed,arrayBuffers,rss]')
const dir = await mkdtemp('./memory-')
try {
  for (const size of [16,256]) {
    const path = dir + '/sample.csv'
    await generate(path, size)
    for (const budget of [undefined,65536]) await measure(path, size, budget)
  }
} finally { await rm(dir, { recursive:true, force:true }) }
