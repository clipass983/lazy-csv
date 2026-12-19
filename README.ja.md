# LazyTable

[English](README.md)

Node.js 22 以降またはブラウザ向け API で UTF-8 CSV をバイト範囲ごとに読み込み、編集するライブラリ。ESM、実行時依存なし。MIT © 2026 clipasu。

## ソースから実行

```sh
npm ci
npm test
npm run example
```

ソースや Git からの導入時は prepare が `npm run build` を実行します。この段階では開発依存とライフサイクルスクリプトを有効にしてください。

## Node.js の使用例（既定値）

```js
import { openCsv } from 'lazytable'
import { pipeline } from 'node:stream/promises'
import { createWriteStream } from 'node:fs'

const table = await openCsv('large.csv', {
  indexBudgetBytes: 8 * 1024 * 1024,
  cacheBytes: 65536,
  recentRows: 0
})
try {
  const row = await table.getRow(10)
  table.replaceRow(row.id, ['Tokyo', '42'])
  const extra = table.insertBefore(row.id, ['大阪', '3'])
  table.deleteRow(extra)
  table.appendRow(['Kyoto', '7'])
  await pipeline(table.stream(), createWriteStream('edited.csv', { flags: 'wx' }))
} finally {
  await table.close()
}
```

## ブラウザ用の入口

パッケージのサブパスに対応するバンドラー等で `lazytable/browser` を使います。同期関数 `openBlob` に File または Blob を渡し、出力先には `WritableStream<Uint8Array>` を指定します。

```js
import { openBlob } from 'lazytable/browser'

export async function edit(file, destination) {
  const table = openBlob(file, { cacheBytes: 65536 })
  try {
    table.appendRow(['Kyoto', '7'])
    await table.stream().pipeTo(destination)
  } finally {
    await table.close()
  }
}
```

`BlobSource` は要求された範囲だけを slice します。`new LazyTable(new BlobSource(file), options)` も使えます。出力は読み手の要求に応じて進みます。中断する場合は reader を cancel してください。**Node.js 上の File、Blob、Web Streams で検証済みです。Bun でブラウザ向けにバンドルしました。実ブラウザでの動作は未検証です。**

## 行範囲の取得と元行サイズの上限

両方の入口から `Row`、`RowRange`、`RowTooLargeError` を利用できます。次の例ではヘッダーの後の最大 100 行を検索し、最初の一致で停止します。

```js
import { openCsv, RowTooLargeError } from 'lazytable'

const table = await openCsv('large.csv', { maxRowBytes: 8 * 1024 * 1024 })
try {
  for await (const { id, cells } of table.rows({ start: 1, end: 101 })) {
    if (cells[0] === 'Tokyo') {
      console.log(id, cells)
      break
    }
  }
} catch (error) {
  if (!(error instanceof RowTooLargeError)) throw error
  console.warn(error.id, error.bytes, error.limit)
} finally {
  await table.close()
}
```

- `rows({ start, end, signal })` は編集後の行を必要に応じて取得する非同期イテレーターです。既定は 0 から末尾までで、end の行は含みません。範囲は start ≤ end を満たす非負の安全な整数で指定します。空範囲は読み込みを行いません。開始位置が末尾を超える場合も含め、EOF で正常終了します。
- 反復は最初の取得要求から始まります。取得の合間の置換は可能です。挿入・追記・削除をするとイテレーターは無効になり、次の行を取得しようとすると例外が出ます。必要な位置から再開してください。`break` で停止でき、AbortSignal も渡せます。中断は読込や行処理の合間に確認し、進行中の読込や同期処理は中断できません。
- `maxRowBytes` は任意の非負の安全な整数で、既定では追加の制限はありません。`getRow` と `rows` は元行のデコード用に行全体の領域を確保する前に、先頭 BOM と LF または CRLF を含めたバイト長を確認します。超過時は `RowTooLargeError` が発生し、その反復は終了します。例外の `id` で該当行の置換や削除ができます。索引は行境界を走査するので後続行も取得できます。編集済みセル、キャッシュ、出力、プロセス全体のメモリは制限の対象外です。

## 行と出力

