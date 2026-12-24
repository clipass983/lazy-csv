// Fail if the npm tarball would contain anything unexpected (stale dist
// files, research artifacts, internal docs). Expected set is derived from
// src/*.ts plus the fixed root files, so adding a source module is fine
// but leftover build output is not.
import { execSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

const root = new URL('..', import.meta.url)
const expected = new Set(['package.json', 'README.md', 'README.ja.md', 'CHANGELOG.md', 'LICENSE'])
for (const file of readdirSync(new URL('examples', root)))
  expected.add(`examples/${file}`)
for (const file of readdirSync(new URL('src', root))) {
  if (!file.endsWith('.ts')) continue
  const base = file.slice(0, -3)
  expected.add(`dist/${base}.js`)
  expected.add(`dist/${base}.d.ts`)
}

// Shell form: execFile on npm.cmd fails on Windows (EINVAL).
const out = execSync('npm pack --dry-run --json', { cwd: root, encoding: 'utf8' })
const [pack] = JSON.parse(out.slice(out.indexOf('[')))
const actual = new Set(pack.files.map(f => f.path))

const unexpected = [...actual].filter(f => !expected.has(f))
const missing = [...expected].filter(f => !actual.has(f))
if (unexpected.length || missing.length) {
  if (unexpected.length) console.error('unexpected files in package:', unexpected.join(', '))
  if (missing.length) console.error('missing files in package:', missing.join(', '))
  process.exit(1)
}
console.log(`pack contents OK: ${actual.size} files, ${pack.size} bytes`)
