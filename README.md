# codex-daily-lab

AI 駆動開発を検証するための TypeScript / Node.js プロジェクトです。初期実装、テスト、CI の設定、ドキュメントは OpenAI Codex（AI）を使用して開発しました。タスク管理 API を題材に、変更の実装から自動検証、GitHub での PR レビューまでを試せます。

API は Node.js 標準の HTTP・SQLite モジュールで動作します。有料 API、有料サービス、認証キー、外部データベースは不要です。既定ではメモリに保存し、`TASK_DB_PATH` を設定するとファイルに永続化できます。

## ローカルで実行

Node.js 24.x と npm が必要です。nvm を使う場合は `nvm use` でリポジトリの指定バージョンに切り替えられます。

```sh
npm ci
npm run build
npm start
```

API は `http://127.0.0.1:3000` で待ち受けます。ポートを変更する場合は `PORT=4000 npm start` のように指定します。

| メソッド | パス | 応答 |
| --- | --- | --- |
| GET | `/health` | HTTPプロセスの稼働を確認し、`200` と `{"status":"ok"}` を返す |
| GET / HEAD | `/ready` | SQLiteのタスクテーブルを読み取れれば `200`、読み取れなければ `503` |
| GET | `/tasks` | `200` とタスクの一覧（初期状態は `{"tasks":[]}`） |
| POST | `/tasks` | `201` と登録したタスクの `id`、`title` |

`POST /tasks` は `Content-Type: application/json` を指定し、`title` に前後の空白を除いて 1〜120 文字の文字列を渡します。本文の上限は 4 KiB です。

```sh
curl http://127.0.0.1:3000/health
curl -X POST http://127.0.0.1:3000/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"CI の実行を確認する"}'
curl http://127.0.0.1:3000/tasks
```

`GET /ready` はSQLiteのタスクテーブルを最大1行だけ読み取り、成功時は `{"status":"ready"}`、
失敗時は `503` と `{"status":"unavailable"}` を返します。空のテーブルも読み取れれば成功です。
`HEAD /ready` も同じ判定を行い、本文を省略します。どちらも `Cache-Control: no-store` を返します。
`/health` はHTTPの稼働確認に、`/ready` はタスクの読み取り可否の確認に使えます。

## SQLiteでデータを永続化

既定ではメモリ内のSQLiteを使います。再起動後もタスクと冪等性キーを保持するには、次のように起動します。

```sh
mkdir -p data
TASK_DB_PATH=data/tasks.sqlite npm start
```

ファイルとテーブルは初回起動時に作成されます。タスクの登録と冪等性キーの保存は同じトランザクションで行い、
期限内の再試行は再起動後も新規登録を起こしません。タイムアウトや保存エラーでは書き込みがロールバックされます。
`data/` はGitの管理対象外です。

### SQLiteスキーマの更新

起動時に `PRAGMA user_version` を確認し、必要なマイグレーションを順番に実行します。
従来のバージョン番号がない本アプリのデータベースも、従来と同じテーブル定義であれば
既存のタスクと冪等性キーを保持したまま自動更新します。現在のスキーマはバージョン3です。
更新に失敗した場合はスキーマ変更ごとロールバックし、起動を中止します。
対応するバージョンより新しいデータベースでの起動も中止します。
バージョン2では期限切れの冪等性キーを削除するクエリにインデックスを追加しています。

### SQLiteのバックアップ

サーバーが稼働中でも、ファイルに保存されたタスク、冪等性キー、スキーマを
整合性のあるSQLiteスナップショットとしてバックアップできます。

```sh
mkdir -p data/backups
TASK_DB_PATH=data/tasks.sqlite npm run backup -- data/backups/tasks.sqlite
```

コピー後に `PRAGMA integrity_check` を実行し、検証したファイルを保存します。
保存先は新しいファイル名を指定してください。既存ファイルがある場合や、処理に失敗した場合は
エラー終了します。バックアップにはタスクの内容も含まれるため、保存先は適切なアクセス権で管理してください。
### SQLiteのバックアップから復元

