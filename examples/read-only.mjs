// Run after building: node examples/read-only.mjs
// Or after installing: node node_modules/lazy-csv/examples/read-only.mjs
import { openBlob, readRow, readRows } from 'lazy-csv/read'

const blob = new Blob(['city,value\nTokyo,1\nOsaka,2\nKyoto,3\n'])

// Each helper closes its own table. Row 0 is the header.
console.log(await readRow(blob, 1))           // ['Tokyo', '1']
// readRows keeps the requested order and duplicates.
console.log(await readRows(blob, [3, 2, 3]))  // [['Kyoto', '3'], ['Osaka', '2'], ['Kyoto', '3']]

// Keep one index for a lookup and a range. The end is exclusive.
const table = openBlob(blob)
try {
  const { cells: header } = await table.getRow(0)
  for await (const { cells } of table.rows({ start: 1, end: 3 })) {
    console.log(header[0], cells[0])  // city Tokyo, then city Osaka
  }
  // validate() checks the whole original input strictly, even after a partial read.
  console.log('rows:', await table.validate())  // 4, including the header
} finally {
  await table.close()
}
