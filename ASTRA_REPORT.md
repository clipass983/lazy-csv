# LazyTable implementation report (summary)

Full round-by-round history with measurements: docs/astra-report-history.md.
This file is the short current summary; new rounds append one short section
here and move detail to the history file only when it stops being current.

## Current state (round 5, 2026-12-20)
- Lazy byte-range reading/editing of huge UTF-8 CSV/TSV etc. (delimiter
  option), fixed-stride index with resumable parser state, stable row IDs,
  diff edits (replace/insert/delete/append), rows() range iterator,
  maxRowBytes, strict mode + validate(), optional recent-row cache
  (default off), Node + browser (Blob/File, Web ReadableStream) entries.
- 10 GiB generated CSV: first-row edit after 64 KiB read in 4.52 ms;
  full index 97.9 s; edited full stream 34.1 s; max RSS ~158 MiB.
- 51 tests pass. Real-browser verification still open.