バックアップを検証し、新しいDBファイルへ復元します。復元先には、どのプロセスからも使用されていない
新しいファイル名を指定してください。タスクと冪等性キーのテーブルを確認し、必要なマイグレーションを
コピーに適用してから公開します。既存ファイルやSQLiteの補助ファイルがある場合は停止します。

```sh
npm run restore -- data/backups/tasks.sqlite data/tasks-restored.sqlite
TASK_DB_PATH=data/tasks-restored.sqlite npm start
```

起動後に `GET /ready` が `200` を返すことと、`GET /tasks` に期待するタスクがあることを確認できます。
バックアップ時点で保存されていた冪等性キーは元の有効期限を引き継ぎます。

## タスク一覧をページ単位で取得

`GET /tasks?limit=20` でIDの昇順に最大20件取得できます。応答の `nextAfter` が数値の場合は、
次のリクエストの `after` に渡してください。URLを組み立てる代わりに、応答の `Link` ヘッダーにある
`rel="next"` の相対URLを、現在のリクエストURLを基準にたどることもできます。
最後のページでは `nextAfter` が `null` になり、`Link` は省略されます。
次ページがある場合、`HEAD` や条件付きリクエストの `304` でも同じリンクが返ります。

```sh
curl 'http://127.0.0.1:3000/tasks?limit=20'
curl 'http://127.0.0.1:3000/tasks?limit=20&after=20'
```

`limit` は1〜100、`after` は最後に取得したIDです。`after` だけなら最大50件を返します。
値が範囲外・不正・重複の場合は `400` を返します。ページ指定がなければ全件を返します。
ページは取得時点のデータを読み取るため、ページ間で新規登録されたタスクが後続ページに含まれる場合があります。

ページ送りの途中で追加されたタスクを除外するには、初回に `through=latest` を指定します。

```sh
curl -i 'http://127.0.0.1:3000/tasks?limit=20&through=latest'
```

`X-Tasks-Through` が確定した最大IDを示し、次ページの `Link` にも同じ上限が含まれます。
最大IDのタスクを削除しても、確定した上限は維持されます。
手動でURLを組み立てる場合は、前ページの `nextAfter` とこの最大IDを `after` と `through` に渡してください。
`through` のみを指定すると、1ページは最大50件です。

新しいIDから順に取得するには `GET /tasks?order=desc&limit=20` を使います。
最初のページでは `after` を省略し、続きは `Link` をたどるか、同じ `order=desc` と
`after=<nextAfter>` を指定してください。降順では `after` より小さいIDを取得します。
`order` だけを指定した場合の上限は50件です。

`from` は取得する最小IDです。そのIDを含み、昇順と降順の両方で使えます。
例えば `GET /tasks?from=10&through=30&order=desc` は、IDが10〜30のタスクを降順で返します。
次ページのリンクにも `from` が引き継がれます。指定範囲にタスクがなければ空のページを返します。

### ページの総件数を取得

`GET /tasks?from=10&through=latest&includeTotal=true` は、指定したID範囲の総件数を
`X-Total-Count` に返します。総件数には `after` や `limit` を適用しません。
1回の応答では、総件数とページの内容を同じSQLiteスナップショットから読み取ります。
次ページのリンクに `includeTotal=true` が引き継がれ、HEADや本文なしの `304` でも総件数を取得できます。
`through=latest` を初回に指定すると、続きのページにも確定した最大IDが引き継がれ、途中の新規登録は集計から外れます。

### 一覧に変更があったときだけ取得

一覧の応答ヘッダー `ETag` を保存し、同じURLを再取得するときに `If-None-Match` として送れます。
全件取得とページ取得のどちらでも、内容が同じなら本文なしの `304 Not Modified` を返します。
内容が変わった場合は、新しい `ETag` とともに `200` で返します。

`HEAD /tasks` では、同じクエリのGETに対応する `ETag` と `Content-Length` を本文なしで確認できます。
`If-None-Match` も使えます。

```sh
curl -I 'http://127.0.0.1:3000/tasks?limit=20'
```

## タスクを個別に取得・更新・削除

