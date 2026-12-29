# lazy-csv

[English](README.md)

lazy-csvは、大きなUTF-8のCSVやTSVをすべてメモリに読み込まずに、行を取得・編集できるライブラリです。ファイルを開いただけではデータを読み込みません。初回アクセス時に指定行まで順に走査して疎な索引を作成し、以降は索引を使って前後の行へ直接移動できます。数行の置換・挿入・削除ができ、結果はストリームまたはファイルに書き出せます。

一度だけ順に読む場合は、前方向パーサーの方が単純です。小さなファイルの全セルを繰り返し使う場合は、配列に読み込む方が高速です。

Node.js 22 以降・ブラウザ · ESM · 実行時依存なし · [デモ](https://clipass983.github.io/lazy-csv/) · MIT

[Node.js](#nodejs) · [ブラウザ](#ブラウザ) · [読み取り専用](#読み取り専用) · [TSVと入力検証](#区切り文字と入力検証) · [実行例](examples/)

## インストール

`npm install lazy-csv`

TypeScript で Node.js 入口（`lazy-csv`）を使うには `@types/node` が必要です。`npm install -D @types/node` で導入してください。

[読み取りと編集](examples/read-and-edit.mjs) · [ブラウザの Blob](examples/browser-blob.mjs) · [読み取り専用の Blob](examples/read-only.mjs) · [TSV の検証](examples/tsv-validate.mjs)

4 つの例はすべて Node.js で実行できます。読み取り専用の例を試すには、環境に合ったコマンドを使います。

- 作業コピーでは `npm run build` の後に `node examples/read-only.mjs` を実行します。初回は `npm ci` で依存関係の導入とビルドができます。
- パッケージを導入済みのプロジェクトでは `node node_modules/lazy-csv/examples/read-only.mjs` を実行します。

以下のコード例はそれぞれ別の `.mjs` ファイルで試せます。ファイルを扱う例はカレントディレクトリにサンプルを作成し、同名のファイルがあると失敗します。空のディレクトリで実行してください。行番号は見出しも含めて 0 から数えます。

## Node.js

```js
import { writeFile } from 'node:fs/promises'
import { readRow, readRows } from 'lazy-csv'

await writeFile('cities.csv', 'city,value\nTokyo,1\n', { flag: 'wx' })
console.log(await readRow('cities.csv', 1))        // ['Tokyo', '1']
console.log(await readRows('cities.csv', [0, 1]))  // [['city', 'value'], ['Tokyo', '1']]
```

1 行なら `readRow`、複数行なら `readRows` を使います。どちらも第 3 引数に `FileOptions` を指定でき、エラー時もテーブルを閉じます。`readRows` は索引を共有し、重複を含めて指定順に返します。行番号の配列は呼び出し時にコピーします。Node.js のファイル設定もファイルを開く前に確定します。範囲外の行があれば呼び出し全体が RangeError で失敗します。

区切り文字はファイル名や内容からは判定しません。TSV では明示的に指定し、列数を確認してください。指定を忘れると各行が 1 セルとして読まれ、厳密検証も通ってしまうことがあります。互換性のため未知の設定キーは無視されます。ヘッダーが 1 列なら、`delimiter` を `delimeter` と書いていないか確認してください。TypeScript では設定のオブジェクトリテラルに `satisfies Options` を付けると誤記を検出できます。

```js
import { writeFile } from 'node:fs/promises'
import { readRow } from 'lazy-csv'

await writeFile('cities.tsv', 'city\tvalue\nTokyo\t1\n', { flag: 'wx' })
const header = await readRow('cities.tsv', 0, { delimiter: '\t' })
if (header.length !== 2) throw new Error('expected 2 columns; check the delimiter')
console.log(header)  // ['city', 'value']
```

編集や繰り返しの取得には `withCsv` を使います。

```js
import { writeFile } from 'node:fs/promises'
import { withCsv } from 'lazy-csv'

await writeFile('input.csv', 'city,value\nTokyo,1\n', { flag: 'wx' })
await withCsv('input.csv', async table => {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  await table.insertBeforeAt(1, ['Osaka', '3'])
  table.appendRow(['Kyoto', '7'])
  await table.save('edited.csv')
})
```

`replaceRowAt(n, cells)`、`insertBeforeAt(n, cells)`、`deleteRowAt(n)` は `getRow` で現在の位置を調べるため、1 件ずつ await します。挿入後の Tokyo は 2 行目です。位置が変わっても同じ行を編集するには、`getRow` で取得した ID を `replaceRow`、`insertBefore`、`deleteRow` に渡します。

`withCsv(path, fn, options?)` はコールバックの結果を返し、例外時もテーブルを閉じます。読み書きはコールバック内で await してください。手動管理には `openCsv` を使います。

`fn` と `close()` の片方だけが失敗すると、`await withCsv(...)` で元の例外がそのまま発生します。両方が失敗すると `AggregateError` が発生し、`errors[0]` と `cause` にコールバックの例外、`errors[1]` に `close()` の例外が入ります。

`save(path)` は保存先が既に存在すると失敗します。入力ファイルを含む既存ファイルを置き換えるには `await table.save(path, { overwrite: true })` を使います。元のメタデータは引き継がれません。詳細は[保存とファイルオプション](#保存とファイルオプション)を参照してください。

## ブラウザ

`lazy-csv/browser` と `lazy-csv/read` を解決できるバンドラーまたはインポートマップを使います。どちらも `readRow`、`readRows`、`openBlob` に File または Blob を渡せます。編集する場合は `lazy-csv/browser` を使います。この入口の `openBlob` は編集可能なテーブルを同期的に返します。パス指定、`withCsv`、`save` は Node.js 専用です。

```js
import { openBlob } from 'lazy-csv/browser'

const blob = new Blob(['city,value\nTokyo,1\n'])
const table = openBlob(blob)
try {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  table.appendRow(['Kyoto', '7'])
  console.log(await new Response(table.stream()).text())
} finally {
  await table.close()
}
```

`text()` は出力全体をメモリに読み込みます。大きなファイルでは出力先の `WritableStream<Uint8Array>` を指定して `await table.stream().pipeTo(destination)` を使います。出力は読み手の要求に応じて進みます。中断する場合は reader を cancel してください。`BlobSource` は要求された範囲だけを slice します。`new LazyTable(new BlobSource(file), options)` も使えます。

## 読み取り専用

ブラウザでも Node.js でも、`lazy-csv/read` なら編集・ストリーム出力の実装を読み込まずに File や Blob を読めます。次の 2 つの関数は失敗時も自動でテーブルを閉じます。`readRows` は重複を含めて指定順に返します。

```js
import { readRow, readRows } from 'lazy-csv/read'

const blob = new Blob(['city,value\nTokyo,1\nOsaka,2\n'])
console.log(await readRow(blob, 0))           // ['city', 'value']
console.log(await readRows(blob, [2, 1, 2]))  // [['Osaka', '2'], ['Tokyo', '1'], ['Osaka', '2']]
```

索引を再利用するには `openBlob` でテーブルを開き、`finally` で閉じます。`getRow`、`rows`、`validate`、`stats` が使えます。独自の入力には同じ入口の `new ReadTable(source, options)` を使います。

## 見出しの後の最大 100 行を検索する

元の 1 行を 8 MiB までに制限し、最初の Tokyo で検索を止めます。どの入口からも、例外クラス `RowTooLargeError`、`CsvSyntaxError` と型 `Options`、`Source`、`RowId`、`Row`、`RowRange`、`CsvErrorCode` を使えます。Node 用入口では型 `ByteReadable` も使えます。

```js
import { openBlob, RowTooLargeError } from 'lazy-csv/read'

const blob = new Blob(['city,value\nOsaka,2\nTokyo,1\n'])
const table = openBlob(blob, { maxRowBytes: 8 * 1024 * 1024 })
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
- `maxRowBytes` は任意の非負の安全な整数で、既定では追加の制限はありません。`getRow` と `rows` は元行のデコード用に行全体の領域を確保する前に、先頭 BOM と LF または CRLF を含めたバイト長を確認します。超過時は `RowTooLargeError` が発生し、その反復は終了します。編集可能なテーブルでは、例外の `id` で該当行の置換や削除ができます。索引は行境界を走査するので後続行も取得できます。編集済みセル、キャッシュ、出力、プロセス全体のメモリは制限の対象外です。

## 行と出力

- 中断後は新しいシグナルを渡すか、省略して再試行します。走査済みブロックで確定した行境界は残ります。未完の長い行は再走査が必要な場合があります。
- `getRow(n)` はヘッダーを含む編集後の 0 始まりの位置を使います。範囲外は RangeError。ID は同じテーブルで発行されたオブジェクトをそのまま渡します。ブランド付きの `RowId` 型を保ち、`"added" in id` で判別すると、元行は `id.start`、追加行は `id.added` で比較できます。ID を複製しても使えません。型検査をすり抜けた複製は実行時に拒否されます。
- `getRow(n, { signal })` には任意で AbortSignal を渡せます。処理開始時、読み込みの合間、再試行前、行を返す前に中断を確認し、`signal.reason` で Promise を拒否します。順番待ちの短縮や、進行中の読み込み・同期解析の中断はできません。
- ID による編集は同期的で、セルは 1 個以上の文字列です。挿入操作は再編集・削除できる ID を返します。`insertBefore` は挿入先グループの改行を引き継ぎ、なければ LF を使います。置換は元の終端改行を保ちます。
- `appendRow` は空ファイルにも使え、読み込みを行いません。追加行を行番号で取得するときは元ファイルの末尾の確定が必要です。追記は元の終端 LF または CRLF を継承します。終端改行なしなら LF で区切り、最終行は改行なしです。末尾がデータの CR なら、その CR を保つため区切りを CRLF にします。
- `stream()` は呼び出し時点の編集を反映し、Node では非同期反復で `Uint8Array` を返す `Readable`（バイトモード専用で `'data'` リスナーは `Uint8Array` を受け取り、`setEncoding` は型エラー。テキストが必要なら `Readable` に広げる）、ブラウザ用入口では `ReadableStream<Uint8Array>` を返します。未編集範囲は元のバイトを保ちます。保存には全量書き出しが必要です。入力は変更しないでください。行取得は直列化されます。探索中の編集で指定位置の行が変わると、`getRow` はその位置を再確認します。取得完了後に編集し、全ストリームの終了またはキャンセル後に `await table.close()` を呼びます。close は受付済みの行取得と進行中の入力読込を待ち、新しい取得・編集・ストリーム作成を拒否します。

## 保存とファイルオプション

Node 専用の `save(path)` は呼び出し時点の内容を新規ファイルに保存し、テーブルは閉じません。`close()` は開始済みの保存が終わるまで待ちます。保存ごとのエラーを受け取るには各保存を await してください。出力先と同じディレクトリで一時ファイルを書き終えてからハードリンクで公開します。既定ではハードリンクが必要で、既存パスへの保存は失敗します。

入力を含む既存ファイルを置き換えるには `await table.save(path, { overwrite: true })` を使います。書き込み後に rename で原子的に置き換えます。同じテーブルで処理中の読み込みも、その後の読み込みも、元のバイト列にテーブルの編集内容を反映します。Windows で入力を置き換える場合、保存先と同じディレクトリに元ファイルのコピーを作るための追加容量が必要です。rename が失敗した場合も、テーブルは `close()` でコピーを削除するまでそのコピーを参照します。他のハンドルが開いていると置き換えに失敗することがあります。上書きに失敗しても保存先の内容は変わりません。保存結果を読むには開き直してください。シンボリックリンクはリンク自体を置き換えます。元のメタデータは引き継がず、POSIX ではモード 0600 に umask を適用します。強制終了や後片付けの失敗で一時ディレクトリが残ることがあります。後片付けの失敗は Node の警告として通知し、保存の成否には影響しません。

**同じパスに並行して上書きすると、呼び出し順と完了順が異なることがあります。** ファイルの内容は最後に成功した rename で決まります。先に呼び出した `save()` が最後に置き換えると、古い内容が残ります。編集順に保存するには、各 `save()` を `await` してから次の保存を開始してください。

```js
import { withCsv } from 'lazy-csv'

await withCsv('large.csv', async table => {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  await table.save('edited.csv', { overwrite: true })
  await table.replaceRowAt(1, ['Tokyo', '3'])
  await table.save('edited.csv', { overwrite: true })
})
```

`await using` 対応の Node では、`await using table = await openCsv(path)` と書くとスコープを抜ける際に `close()` が呼ばれます。ストリームはその前に終了またはキャンセルしてください。

Node の `openCsv` と `withCsv` のオプション（`FileOptions`）で `checkFileChanges: true` を指定すると、ファイルを読み込むたびに stat を行い、開いた時点とサイズまたは更新時刻が異なる場合にエラーになります。既定では無効です。キャッシュからの取得、パスの差し替え、サイズと更新時刻が同じ変更は検出できないことがあります。入力は変更しないでください。

`openCsv` にディレクトリを指定すると `EISDIR` で失敗します。

## 区切り文字と入力検証

Node でもブラウザでも既定はカンマです。拡張子からは判定しないので、TSV なら `delimiter` に `'\t'`、セミコロン区切りなら `';'` を指定します。タブか、空白からチルダまでの印字可能な ASCII 文字（`"` を除く）1 文字を、索引作成・読み込み・書き出しで共通に使います。

```js
import { writeFile } from 'node:fs/promises'
import { openCsv, CsvSyntaxError } from 'lazy-csv'

await writeFile('data.tsv', 'city\tvalue\nTokyo\t1\n', { flag: 'wx' })
const table = await openCsv('data.tsv', { delimiter: '\t', strict: true })
try {
  const originalRows = await table.validate()
  console.log(originalRows)
  if (originalRows) console.log((await table.getRow(0)).cells)
} catch (error) {
  if (!(error instanceof CsvSyntaxError)) throw error
  console.error(error.code, error.rowIndex, error.byteOffset)
} finally {
  await table.close()
}
```

- **既定**（`strict: false`）。改行は LF または CRLF です。セル先頭の二重引用符だけが引用を開始します。`12"` や ` "x"` の引用符は文字として残ります。閉じ引用符の後の文字や単独 CR はデータです。行の探索中に引用が閉じないまま EOF に達すると、`SyntaxError` を継承した `CsvSyntaxError`（`UNCLOSED_QUOTE`）が出ます。不正な UTF-8 は置換文字に変換して読み、未編集の出力では元バイトを保ちます。編集値に含まれる対を成さない UTF-16 サロゲートは出力時に U+FFFD に変換されます。追記がある場合、EOF で引用が閉じていなければ、追記分を出力する前にストリームが例外を返します。
- **厳密モード**（`strict: true`）。目的の行までに通過する行も含め、走査時に UTF-8 と CSV の構文を検査します。裸の引用符、閉じ引用符の後の接尾辞、引用外の単独 CR を拒否します。編集値に対を成さない UTF-16 サロゲートがあると TypeError が出ます。両モードとも空白、引用内改行、先頭 UTF-8 BOM を保持し、引用内の二重化した引用符を 1 文字に戻します。BOM だけなら 0 行です。先頭行削除でデータの U+FEFF が先頭に露出するときは BOM を補います。行ごとに列数が違っても構いません。
- **事前検査**。`await table.validate({ signal })` または `await table.validate()` で、開く際の `strict` 設定にかかわらず、編集前の元入力全体について UTF-8 と本ライブラリの CSV 方言（LF/CRLF 区切り、設定した区切り文字、列数不揃い可）を厳密に検査し、元行数を返します。RFC 4180 準拠、区切り文字の選択、列数の正しさは保証しません。行全体を展開せず、`maxRowBytes` は適用しません。厳密モードでは検証済み索引を EOF まで延長します。既定モードでは通常の索引を変更せず毎回先頭から別途走査します。中断の扱いは `rows()` と同じです。
- **出力**。厳密モードではストリームの消費に合わせて未検証の入力を調べます。先行チャンクの出力後にエラーになる場合があります。不正入力を保存前に検出するには先に `validate()` を呼び、入力を変更しないでください。ストリーム検査で索引は伸びません。
- **エラー位置**。すべての入口で `CsvSyntaxError` と型 `CsvErrorCode` を公開します。最初に検出した問題の元の論理行番号 `rowIndex` と BOM を含む絶対バイト位置 `byteOffset` はともに 0 始まりです。コードは `BARE_QUOTE`、`AFTER_QUOTE`、`BARE_CR`、`INVALID_UTF8`、`UNCLOSED_QUOTE` です。位置は違反を検出したバイト（単独 CR はその CR）、EOF で文字や引用が途切れた場合はファイルサイズです。

## メモリと独自の入力元

既定値は`indexBudgetBytes = 8388608`, `cacheBytes = 65536`, `recentRows = 0` です。

サイズと件数には非負の安全な整数を使い、`cacheBytes` は正にしてください。索引を小さくすると、チェックポイント間の再走査が増える場合があります。

同じ行を繰り返し取得するなら `const table = await openCsv(path, { recentRows: 1 })` を試せます。1 行 10 バイト（ASCII 9 文字と LF）の 1 万行の Blob で、末尾の `getRow(9999)` を初回取得後に 100 回繰り返しました。他は既定値のままで、この 100 回の再走査量（`stats().parsedBytes` の増分）は 3,200 バイトから 0 になりました。読込量や所要時間の測定ではありません。1 行分につき索引予算を 24 バイト使うため、既定では 0 にしてチェックポイントに予算を残します。初回取得や先頭から一度だけ読む場合には効きません。

- `indexBudgetBytes` は常駐する索引配列のバイト数の上限です。この上限と `stats().indexBytes` は、既定モードの `validate()` が追加で使うチェックポイントなどの一時バッファを含みません。固定索引に最低 24 バイト、要求する直近行 1 件につき 24 バイトを確保できる値にします。直近行の領域を差し引いた残りの予算から、固定チェックポイント 1 件につき 17 バイトを使用します。固定索引の最小間隔は 64 バイトです。直近行の枠数はファイルのバイト数を上限とします。`stats()` は実際の索引配列のバイト数、読込量、走査量、索引済み元行数などを返します。キャッシュは合計 1 MiB 以下で最大 16 ブロック、またはそれより大きい 1 ブロックを保持します。`cacheBytes` が 4 KiB 未満の場合は 1 ブロックです。4 KiB 以上 1 MiB 未満の場合、`validate()` は追加で 1 MiB の 1 ブロックを保持します。索引間隔が 2 KiB 以下で索引済み範囲を再走査するとき、または 4 KiB 以下の元行をデコードするときは、キャッシュミス時の読込単位が最大 4 KiB です。
- 取得行、出力用の編集差分、スナップショット、一時バッファは別途メモリを使います。挿入・削除による位置の変化は AVL 木で管理します。挿入行・追記行の置換は ID から直接検索します。各グループ内の追加行は最大 256 行ずつに分割し、途中の挿入・削除では対象ブロック内の行を移動し、後続ブロックの開始位置を更新します。巨大な単一行は実行環境の配列・文字列上限に達し得ます。永続索引と入力の同時変更には非対応です。
- 独自入力には `new LazyTable(source, options)` を使います。Source は不変である必要があります。読込時に `size` の変化を検出するとエラーになります。Source は安全な整数の `size`、最大 length バイトの Uint8Array を返す非同期 `read(offset, length)`、任意の非同期 `close()` を持ちます。短い読込は再試行し、末尾より前での 0 バイト応答はエラーになります。並行利用時は独立した位置指定読込に対応する必要があります。

## 行の移動にかかる時間

ファイルを開いて最終行を取得するまでをまとめて測定しています。初めて最終行を取得するときは全体を走査します。以降は閉じるまで索引を再利用します。

可変長 ASCII の 256 MiB ファイルで、開いてから最終行を取得するまで **620 ms**、その後のランダム取得は 1 回 **39 µs**、検査を含むプロセスの最大 RSS は **123 MiB** でした。Linux、Node.js 24.22.1、共有 CPU、OS キャッシュが温まっていた可能性のある環境で、独立した 3 プロセスの中央値です。ランダム取得は各回 256 件の中央値を取り、その中央値を示しています。機器や行の構成で結果は変わります。ASCII の 1 行だけで 16 MiB あると、再取得でも 33,221 µs かかりました。

再現にはリポジトリで `npm ci` の後に `node bench-compare.mjs` を実行します。1 GiB のテストファイル用に空き容量を確保してください。
