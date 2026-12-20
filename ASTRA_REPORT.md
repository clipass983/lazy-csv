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

## 第7ラウンド（正しさ監査・敵対的fuzz）

- 修正1。探索中の先行行削除で旧位置と新しい置換値・追記位置が混在。getRow は構造変更後に位置を再解決し、対象変更時に再探索する。
- 修正2。既定モードで未閉鎖の引用内に追記行が入った。追記時は出力中に未探索部分の引用状態を検査し、EOF で未閉鎖なら追記前に例外。先行チャンクは届き得る。
- 公開シグネチャ・バージョンは維持。両修正と境界ケースの計3テストを追加。npm test 1回、5ファイル全通過（失敗0）。
- 小入力の固定seed 731、1,000件×12操作。各操作後の行と最終出力の再読込を配列モデルと比較し、不一致0。
- 全95区切り文字×読込幅1/64/65の285条件。二重引用符の64B境界、UTF-8分割、strict の取得・検証・出力の元行番号と絶対バイト位置に不一致なし。
- 維持。セル途中の引用符・閉じ引用符後のsuffix・単独CRは既定モードのデータ。追記なしの生出力は未閉鎖でも原本保全を優先。
- 維持。LF/CRLF混在・末尾改行なし・空行は実在するレコードのみ数え、空ファイルとBOM単独は0行。先頭以外のBOMはセル値。
- 維持。262,151Bの行で上限を行長±1と同値に設定し、超過時のみ拒否。BOMとCRLFも原本の行長に含む。
- 維持。挿入行基準の連鎖・追記後の置換/削除は順序を保持。配列検索は正しさに問題なく変更なし。
- 維持。削除済み・他表IDは有効な編集対象でないため拒否。close後の新規取得・検証・編集・出力も拒否。
- 維持。stream は呼出時の編集を固定。rows は位置ずれ防止のため構造変更を拒否し、signal は読込・行の合間に協調中断。
- 維持。短いSource読込は不足分を再取得。EOF前の0Bは進捗不能のため取得・検証・出力で拒否。

## 第8ラウンド（速度）

- Node v24.22.1、bench.mjs と同じ64 B行を524288行（32 MiB）書いたファイル。
  openCsv 既定設定（strict のみ切替）、毎回新規テーブル。open 後の getRow(524287)
  と直後の無編集 stream 全量消費を順に計測。各3回の中央値、単位 ms。
- 索引構築＋末尾取得は既定 264→218（−17%、127→154 MB/s）、
  strict 242→203（−16%、139→165 MB/s）。10 GiB への外挿はしない。
- stream は既定 71→62、strict 59→53。変動幅が大きく実装も変更なし、改善とは扱わない。
- 支配的な索引走査で Bare→Bare の連続遷移を4 B単位で確認し、直前の結果への依存を削減。
  同じ遷移表を使い、チェックポイントと読取範囲を越えない。引用符・strict の規則は維持。
- 1 Bずつ自己遷移を確認する試作は既定 249（199〜329）、strict 195。
  既定で差が小さく不安定なため不採用。編集・rows・ランダム取得の個別最適化は見送り。
- 4位置で区切り文字、引用符、CR、不正UTF-8とエラー位置を両モードで回帰確認。
