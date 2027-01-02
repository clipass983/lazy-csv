# lazy-csv

[![npm](https://img.shields.io/npm/v/lazy-csv?style=flat-square&color=6e7781)](https://www.npmjs.com/package/lazy-csv) [![CI](https://img.shields.io/github/actions/workflow/status/clipass983/lazy-csv/ci.yml?style=flat-square)](https://github.com/clipass983/lazy-csv/actions/workflows/ci.yml) ![license](https://img.shields.io/github/license/clipass983/lazy-csv?style=flat-square&color=6e7781)

[English](README.md)

lazy-csv は、大きな UTF-8 の CSV や TSV をすべてメモリに読み込まずに、行を取得・編集できるライブラリです。ファイルを開いただけではデータを読み込みません。初回取得時に指定行まで順に走査して疎な索引を作成し、以降は前の行に戻るときも近くのチェックポイントから走査を再開できます。行の置換・挿入・削除ができ、結果はストリームまたはファイルに書き出せます。

一度だけ順に読む場合は、前方向パーサーの方が単純です。小さなファイルの全セルを繰り返し使う場合は、配列に読み込む方が高速です。

Node.js 22 以降・ブラウザ · ESM · 実行時依存なし · [デモ](https://clipass983.github.io/lazy-csv/)

[公開 API](#公開-api) · [Node.js](#nodejs) · [ブラウザ](#ブラウザ) · [読み取り専用](#読み取り専用) · [TSVと入力検証](#区切り文字と入力検証) · [実行例](examples/)

## インストール

`npm install lazy-csv`

TypeScript で Node.js 入口（`lazy-csv`）を使うには `@types/node` が必要です。`npm install -D @types/node` で導入してください。

[読み取りと編集](examples/read-and-edit.mjs) · [ブラウザの Blob](examples/browser-blob.mjs) · [読み取り専用の Blob](examples/read-only.mjs) · [TSV の検証](examples/tsv-validate.mjs)

4 つの例はすべて Node.js で実行できます。読み取り専用の例を試すには、環境に合ったコマンドを使います。

- 作業コピーでは `npm run build` の後に `node examples/read-only.mjs` を実行します。初回は `npm ci` で依存関係の導入とビルドができます。
- パッケージを導入済みのプロジェクトでは `node node_modules/lazy-csv/examples/read-only.mjs` を実行します。

以下のコード例は、それぞれ別の `.mjs` ファイルにして空のディレクトリで実行してください。パスを使う例は入力ファイルを作成し、同名のファイルがあると失敗します。

## 公開 API

3 つの ESM 入口はすべて `readRow`、`readRows`、`CsvSyntaxError`、`RowTooLargeError` を公開します。入口ごとに異なる実行時のエクスポートを以下に示します。引数名の末尾の `?` は省略可能という意味です。

| インポート元 | 入力 | テーブルを開く方法 | その他のエクスポート |
| --- | --- | --- | --- |
| `lazy-csv` | Node.js のファイルパス | `await openCsv(path, options?)` | `withCsv`、`LazyTable` |
| `lazy-csv/browser` | File または Blob | `openBlob(blob, options?)` | `LazyTable`、`BlobSource` |
| `lazy-csv/read` | File または Blob | `openBlob(blob, options?)` | `ReadTable` |

型 `Options`、`Source`、`RowId`、`Row`、`RowRange`、`RowIterator`、`CsvErrorCode` は、どの入口からも `import type` で取り込めます。型 `FileOptions` と `ByteReadable` は `lazy-csv` 専用です。

行番号は見出しも含めて 0 から数え、非負の安全な整数で指定します。引用符で囲んだセルは複数行にまたがることがあります。

- `await readRow(input, n, options?)` は 1 行のセルを `string[]` で返します。
- `await readRows(input, positions, options?)` は `string[][]` を返します。行番号の配列（`readonly number[]`）を呼び出し時にコピーし、索引を共有して重複も含めて指定順に返します。配列以外を渡すと `TypeError` になります。
- どちらも第 3 引数の設定に `signal` を指定でき、エラー時を含めてテーブルを自動で閉じます。無効な行番号や範囲外の行があれば、呼び出し全体が `RangeError` で失敗します。 ただし、範囲外と確定する前に走査中の CSV に構文エラーを検出すると、先に `CsvSyntaxError` が発生します。

設定は `{ delimiter: '\t' }` のようにオブジェクトで渡します。タブ文字列だけでは `TypeError` になります。`strict`、`checkFileChanges`、`overwrite` は真偽値です。

`delimeter` など未知のキーは実行時に無視されます。TypeScript では設定のオブジェクトリテラルに `satisfies` を付けて誤記を検出できます。

- `openCsv`・`withCsv` には `satisfies FileOptions`、`openBlob` や独自の入力元には `satisfies Options` を使います。どちらの型も `signal` を含みません。`openCsv`、`withCsv`、`openBlob` に `signal` キーを持つ設定オブジェクトを渡すと、変数経由でも `TypeError` になります。
- 単発の読み取りでは、どの入口でも第 3 引数の型を使います。例えば `const options = { delimiter: '\t', signal } satisfies Parameters<typeof readRow>[2]` と書けます。`readRows` には `satisfies Parameters<typeof readRows>[2]` を使います。

## Node.js

```js
import { writeFile } from 'node:fs/promises'
import { readRow, readRows } from 'lazy-csv'

await writeFile('cities.csv', 'city,value\nTokyo,1\n', { flag: 'wx' })
console.log(await readRow('cities.csv', 1))        // ['Tokyo', '1']
console.log(await readRows('cities.csv', [0, 1]))  // [['city', 'value'], ['Tokyo', '1']]
```

`readRow` と `readRows` は第 3 引数に `FileOptions` の各項目に加えて `signal` を指定できます。この 2 つの関数と `openCsv`、`withCsv` はファイルを開く前に設定を確定します。

区切り文字はファイル名や内容からは判定しません。TSV では区切り文字を明示し、全行の列数を確認してください。見出しだけタブ区切りで本文がカンマ区切りでも、`validate()` は成功することがあります。[TSV の検証例](examples/tsv-validate.mjs) では構文と列数の両方を確認します。

```js
import { writeFile } from 'node:fs/promises'
import { withCsv } from 'lazy-csv'

await writeFile('cities.tsv', 'city\tvalue\nTokyo\t1\n', { flag: 'wx' })
await withCsv('cities.tsv', async table => {
  for await (const { cells } of table.rows()) {
    if (cells.length !== 2) throw new Error('expected 2 columns; check the delimiter')
    console.log(cells)
  }
}, { delimiter: '\t', strict: true })
```

編集や繰り返しの取得には `withCsv` を使います。

位置を指定する編集は 1 件ずつ `await` してください。

- `Promise.all([table.deleteRowAt(0), table.deleteRowAt(1)])` では、削除で位置がずれて別の行を消すおそれがあります。
- `table.deleteRowAt(0); await table.save("out.csv")` では、削除が反映される前に保存内容が確定します。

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

未知のオプションキーは無視されます。`validate()` は原本のみを検証します。`getRow()` が返す `cells` はコピーです。変更を反映するには `replaceRow(row.id, row.cells)` を呼びます。

`replaceRowAt(n, cells)`、`insertBeforeAt(n, cells)`、`deleteRowAt(n)` は 1 件ずつ await します。いずれも `getRow(n)` で現在の位置を調べるため、対象行がなければ `RangeError` になります。`replaceRowAt` と `insertBeforeAt` は呼び出し時に `cells` をコピーしてから行を取得します。`await insertBeforeAt(...)` の結果は新しい行の `RowId` です。挿入後の Tokyo の行番号は 2 です。位置が変わっても同じ行を編集するには、`getRow` で取得した ID を `replaceRow`、`insertBefore`、`deleteRow` に渡します。

複数行を削除するときは、残りの対象位置がずれないように行番号の降順で削除します。

```js
for (const n of [3, 1]) await table.deleteRowAt(n)
```

`await withCsv(path, fn, options?)` は `fn` の戻り値（値または Promise）を await し、例外時もテーブルを閉じます。`fn` の前に設定を渡すと `TypeError` になります。読み書きは `fn` 内で await してください。`await openCsv(path, options?)` で開いた場合は `finally` で `await table.close()` を呼びます。

`fn` と `close()` の片方だけが失敗すると、`await withCsv(...)` で元の例外がそのまま発生します。両方が失敗すると `AggregateError` が発生し、`errors[0]` と `cause` にコールバックの例外、`errors[1]` に `close()` の例外が入ります。

`save(path)` は保存先が既に存在すると `code: 'EEXIST'` で失敗します。入力ファイルを含む既存ファイルを置き換えるには `await table.save(path, { overwrite: true })` を使います。元のメタデータは引き継がれません。詳細は[保存とファイルオプション](#保存とファイルオプション)を参照してください。

## ブラウザ

`lazy-csv/browser` と `lazy-csv/read` を解決できるバンドラーまたはインポートマップを使います。どちらの入口でも `readRow`、`readRows`、`openBlob` には File または Blob が必須です。`openBlob` には `Options`、単発読み取りの `readRow` と `readRows` には `ReadOptions`（`Options` に `signal?: AbortSignal` を追加）を任意で指定できます。パス文字列を渡すと `TypeError` になります。パス指定、`withCsv`、`save` には Node.js の `lazy-csv` を使います。両方の `openBlob` がデータを読み込まずにテーブルを同期的に返します。編集する場合は `lazy-csv/browser` を使います。

```js
import { openBlob, readRow } from 'lazy-csv/browser'

const blob = new Blob(['city,value\nTokyo,1\n'])
const table = openBlob(blob)
try {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  table.appendRow(['Kyoto', '7'])
  const bytes = await new Response(table.stream()).arrayBuffer()
  console.log(await readRow(new Blob([bytes]), 1))  // ['Tokyo', '2']
} finally {
  await table.close()
}
```

`arrayBuffer()` は出力の生バイトを保持します。`Response.text()` はデコード時に先頭の UTF-8 BOM を除去します。たとえば `"H\n\uFEFF"` の行番号 0 を削除すると、U+FEFF だけを含む 1 行が残ります。`stream()` が出力するのは、データを保護する BOM とセルの値を合わせた 6 バイト（`EF BB BF EF BB BF`）です。Node.js 24.22.1 ではこの出力に対して `text()` が `""` を返しました。セルの確認には上の例のように生バイトを開き直します。両方の文字を残して文字列にするには `new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)` を使います。

`arrayBuffer()` は出力全体をメモリに読み込みます。大きなファイルでは出力先の `WritableStream<Uint8Array>` を指定して `await table.stream().pipeTo(destination)` を使います。出力は読み手の要求に応じて進みます。中断する場合は reader を cancel してください。`BlobSource` は要求された範囲だけを slice します。`new LazyTable(new BlobSource(file), options)` も使えます。

## 読み取り専用

`lazy-csv/read` なら編集・ストリーム出力の実装を読み込まずに File や Blob を読めます。両方の Blob 入口で Node.js の `node:buffer` の `File` と `Blob` も使えます。

```js
import { readRow, readRows } from 'lazy-csv/read'

const blob = new Blob(['city,value\nTokyo,1\nOsaka,2\n'])
console.log(await readRow(blob, 0))           // ['city', 'value']
console.log(await readRows(blob, [2, 1, 2]))  // [['Osaka', '2'], ['Tokyo', '1'], ['Osaka', '2']]
```

索引を再利用するには `openBlob` が返す `ReadTable` を使い、`finally` で閉じます。`getRow`、`rows`、`validate`、`stats`、`close` が使えます。編集メソッド、`stream`、`save` はありません。独自の入力には同じ入口の `new ReadTable(source, options)` を使います。

## 見出しの後の最大 100 行を検索する

元の 1 行を 8 MiB までに制限し、最初の Tokyo で検索を止めます。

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

- `rows({ start, end, signal })` は `Row` の非同期イテレーターを返します。`start` と `end` には現在の 0 始まりの行番号を指定します。元入力のバイト位置を表す `id.start` と `id.end` は転用しないでください。範囲とシグナルの参照は呼び出し時に確定し、元のシグナルで中断できます。既定は 0 から EOF までで、`end` は含みません。start ≤ end を満たす非負の安全な整数以外は初回取得時に `RangeError` になります。空範囲は読み込まず、開始位置が EOF を超えても正常終了します。
- 最初の取得から反復が始まります。取得の合間に置換できますが、挿入・追記・削除をすると、指定範囲の最終行を取得した直後でも次の `next()` で例外が出ます。必要な位置から再開してください。途中終了には `break` を使います。
- `maxRowBytes` の既定値は `Number.MAX_SAFE_INTEGER` です。`getRow` と `rows` は元行のデコード用に行全体の領域を確保する前に、行番号 0 の先頭 BOM と各行の終端 LF または CRLF を含めてバイト長を確認します。超過時は `RowTooLargeError`（`id`、`bytes`、`limit` を持つ `RangeError`）が発生し、その反復は終了します。後続行は取得できます。例外の `id` で該当行の置換や削除ができるのは、発行元の編集可能なテーブルが開いている間だけです。単発の読み取りや行番号による編集も `getRow` を使うため、この制限を受けます。編集済みセル、キャッシュ、出力、メモリ使用量全体は対象外です。

`maxRowBytes` 超過と範囲外の行番号を区別するには、`error instanceof RangeError` より**先に** `error instanceof RowTooLargeError` を判定してください。上限超過では両方が真になります。無効な行番号や、範囲外と確定した行番号では通常の `RangeError` が発生します。

## キャンセル

全入口で `readRow(input, n, { signal })` や `readRows(input, positions, { signal })` に `AbortSignal` を渡せます。第 4 引数は `TypeError` になります。`close()` 後に元のシグナルを再確認するので、終了処理中の中断でも完了を待ってから呼び出し全体が失敗します。

テーブルでは `getRow(n, { signal })`、`rows({ start, end, signal })`、`validate({ signal })` を使います。不正な設定（`null` や配列など）や無効なシグナル、設定の位置に直接渡したシグナルは `TypeError` になります。`rows` は第 2 引数以降があれば `undefined` でも `TypeError` です。空範囲でも引数エラーや中断は最初の `next()` で通知されます。

`table.rows({ signal }).next()` のように指定してください。`next()` に数値、配列、シグナル、または `start`、`end`、`signal` などの設定キーを持つオブジェクトを渡すと `TypeError` になり、反復が終了します。取得の合間に中断するには、最初に指定したシグナルを中断します。指定範囲の終了を返す直前にも中断を確認します。

JavaScript で `getRow(0, {}, { signal })` や `validate({}, signal)` と書くと、読み込み前に `TypeError` になります。テーブルのコンストラクター、`openCsv`、`openBlob`、`withCsv`、編集メソッド、`stream`、`save` でも、余分な引数に配列、シグナル、または `start`、`end`、`signal` などの設定キーを持つオブジェクトを渡すと `TypeError` になります。これらの操作は `signal` オプションに対応していません。設定オブジェクト内の未知のキーは従来どおり無視します。

順番待ちの終了時と読み込み・行処理の合間に中断を確認し、検出時は `signal.reason` で拒否します。順番待ちや進行中の読み込み・同期解析は中断できません。再試行時は新しいシグナルを使うか省略します。確定済みの行境界は索引に残りますが、未完の行は再走査が必要な場合があります。

## 行と出力

- `await table.getRow(n)` は編集後の位置にある `Row`（`{ id, cells }`）を返します。無効な行番号や範囲外の指定は `RangeError` になります。 ただし、範囲外かどうかを確かめる走査中に構文エラーを検出すると、先に `CsvSyntaxError` が発生します。
- 空ファイルは 0 行、空行は 1 行です。末尾の改行は直前の行を終えるだけなので、`a\n` は 1 行、`a\n\n` は 2 行です。
- **`cells` はコピーです。** `const { id, cells } = await table.getRow(n)` の後で `cells[1]` を変えても、テーブルには `table.replaceRow(id, cells)` を呼ぶまで反映されません。
- **`stream()` と `save()` は行単位で元のバイト列を保持します。** 未編集の行はそのままコピーし、`replaceRow` や `replaceRowAt` で置換した行は全セルを再エンコードします。既定モードで TSV の `FF 09 31 0A` を読むと `['\uFFFD', '1']` になります。`cells[1]` だけを `'2'` に変えて `replaceRow(id, cells)` を呼ぶと、出力は `EF BF BD 09 32 0A` です。未変更の 1 列目も U+FFFD の UTF-8 表現に変わります。`validate()` は元の `FF` を `INVALID_UTF8` として検出します。
- 編集には同じテーブルで発行された ID オブジェクトをブランド付きの `RowId` 型のまま使います。`"added" in id` で追加行（通し番号 `id.added`）と元行（元の行番号 `id.index` とバイト範囲 `[id.start, id.end)`）を判別できます。複製した ID、別のテーブルの ID、削除済みの行の ID は使えません。
- **同じテーブル内**での比較や `Map` のキーには、行の種類を含めます。同じ行を再取得しても別の ID オブジェクトになる場合があり、元行のバイト位置と追加行の通し番号は同じ数値になり得ます。`const rowKey = id => 'added' in id ? 'added:' + id.added : 'original:' + id.start` を使うと、`"\nX"` に `['Y']` を追記した場合も X は `original:1`、Y は `added:1` と区別できます。
- どちらの `LazyTable` でも `replaceRow(id, cells)`、`deleteRow(id)`、`insertBefore(id, cells)`、`appendRow(cells)` は同期的に実行され、挿入と追記は `RowId` を返します。セルの配列には 1 個以上の文字列が必要です。`insertBefore` は挿入先グループの改行を引き継ぎ、なければ LF を使います。置換は元の終端改行を保ちます。
- `appendRow` は空ファイルにも使え、読み込みを行いません。追加行を行番号で取得するときは元ファイルの末尾の確定が必要です。追記は元の終端 LF または CRLF を継承します。終端改行なしなら LF で区切り、最終行は改行なしです。末尾がデータの CR なら、その CR を保つため区切りを CRLF にします。
- `stream()` は呼び出し時点の編集を反映します。ブラウザでは `ReadableStream<Uint8Array>`、Node.js では `ByteReadable` を返します。Node.js の非同期反復、`'data'` リスナー、`forEach` や `reduce` は `Uint8Array` を受け取ります。`read()` の戻り値は `Uint8Array | null` です。
- **Node.js でのテキストモードへの切り替えはすべての参照に影響します。** `const bytes = table.stream()` を `const text: Readable = bytes` としてから `text.setEncoding('utf8')` を呼ぶと、同じストリームの設定が変わります。元の `bytes` も、TypeScript 上は `ByteReadable` のままですが、実際には文字列を返します。バイト列が必要な場合は改めて `table.stream()` を呼んでください。
- 入力は変更しないでください。行取得と検証は直列化されます。探索中の編集で指定位置の行が変わると、`getRow` はその位置を再確認します。処理順を確実にするには取得完了後に編集します。
- 全ストリームの終了またはキャンセル後に `await table.close()` を呼びます。Node.js の `destroy()` とブラウザの `cancel()` は、そのストリームの追加読み込みを、短い読み取り後の再試行も含めて止めます。進行中の読み込みは完了することがあります。テーブルを閉じる際は受付済みの行取得・検証・保存と進行中の入力読み込みの完了を待ちます。終了処理の開始後は新しい読み取り・編集・出力はできません。`close()` を繰り返し呼ぶと同じ Promise が返ります。

## 保存とファイルオプション

Node.js の `save(path)` にはパス文字列を渡します。ファイル URL は `node:url` の `fileURLToPath` で変換します。呼び出し時点の内容を全量書き出し、テーブルは閉じません。`close()` は進行中の保存を待ちます。各保存のエラーは個別に await して確認します。既定では保存先と同じディレクトリに一時ファイルを書き、ハードリンクで保存します。ハードリンク非対応の場合や既存パスへの保存は失敗します。

入力を含む既存ファイルを置き換えるには `await table.save(path, { overwrite: true })` を使います。書き込み後に rename で原子的に置き換えます。同じテーブルで処理中の読み込みも、その後の読み込みも、元のバイト列にテーブルの編集内容を反映します。Windows で入力を置き換える場合、保存先と同じディレクトリに元ファイルのコピーを作るための追加容量が必要です。rename が失敗した場合も、テーブルは `close()` でコピーを削除するまでそのコピーを参照します。他のハンドルが開いていると置き換えに失敗することがあります。上書きに失敗しても保存先の内容は変わりません。保存結果を読むには開き直してください。シンボリックリンクはリンク自体を置き換えます。元のメタデータは引き継がず、POSIX ではモード 0600 に umask を適用します。強制終了や後片付けの失敗で一時ディレクトリが残ることがあります。後片付けの失敗は Node の警告として通知し、保存の成否には影響しません。

**同じパスに並行して上書きすると、呼び出し順と完了順が異なることがあります。** ファイルの内容は最後に成功した rename で決まります。先に呼び出した `save()` が最後に置き換えると、古い内容が残ります。編集順に保存するには、各 `save()` を `await` してから次の保存を開始してください。

```js
import { writeFile } from 'node:fs/promises'
import { readRow, withCsv } from 'lazy-csv'

const path = 'updates.csv'
await writeFile(path, 'city,value\nTokyo,1\n', { flag: 'wx' })
await withCsv(path, async table => {
  await table.replaceRowAt(1, ['Tokyo', '2'])
  await table.save(path, { overwrite: true })
  await table.replaceRowAt(1, ['Tokyo', '3'])
  await table.save(path, { overwrite: true })
})
console.log(await readRow(path, 1))  // ['Tokyo', '3']
```

`await using` 対応の Node では、`await using table = await openCsv(path)` と書くとスコープを抜ける際に `close()` が呼ばれます。ストリームはその前に終了またはキャンセルしてください。

Node.js の `openCsv`、`withCsv`、`readRow`、`readRows` のオプション（`FileOptions`）で `checkFileChanges: true` を指定すると、ファイルを読み込むたびに stat を行い、開いた時点とサイズまたは更新時刻（ファイルシステムの精度の範囲でナノ秒単位）が異なる場合にエラーになります。既定では無効です。キャッシュからの取得、パスの差し替え、サイズと更新時刻が同じ変更は検出できないことがあります。入力は変更しないでください。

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

- **既定**（`strict: false`）。セル先頭の二重引用符だけが引用を開始します。`12"` や ` "x"` の引用符、閉じ引用符の後の文字、単独 CR はデータです。不正な UTF-8 は読み取り時に、編集値の対を成さない UTF-16 サロゲートは出力時に U+FFFD になります。
- **既定の出力では解析を省くことがあります。** 追記がなければ `stream()` と `save()` は未検証の末尾をそのままコピーできます。`'ok\n"bad'` の先頭行だけを `['new']` に置換すると、引用符が閉じていない `'new\n"bad'` のまま保存に成功します。行の探索中に引用が閉じず EOF に達すると `CsvSyntaxError`（`SyntaxError` の一種、コード `UNCLOSED_QUOTE`）が出ます。追記分の出力前にもこの検査を行います。
- **厳密モード**（`strict: true`）。探索で通過する行も含め UTF-8 と CSV 構文を検査し、裸の引用符、閉じ引用符の後の文字、引用外の単独 CR を拒否します。編集値に対を成さないサロゲートがあれば `TypeError` です。`stream()` と `save()` は出力時に未検証の入力を調べ、上の例では `UNCLOSED_QUOTE` で失敗します。索引は伸びません。ストリームでは一部出力後に失敗する場合があります。
- **両モード共通**。改行は LF または CRLF で、列数は不揃いでも構いません。空白や引用内の改行は保持し、引用内の二重化した引用符は 1 文字に戻します。先頭の UTF-8 BOM は最初のセルから除き、出力では保持します。BOM だけなら 0 行です。先頭行削除で U+FEFF が露出すると BOM を補います。
- **出力前に検査するには** `await table.validate()` を実行し、入力を変更しないでください。両モードとも元入力全体の UTF-8 と CSV 構文を指定の区切り文字で厳密に検査し、編集を除く元行数を返します。行を展開せず、`maxRowBytes` は適用しません。RFC 4180 準拠、区切り文字の選択、列数は保証しません。厳密モードでは索引を EOF まで延長し、既定では索引を変えず毎回先頭から走査します。`validate({ signal })` の中断は `rows()` と同様です。
- **エラー位置**。すべての入口で `CsvSyntaxError` と型 `CsvErrorCode` を公開します。最初に検出した問題の元の論理行番号 `rowIndex` と BOM を含む絶対バイト位置 `byteOffset` はともに 0 始まりです。コードは `BARE_QUOTE`、`AFTER_QUOTE`、`BARE_CR`、`INVALID_UTF8`、`UNCLOSED_QUOTE` です。位置は違反を検出したバイト（単独 CR はその CR）、EOF で文字や引用が途切れた場合はファイルサイズです。

## メモリと独自の入力元

既定値は `indexBudgetBytes = 8388608`、`cacheBytes = 65536`、`recentRows = 0` です。

サイズと件数には非負の安全な整数を使い、`cacheBytes` は正にしてください。入力全体が 1 ブロックに収まる設定では、先頭行の取得だけでも `maxRowBytes` の判定前に全体を読み込むことがあります。索引を小さくすると、チェックポイント間の再走査が増える場合があります。

同じ行を繰り返し取得するなら `const table = await openCsv(path, { recentRows: 1 })` を試せます。1 行 10 バイト（ASCII 9 文字と LF）の 1 万行の Blob で、末尾の `getRow(9999)` を初回取得後に 100 回繰り返しました。他は既定値のままで、この 100 回の再走査量（`stats().parsedBytes` の増分）は 3,200 バイトから 0 になりました。読込量や所要時間の測定ではありません。1 行分につき索引予算を 24 バイト使うため、既定では 0 にしてチェックポイントに予算を残します。初回取得や先頭から一度だけ読む場合には効きません。

- `indexBudgetBytes` は常駐する索引配列のバイト数の上限です。最低でも 24 バイトに、要求する `recentRows` の枠 1 件につき 24 バイトを加えた値が必要です。実際の枠数は入力のバイト数を上限とします。固定チェックポイント 1 件につき 17 バイトを使用し、最小間隔は 64 バイトです。既定モードの `validate()` が追加で使うチェックポイントなどの一時バッファは予算に含みません。
- `cacheBytes` は入力の 1 ブロックのサイズです。16 MiB を超える指定では 1 MiB 単位で読みます。キャッシュは合計 1 MiB 以下で最大 16 ブロック、またはそれより大きい 1 ブロックを保持します。4 KiB 未満の場合は 1 ブロックです。索引間隔が 2 KiB 以下で索引済み範囲を再走査するとき、または 4 KiB 以下の元行をデコードするときは、キャッシュミス時の読み込み単位が最大 4 KiB です。
- `cacheBytes` が 4 KiB 以上 1 MiB 未満の場合、`validate()` は追加で最大 1 MiB のブロックを 1 つ使うことがあります。検証成功後も再利用のために保持するのは、既定モードで入力が 1 MiB 以下の場合だけです。
- 取得行、出力用の編集差分、スナップショット、一時バッファは別途メモリを使います。挿入・削除による位置の変化は AVL 木で管理します。挿入行・追記行の置換は ID から直接検索します。各グループ内の追加行は最大 256 行ずつに分割し、途中の挿入・削除では対象ブロック内の行を移動し、後続ブロックの開始位置を更新します。巨大な単一行は実行環境の配列・文字列上限に達し得ます。永続索引と入力の同時変更には非対応です。
- 独自の入力元を使う場合は、`new LazyTable(source, options)` または `new ReadTable(source, options)` に `Source` と任意の `Options` を渡します。入力元は不変である必要があり、読み込み時に `size` の変化を検出するとエラーになります。`Source` にはバイト数を表す非負の安全な整数 `size` と、`Uint8Array` を返す非同期 `read(offset, length)` が必要です。非同期 `close()` は任意です。短い読み込みではビューの実バイト数だけ進めて再試行します。末尾より前の 0 バイト応答や `length` を超える応答はエラーです。並行利用時は独立した位置指定読み込みに対応する必要があります。

### `table.stats()` の見方

close 後も、キャッシュと索引を解放する直前の統計値を確認できます。

| フィールド | 意味 |
| --- | --- |
| `reads`、`bytesRead` | 再読み込みを含む入力元からの読み込み回数とバイト数 |
| `indexedBytes`、`indexedRows` | 通常の索引がカバーする編集前のバイト数と行数 |
| `parsedBytes` | 行探索と検証での走査バイト数。再走査を含み、ストリームの検査は除く |
| `hits` | `recentRows` の枠がヒットした回数。入力ブロックのキャッシュとは別に集計 |
| `stride`、`indexBytes` | チェックポイントの間隔（バイト）と常駐する索引配列の実バイト数 |

## 行の移動にかかる時間

ファイルを開いて最終行を取得するまでをまとめて測定しています。初めて最終行を取得するときは全体を走査します。以降は閉じるまで索引を再利用します。

可変長 ASCII の 256 MiB ファイルで、開いてから最終行を取得するまで **620 ms**、その後のランダム取得は 1 回 **39 µs**、検査を含むプロセスの最大 RSS は **123 MiB** でした。Linux、Node.js 24.22.1、共有 CPU、OS キャッシュが温まっていた可能性のある環境で、独立した 3 プロセスの中央値です。ランダム取得は各回 256 件の中央値を取り、その中央値を示しています。機器や行の構成で結果は変わります。ASCII の 1 行だけで 16 MiB あると、再取得でも 33,221 µs かかりました。

再現にはリポジトリで `npm ci` の後に `node bench-compare.mjs` を実行します。1 GiB のテストファイル用に空き容量を確保してください。
