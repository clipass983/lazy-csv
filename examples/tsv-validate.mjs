// TSV needs an explicit delimiter. It is never detected from the filename,
// and without it every line reads as one cell while validation still passes.
// From a checkout, run `npm ci` first, then:
//   node examples/tsv-validate.mjs
// In a project that installed the package:
//   node node_modules/lazy-csv/examples/tsv-validate.mjs
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCsv, readRow } from 'lazy-csv'

const dir = await mkdtemp(join(tmpdir(), 'lazy-csv-example-'))
try {
  const path = join(dir, 'cities.tsv')
  await writeFile(path, 'city\tvalue\nTokyo\t1\nOsaka\t2\n')

  const header = await readRow(path, 0, { delimiter: '\t' })
  console.log(header)  // ['city', 'value'] — two cells, not one
  if (header.length !== 2) throw new Error('expected 2 columns; check the delimiter')

  const table = await openCsv(path, { delimiter: '\t', strict: true })
  try {
    console.log('rows:', await table.validate())  // original row count, header included
  } finally {
    await table.close()
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
