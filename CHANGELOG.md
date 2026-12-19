# Changelog

## 0.1.0 (unreleased)

- Initial implementation: lazy byte-range reading of large UTF-8 CSV files,
  a fixed-stride index that records cumulative row counts and CSV parser
  state (resumable mid-quoted-field), stable row IDs, diff-based
  replace/insert/delete/append, and streaming output that passes unedited
  regions through as original bytes.
- Optional recent-row cache, measured against the fixed index under a shared
  budget (helps focused access, hurts random/sequential; off by default).
- Browser entry point (`lazytable/browser`) with Blob/File input and a Web
  ReadableStream output; the core has no Node or Buffer dependency.
- Verified on a generated 10 GiB CSV: first-row edit after reading 64 KiB,
  full index build and edited full-stream consumption measured in
  ASTRA_REPORT.md.
