// Read single rows, then edit by row number and save.
// From a checkout, run `npm ci` first, then:
//   node examples/read-and-edit.mjs
// In a project that installed the package:
//   node node_modules/lazy-csv/examples/read-and-edit.mjs
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRow, readRows, withCsv } from 'lazy-csv'

const dir = await mkdtemp(join(tmpdir(), 'lazy-csv-example-'))
try {
  const path = join(dir, 'cities.csv')
  await writeFile(path, 'city,value\nTokyo,1\nOsaka,2\nKyoto,3\n')

  // Row numbers are zero-based and include the header.
  console.log(await readRow(path, 1))        // ['Tokyo', '1']
  console.log(await readRows(path, [0, 2]))  // [['city', 'value'], ['Osaka', '2']]

  const out = join(dir, 'edited.csv')
  await withCsv(path, async table => {
    await table.replaceRowAt(1, ['Tokyo', '10'])
    await table.insertBeforeAt(2, ['Nagoya', '4'])
    await table.deleteRowAt(4)               // Kyoto, after the insert
    table.appendRow(['Kobe', '5'])
    await table.save(out)                    // fails if out already exists
  })
  console.log(await readFile(out, 'utf8'))
} finally {
  await rm(dir, { recursive: true, force: true })
}