単体登録の `POST /tasks` は、`Location` に `/tasks/1` のような個別URLを返します。
`GET` でタスクを取得し、`HEAD` で同じメタデータを本文なしで確認できます。
受け取った `ETag` を `If-None-Match` に指定すると、変更がなければ `304` が返ります。

`PATCH /tasks/1` に `Content-Type: application/json` と `{"title":"新しいタイトル"}` を送ると、IDを維持してタイトルを更新します。
`DELETE /tasks/1` が成功すると本文なしの `204` を返します。存在しないタスクは `404` です。
`PATCH` や `DELETE` で取得時の `ETag` を `If-Match` に指定できます。現在の値と一致しなければ
`412 Precondition Failed` を返し、変更は適用されません。存在だけを確認する場合は `If-Match: *` を使います。
`PATCH` が成功すると、更新後の `ETag` を返します。
同じSQLiteファイルを使う別の接続が書き込みロックを保持し、待機時間内にロックを取得できない場合、
タスクの登録・更新・削除は `503` と `Retry-After: 1` を返します。1秒以上待ってから再試行できます。
削除したIDは再利用されません。登録の冪等な再試行では元の応答を返し、削除済みのタスクは復元しません。
IDの固定範囲でページを送る場合も、その範囲内でのタイトル更新や削除は後続の取得に反映されます。

## タイトルでタスクを検索

`GET /tasks/search?q=review` でタイトルの部分一致検索ができます。
`q` は前後の空白を除いた1〜120文字です。大文字・小文字やUnicodeの合成表記の違いを吸収します。
`q` を省略すると全タイトルを対象にします。1ページは既定で20件、最大100件です。

`order`、`from`、`through`、`after` はタスク一覧と同じです。次ページの `Link` には検索条件も引き継がれます。
`includeTotal=true` の `X-Total-Count` は、指定範囲内でタイトルが一致した件数です。
`HEAD` と `If-None-Match` も利用できます。

## タスクを一括登録

`POST /tasks/batch` に `Content-Type: application/json` を指定し、`{"tasks":[{"title":"…"}]}` を送ります。
1回に1〜50件、リクエスト本文は32 KiBまでです。すべてのタイトルを検証してから登録し、
成功時は `201` と、入力順にIDを割り当てた `{"tasks":[...]}` を返します。
タイトルに不備がある場合は `400` と該当項目の0始まりの `index` を返し、登録は行いません。

`Idempotency-Key` は一括登録専用の範囲で有効です。同じキーと同じ順序のタイトルで再試行すると、
最初の結果を返します。キーの保持は10分間、上限は1,000件です。

```sh
curl -X POST http://127.0.0.1:3000/tasks/batch \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: batch-1' \
  -d '{"tasks":[{"title":"差分を確認する"},{"title":"テスト結果を確認する"}]}'
```

## タスク登録の再試行

`POST /tasks` に任意の `Idempotency-Key` ヘッダーを送ると、同じキーとタイトルで再試行した場合に
最初の登録結果を再利用します。キーは1〜128文字の英数字・`.`・`_`・`:`・`-` を使用できます。
成功時は `201`、再試行時には `Idempotency-Replayed: true` を返します。
単体登録・一括登録・NDJSONインポートで有効なキーを使うと、`Idempotency-Expires-At` に
有効期限をUTCの日時で返します。再試行で期限は延長されず、期限に達したキーは新規登録として扱われます。
同じキーに異なるタイトルを指定すると `409` です。

キーは登録から10分間、タスクと同じSQLiteデータベースに保持します。有効なキーが1,000件に達すると新しいキーには
`503` と `Retry-After` を返します。待ち時間は、同じ登録種別で空きができるまでの目安です。
保持済みのキーによる再試行は引き続き可能です。
単体登録・一括登録・NDJSONインポートでは、有効なキーの再試行は保存済みの応答を読み取り、
書き込みロックを取得しません。初回の登録が `503` と `Retry-After` を返したときは、
指定された秒数以上待ち、同じキーと内容で再試行してください。

```sh
curl -X POST http://127.0.0.1:3000/tasks \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: task-registration-1' \
  -d '{"title":"重複登録を防ぐ"}'
```

## サーバーを停止

