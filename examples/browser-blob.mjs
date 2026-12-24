// Browser entry point: read and edit a File or Blob without uploading it.
// This file also runs under Node.js, which provides Blob. From a checkout,
// run `npm ci` first, then:
//   node examples/browser-blob.mjs
// In a project that installed the package:
//   node node_modules/lazy-csv/examples/browser-blob.mjs
// In a browser, pass the File from an <input type="file"> instead of `blob`.
import { openBlob, readRow } from 'lazy-csv/browser'

const blob = new Blob(['city,value\nTokyo,1\nOsaka,2\n'], { type: 'text/csv' })

console.log(await readRow(blob, 1))  // ['Tokyo', '1']

const table = openBlob(blob)
try {
  await table.replaceRowAt(1, ['Tokyo', '10'])
  table.appendRow(['Kyoto', '3'])
  // Stream the edited result; in a browser, pipe it to a download or upload.
  console.log(await new Response(table.stream()).text())
} finally {
  await table.close()
}
