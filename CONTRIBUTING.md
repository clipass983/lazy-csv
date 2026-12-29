# Contributing

Use Node.js 22 or newer. Run `npm ci` with development dependencies and lifecycle scripts enabled so prepare builds the ESM files and declarations. Run `npm run example` for a local round trip and `npm test` before submitting a change.

For bugs, include a minimal synthetic CSV, options, runtime and expected output. Keep private data out of reports. Include a regression test with fixes and update both READMEs for user-visible changes. For performance changes describe the workload, baseline and variability.

## Release checklist for maintainers

Review Unreleased and CI across Node versions and operating systems. The release coordinator updates the version and lockfile, dates the changelog and builds from a clean checkout. Run the tests and inspect `npm pack` for all three entry points, declarations, license and docs. Install that tarball in an empty project and check imports from `lazy-csv`, `lazy-csv/browser` and `lazy-csv/read` with JavaScript and TypeScript. Wait for independent review and explicit release approval before tagging, creating a GitHub release or publishing the reviewed tarball to npm.