サーバープロセスは `SIGINT`（Ctrl+C）または `SIGTERM` を受けると新規接続を止め、
処理中のリクエストが終わるのを待ちます。待機時間は既定で10秒です。
`SHUTDOWN_TIMEOUT_MS` に1〜60,000ミリ秒を指定できます。
時間内に処理が終わらない場合は残りの接続を切断し、終了コード1を返します。
検証では `PORT=0` を指定すると空いているポートを自動選択し、起動ログで番号を確認できます。

## タスクをファイルに出力

`GET /tasks/export` は、リクエスト開始時点の最大IDを上限に、タスクを ID 昇順で `tasks.ndjson` として出力します。
SQLiteから最大100件ずつ読み取って送信します。送信中に登録されたタスクは次回のエクスポートに含まれます。
1 行につき 1 件の JSON で、各行の末尾は改行です。タスクがない場合は空のNDJSONを返します。
`HEAD /tasks/export` ではダウンロード用のヘッダーを確認できます。

```sh
curl -f -o tasks.ndjson http://127.0.0.1:3000/tasks/export
```

`Accept-Encoding: gzip` を指定すると、NDJSONをストリーミング圧縮します。
`HEAD` でも同じ圧縮方式を選び、ヘッダーだけを返します。圧縮を指定しないクライアントには
通常のNDJSONを返し、gzipと非圧縮の両方を拒否する指定には `406` を返します。

```sh
# 転送時はgzip圧縮し、展開したNDJSONを保存
curl --compressed -f -o tasks.ndjson http://127.0.0.1:3000/tasks/export
```

通信が途中で切れた場合、最後に完全に取得した行のタスクIDを `after` に指定すると、その次から取得できます。
途中で切れた行は破棄してください。たとえば、最後に取得したIDが100なら次のように再開します。

```sh
curl --compressed -f 'http://127.0.0.1:3000/tasks/export?after=100' -o tasks-part2.ndjson
```

`after` は0以上の安全な整数を1つ指定します。不正な値は `400` を返し、続きがなければ空のNDJSONを返します。
初回の `GET` または `HEAD` で応答ヘッダー `X-Export-Through` を保存し、再開時に `through` に渡すと、
初回の最大IDまでに出力範囲を固定できます。たとえばヘッダーの値が250なら、
`GET /tasks/export?after=100&through=250` でIDが100より大きく250以下のレコードを取得できます。
`through` は0以上の安全な整数です。`after` 以下なら応答は空になります。
`through` を省略した場合は、再開時点までに割り当てられた最大IDまでが対象です。削除された行は出力されません。

## NDJSONファイルを取り込む

`POST /tasks/import` に `application/x-ndjson` のファイルを送ると、各行のタイトルを検証し、
新しいIDを割り当てて一括登録します。エクスポートしたIDは引き継ぎません。
1回に1〜50行、32 KiBまで受け付けます。UTF-8で、LF・CRLFと末尾改行の有無に対応します。
空行や不正なJSON、タイトル不備がある場合は登録を中止し、該当行の0始まりの `index` を返します。
50行を超えるファイルは分割してください。冪等性キーはインポート専用の範囲で、10分間・最大1,000件保持します。

```sh
curl -X POST http://127.0.0.1:3000/tasks/import \
  -H 'Content-Type: application/x-ndjson' \
  -H 'Idempotency-Key: import-1' \
  --data-binary @tasks.ndjson
```

## API仕様を確認

`GET /openapi.json` は、APIのエンドポイント、リクエスト・レスポンスの形式、エラーコード、
ヘッダーを OpenAPI 3.1 のJSONで返します。`HEAD` でも仕様の取得可否を確認できます。
APIクライアントやドキュメントツールに渡して利用できます。
取得時の `ETag` を `If-None-Match` に指定すると、仕様が同じ場合は本文なしの `304` が返ります。
`HEAD` でも同じ `ETag` が使え、通常の `200` 応答では `Content-Length` も確認できます。

```sh
curl -f http://127.0.0.1:3000/openapi.json
```

## リクエストをログから追跡

