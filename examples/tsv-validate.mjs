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

  // Validation alone can pass with the wrong delimiter. Check the header too.
  await withCsv(path, async table => {
    const { cells } = await table.getRow(0)
    console.log(cells)  // ['city', 'value']
    if (cells.length !== 2) throw new Error('expected 2 columns; check the delimiter')
    console.log('rows:', await table.validate())  // 3, including the header
  }, { delimiter: '\t', strict: true })
} finally {
  await rm(dir, { recursive: true, force: true })
}
