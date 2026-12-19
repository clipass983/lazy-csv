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

## 第6ラウンド — 挿入行の置換を高速化

- 既存の ID マップから追加行の実体を直接参照し、各追加行に所属グループへの参照を1つ保持。
  同じ元行の前に k 行ある場合、replaceRow の対象検索は O(k) から平均 O(1) に。
  セルのコピー費用は別。追加行を基準にした挿入と削除では引き続き配列を検索する。
- Node v24.22.1、変更前後各1回。1バイトの元行の前に ['x'] を1,000行挿入し
  逆順に ['y'] へ置換してウォームアップ。新しい表で同様に10,000行を挿入し、
  逆順の replaceRow 10,000回のみを performance.now() で計測。698.74 ms → 1.53 ms。
- npm test 全5ファイル合格。元行削除後の兄弟行の挿入・削除、ID、置換、
  スナップショット、削除済み ID の拒否を回帰テストに追加。公開 API の変更なし。
