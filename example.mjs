import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { openCsv } from 'lazytable'

const dir = await mkdtemp(tmpdir() + '/example-')
try {
  const path = dir + '/cities.csv'
  await writeFile(path, 'city,value\nKyoto,1\nOsaka,2\n')
  const table = await openCsv(path)
  try {
    const row = await table.getRow(1)
    table.replaceRow(row.id, ['Tokyo', '42'])
    table.insertBefore(row.id, ['Sapporo', '3'])
    table.deleteRow((await table.getRow(3)).id)
    await pipeline(table.stream(), process.stdout, { end: false })
  } finally { await table.close() }
} finally { await rm(dir, { recursive: true }) }