- `getRow(n)` はヘッダーを含む編集後の 0 始まりの位置を使います。範囲外は RangeError。ID は同じテーブルで発行されたオブジェクトをそのまま渡します。元行は `id.start`、追加行は `id.added` で比較できます。ID の複製はできません。
- 編集は同期的で、セルは 1 個以上の文字列です。どちらの挿入方法も再編集・削除できる ID を返します。`insertBefore` は挿入先グループの改行を引き継ぎ、なければ LF を使います。置換は元の終端改行を保ちます。
- `appendRow` は空ファイルにも使え、読み込みを行いません。追加行を行番号で取得するときは元ファイルの末尾の確定が必要です。追記は元の終端 LF または CRLF を継承します。終端改行なしなら LF で区切り、最終行は改行なしです。末尾がデータの CR なら、その CR を保つため区切りを CRLF にします。
- `stream()` は呼び出し時点の編集を反映し、Node では Readable、ブラウザ用入口では `ReadableStream<Uint8Array>` を返します。未編集範囲は元のバイトを保ちます。保存には別の出力先への全量書き出しが必要です。入力は変更しないでください。行取得は直列化されます。取得完了後に編集し、全ストリームの終了またはキャンセル後に `await table.close()` を呼びます。close は受付済みの行取得と進行中の入力読込を待ち、新しい取得・編集・ストリーム作成を拒否します。

## CSV の解釈

カンマ区切りで改行は LF または CRLF です。セル先頭の二重引用符だけが引用を開始します。`12"` や ` "x"` の引用符は文字として残ります。空白やタブは除去しません。引用内で二重化した引用符は 1 文字に戻し、改行はデータとして扱います。閉じ引用符の後の文字は次のカンマか行末まで保持します。引用が閉じないまま末尾に達すると走査時に例外が出ます。先頭の UTF-8 BOM は出力時に保ち、BOM だけの入力は 0 行です。先頭行の削除によりデータの U+FEFF が先頭に露出する場合、再読込で文字が消えないよう BOM を付けます。厳密な形式検証は行いません。

## リソースと制約

- `indexBudgetBytes` は上限です。固定索引に最低 24 バイト、要求する直近行 1 件につき 24 バイトを確保できる値にします。固定索引の最小間隔は 64 バイトです。直近行の枠数はファイルのバイト数を上限とします。`stats()` は実際の索引配列のバイト数、読込量、走査量、索引済み元行数などを返します。`cacheBytes` を上限に 1 ブロックを保持します。索引済みの短い範囲は最大 4 KiB 単位で読みます。
- 取得行、出力用の編集差分、スナップショット、一時バッファは別途メモリを使います。挿入・削除による位置の変化は AVL 木で管理します。追記行の置換は ID から直接検索します。同じグループ内の途中への挿入・削除や、元行の直前に挿入した行の置換は線形時間がかかる場合があります。巨大な単一行は実行環境の配列・文字列上限に達し得ます。永続索引と入力の同時変更には非対応です。
- 独自入力には `new LazyTable(source, options)` を使います。Source は安全な整数の `size`、最大 length バイトの Uint8Array を返す非同期 `read(offset, length)`、任意の非同期 `close()` を持ちます。短い読込は再試行し、末尾より前での 0 バイト応答はエラーになります。並行利用時は独立した位置指定読込に対応する必要があります。

## リポジトリ内のベンチマーク

`npm run bench:range` は 5 万行の追記、2,000 行の置換、8 MiB のファイルの連続取得を測定します。`npm run bench:final` は交互編集、5 万行の追記、64 MiB の実ファイルを測定します。メモリ上の走査と 2 万件の編集は `npm run review`、作業ディレクトリに最大 10 GiB を一時生成する測定は `npm run bench` です。下記の変数を 1 つだけ 1 にすると対象を絞れます。測定結果は ASTRA_REPORT.md にあります。

- `SMALL_ONLY` — 64 MiB の出力とアクセス傾向比較
- `EXPORT_ONLY` — 64 MiB の出力
- `PREFIX_ONLY` — 10 GiB の先頭編集
- `FULL_ONLY` — 10 GiB の末尾取得と全量出力

