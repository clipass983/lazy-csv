// Run after building: node examples/tsv-validate.mjs
// Or after installing: node node_modules/lazy-csv/examples/tsv-validate.mjs
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withCsv } from 'lazy-csv'

const dir = await mkdtemp(join(tmpdir(), 'lazy-csv-example-'))
try {
  const path = join(dir, 'cities.tsv')
  await writeFile(path, 'city\tvalue\nTokyo\t1\nOsaka\t2\n')

  // validate() checks syntax and UTF-8. Check the width of every logical row too.
  await withCsv(path, async table => {
    let row = 0
    for await (const { cells } of table.rows()) {
      if (cells.length !== 2) throw new Error(`row ${row}: expected 2 columns; check the delimiter`)
      if (row === 0) console.log(cells)  // ['city', 'value']
      row++
    }
    if (!row) throw new Error('expected a header')
    console.log('rows:', await table.validate())  // 3, including the header
  }, { delimiter: '\t', strict: true })
} finally {
  await rm(dir, { recursive: true, force: true })
}
