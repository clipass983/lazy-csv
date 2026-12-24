import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { withCsv } from 'lazy-csv'

const dir = await mkdtemp(tmpdir() + '/example-')
try {
  const path = dir + '/cities.csv'
  await writeFile(path, 'city,value\nKyoto,1\nOsaka,2\n')
  await withCsv(path, async table => {
    // Positional edits target the current row number. To keep editing the
    // same row across inserts and deletes, use its ID from getRow instead.
    await table.replaceRowAt(1, ['Tokyo', '42'])
    await table.insertBeforeAt(1, ['Sapporo', '3'])
    await table.deleteRowAt(3)
    await pipeline(table.stream(), process.stdout, { end: false })
  })
} finally { await rm(dir, { recursive: true }) }
