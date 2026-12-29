// Run after building: node examples/browser-blob.mjs
// Or after installing: node node_modules/lazy-csv/examples/browser-blob.mjs
// In a browser, pass the File from an <input type="file"> instead of `blob`.
import { openBlob, readRow } from 'lazy-csv/browser'

const blob = new Blob(['city,value\nTokyo,1\nOsaka,2\n'], { type: 'text/csv' })

console.log(await readRow(blob, 1))  // ['Tokyo', '1']

const table = openBlob(blob)
try {
  await table.replaceRowAt(1, ['Tokyo', '10'])
  table.appendRow(['Kyoto', '3'])
  // Preserve the BOM and all data bytes. For large files, await table.stream().pipeTo(destination).
  const bytes = await new Response(table.stream()).arrayBuffer()
  console.log(await readRow(new Blob([bytes]), 1))  // ['Tokyo', '10']
} finally {
  await table.close()
}