API が処理するリクエストにはサーバーが UUID を割り当て、応答の
`X-Request-ID` ヘッダーで返します。標準出力の JSON ログでは、同じ ID で
HTTP メソッド、ステータス、所要時間（ミリ秒）、完了または切断を確認できます。
応答ヘッダーの送信前に切断された場合、ログのステータスは `null` です。
ログにパス、クエリ、リクエストヘッダー、本文は含まれません。

## APIのメトリクスを確認

`GET /metrics` は、サーバー起動後の完了数、途中切断数、4xx・5xxの件数、
エラー率、平均・最大応答時間（ミリ秒）、応答時間帯ごとの件数をJSONで返します。`HEAD /metrics` ではヘッダーを確認できます。
どちらも `Cache-Control: no-store` を返します。

```sh
curl -f http://127.0.0.1:3000/metrics
```

エラー率は完了した応答に占める4xx・5xxの割合（0〜1）です。応答時間はHTTPハンドラーが
リクエストを受け取ってから応答が完了するまでを計測します。完了が0件の間はエラー率と応答時間を0で返します。
`responseTimeMs.buckets` は、10ms以下、10ms超〜50ms以下、50ms超〜100ms以下、
100ms超〜250ms以下、250ms超〜500ms以下、500ms超〜1,000ms以下、1,000ms超の順に返します。
`upperBoundMs` は各範囲の上限（その値を含む）で、最後の範囲は `null` です。
完了した応答は該当する範囲の `count` に1回だけ加算されます。
途中切断は別に数え、`/metrics` 自体へのアクセスは集計から除外します。
集計はサーバーインスタンスごとにメモリで保持し、再起動するとリセットします。
全体の集計に加え、`routes` には OpenAPI に記載されたパスごとの集計が入ります。
同じパスのすべてのHTTPメソッドをまとめ、未アクセスのルートも0件で返します。
未知のパスは `routes.unmatched` にまとめます。アクセス先の生のパス、クエリ、ヘッダー、本文は記録しません。

## 変更を検証

```sh
npm run lint
npm test
```

`npm test` は TypeScript を型検査・ビルドした後、Node.js 標準のテストランナーで HTTP 統合テストを実行します。GitHub Actions はブランチへの push と `main` 宛てのプルリクエストで、`npm ci`、Lint、テストを実行します。変更は作業ブランチに push し、`main` 宛てのプルリクエストを作成してレビューします。

## Codex の毎日開発 PR

毎日午前3時（日本時間）の Codex 実行は、同じリポジトリの
`codex/auto/<変更名>` ブランチから `main` 宛ての PR を作成します。
自動マージを許可する場合だけ、PR 作成時に本文へ
`Codex-Auto-Merge: <40桁の実際のheadコミットSHA>` を独立した行で記載します。
Codex の接続はリポジトリ所有者名義で PR を作成するため、専用ブランチ名と
SHA の明示を組み合わせて、通常の手動 PR と区別します。手動 PR にはこの指定を使いません。
更新された PR を再度自動マージ対象にする場合は、新しい SHA を明示して CI を通します。

既存の `CI` を変更せず、PR の CI が完了してから `Codex auto-merge` を起動します。
当該 PR の現在のコミットと `main` の SHA、`verify` の Lint・テスト（型チェックを含む）、
マージ可否を確認して、標準の `GITHUB_TOKEN` で Squash Merge します。
結果は PR のタイムラインおよび Actions の実行サマリーで確認できます。
`.github/` 配下を変更する PR、下書き PR、フォークからの PR は手動レビューの対象です。
CI の失敗、競合、設定・権限による拒否がある場合、PR は自動マージされません。

ワークフローは `main` へ導入した後に発生する CI 完了イベントから動作します。
リポジトリでは Squash Merge を許可し、Actions がジョブに指定した `contents: write` を
使用できる必要があります。GitHub の「Allow auto-merge」は不要です。
`main` に保護ルールを設定する場合、GitHub Actions の `verify` を必須チェックに指定し、
マージ前のブランチ最新化を必須にすると、マージ時にも GitHub 側で競合や古いベースを検査できます。
必須承認やマージキューなどのルールは GitHub が適用します。
