# 農薬在庫管理システム v1.0.0

農薬の**入荷・保管・使用履歴**を記録し、**現在在庫量**と**有効期限**を管理する Web アプリケーションです。
容器（1本・1袋）ごとにロットIDを自動採番し、誰がいつ何をどれだけ使ったかを残します。

- フロントエンド: HTML / CSS / JavaScript（ビルド不要）
- バックエンド: **Supabase**（認証・API・PostgreSQL）
- データベース: **PostgreSQL**
- デプロイ: **Vercel**（静的サイトとして配信）
- 認証: **メールアドレス＋パスワード**
- バージョン: **v1.0.0**

> 初心者の方向けに、コピー＆ペーストで進められる手順で書いています。
> 所要時間は約 20 分です。

---

## 目次

1. [システム概要](#1-システム概要)
2. [インストール手順](#2-インストール手順)
3. [Supabase 設定手順](#3-supabase-設定手順)
4. [Vercel デプロイ手順](#4-vercel-デプロイ手順)
5. [農薬登録方法](#5-農薬登録方法)
6. [使用履歴登録方法](#6-使用履歴登録方法)
7. [CSV 出力方法](#7-csv-出力方法)
8. [バックアップ方法](#8-バックアップ方法)
9. [トラブルシューティング](#9-トラブルシューティング)

---

## 1. システム概要

### 1-1. 何ができるか

| 機能 | 内容 |
|---|---|
| 農薬在庫管理 | 入荷した容器ごとに1レコード。ロットIDを自動採番（`20261129-001`） |
| 使用履歴管理 | 使用年月日・作業者・確認者・作業前後の重量・備考を記録 |
| 在庫量の自動計算 | **現在在庫量 ＝ 最新の作業後重量**（DB のトリガーが自動更新） |
| 使用量の自動計算 | **使用量 ＝ 作業前重量 − 作業後重量**（DB の生成列。手入力不可） |
| 有効期限管理 | 残日数を計算し、緑／黄／橙／赤の4段階で色分け |
| アラート | 180日以内・90日以内・30日以内・在庫不足（初期重量の20%以下） |
| 監査 | 登録・更新・削除を `pesticide_audit_log` に自動記録（アプリからは改ざん不可） |
| CSV 出力 | 農薬マスター・使用履歴を Excel で開ける形式で保存 |

### 1-2. 構成

```
ブラウザ（HTML/CSS/JS）
      │  supabase-js（メール認証 + REST）
      ▼
Supabase ─ PostgreSQL
   ├ auth.users           … メール／パスワード
   ├ pesticide_master     … 農薬在庫マスター（容器単位）
   ├ pesticide_usage      … 使用履歴
   ├ pesticide_audit_log  … 監査ログ（トリガー専用）
   └ v_inventory / v_usage / v_dashboard / v_alerts … 画面用ビュー
```

サーバー側のプログラムはありません。**計算・採番・状態更新はすべて PostgreSQL のトリガーとビュー**で行うため、
画面を経由しない更新（Supabase の Table Editor での修正など）でもデータが壊れません。

### 1-3. ファイル構成

```
pesticide-stock-manager-v1.0.0/
├── index.html            画面の土台（1ページ）
├── css/app.css           スタイル
├── js/
│   ├── config.js         ★ Supabase の URL と anon キーを書く（最初に編集）
│   ├── db.js             データアクセス（Supabase）
│   └── app.js            画面ロジック
├── sql/
│   ├── database_schema.sql   テーブル・トリガー・ビュー・RLS
│   └── seed_data.sql         初期データ（農薬5件・使用履歴10件）
├── docs/
│   ├── SUPABASE_SETUP.md     Supabase 設定手順（画像なし・全手順）
│   ├── VERCEL_DEPLOY.md      Vercel デプロイ手順
│   └── database_schema.sql は sql/ を参照
├── vercel.json           配信設定
├── README.md             このファイル
└── CHANGELOG.md
```

---

## 2. インストール手順

### 2-1. 必要なもの

- Node.js 18 以上（Vercel CLI を使う場合のみ。静的サイトなのでなくても動きます）
- Git（Vercel と GitHub を連携する場合）
- Supabase アカウント（無料プランで可）
- Vercel アカウント（無料プランで可）

### 2-2. 手元で動かす（3ステップ）

```bash
# 1. ZIP を展開してフォルダへ移動
cd pesticide-stock-manager-v1.0.0

# 2. そのフォルダを簡易サーバーで公開（Python がある場合）
python3 -m http.server 5500

# 3. ブラウザで開く
#    http://localhost:5500/
```

> `index.html` をダブルクリックして `file://` で開くと、ブラウザの制限で
> モジュール（js/app.js）が読み込めません。必ず上記の簡易サーバーを使ってください。
> Node.js がある場合は `npx serve .` でも構いません。

初回は「接続設定が必要です」と表示されます。次の章で Supabase を設定し、
`js/config.js` に URL とキーを書くと画面が使えるようになります。

---

## 3. Supabase 設定手順

詳しい手順は [`docs/SUPABASE_SETUP.md`](docs/SUPABASE_SETUP.md) にあります。要点だけ示します。

### 3-1. プロジェクトを作る

1. <https://supabase.com/> にログイン → **New project**
2. Name に `pesticide-stock`、Region は **Northeast Asia (Tokyo)**、DB Password を控えて作成
3. 作成完了まで 1〜2 分待つ

### 3-2. テーブルを作る

1. 左メニュー **SQL Editor** → **New query**
2. `sql/database_schema.sql` の中身をすべて貼り付けて **Run**
   → `Success. No rows returned` と出れば成功
3. 続けてもう一度 **New query** → `sql/seed_data.sql` を貼り付けて **Run**
   → 最後に `master_rows / usage_rows / audit_rows` と一覧が表示されます

### 3-3. ログインユーザーを作る

1. 左メニュー **Authentication** → **Users** → **Add user** → **Create new user**
2. メールアドレスとパスワードを入力（**Auto Confirm User** をオンにする）
3. 社内利用のみの場合は **Authentication** → **Providers** → **Email** で
   **Allow new users to sign up** をオフにする（勝手に登録されないようにする）

### 3-4. 接続情報を書く

1. **Project Settings**（歯車）→ **API**
2. **Project URL** と **anon public** キーをコピー
3. `js/config.js` を開いて 2 行を書き換える

```js
export const SUPABASE_URL = 'https://abcdefghijklmnop.supabase.co';
export const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...';
```

4. ブラウザを再読み込み → ログイン画面が出れば設定完了です

> **anon キーは公開してよいキー**です。データは Row Level Security で守られます。
> `service_role` キーは絶対に `config.js` に書かないでください（全データを操作できてしまいます）。

---

## 4. Vercel デプロイ手順

詳しい手順は [`docs/VERCEL_DEPLOY.md`](docs/VERCEL_DEPLOY.md) にあります。

### 4-1. GitHub 経由（おすすめ）

```bash
cd pesticide-stock-manager-v1.0.0
git init
git add .
git commit -m "農薬在庫管理システム v1.0.0"
git branch -M main
git remote add origin https://github.com/<あなたのアカウント>/pesticide-stock-manager.git
git push -u origin main
```

1. <https://vercel.com/new> → **Import Git Repository** で上のリポジトリを選択
2. **Framework Preset: Other**、Build Command は空欄、Output Directory は空欄のまま **Deploy**
3. 数十秒で `https://<プロジェクト名>.vercel.app` が発行されます

### 4-2. CLI 経由

```bash
npm i -g vercel
cd pesticide-stock-manager-v1.0.0
vercel          # 初回はログインと設定の質問に答える（すべて Enter で可）
vercel --prod   # 本番公開
```

### 4-3. デプロイ後に必ずやること

Vercel の URL を Supabase に登録します。

1. Supabase → **Authentication** → **URL Configuration**
2. **Site URL** に `https://<プロジェクト名>.vercel.app`
3. **Redirect URLs** に `https://<プロジェクト名>.vercel.app/**` を追加して **Save**

これを忘れると、確認メールのリンクやログイン後の戻り先が `localhost` のままになります。
独自ドメインを設定した場合も、同じように追加してください。

---

## 5. 農薬登録方法

```
ログイン
 └─ 左メニュー「農薬登録」（スマホは上部の「農薬を登録」）
     ├ 品名              … 必須。例：ダコニール1000
     ├ 成分／濃度        … 例：TPN（ジクロフルアニド）40%
     ├ 保管場所          … 例：第1倉庫 B-2棚
     ├ 保管容器          … 例：1L ポリ容器
     ├ 入荷年月日        … 必須。既定は今日
     ├ 枝番              … 自動採番（入力不要）
     ├ 有効期限          … 必須。入荷年月日以降
     └ 入荷重量          … 必須。この値が現在在庫量の初期値
          ↓ 「登録する」
   ロットIDが自動採番され「ロットID「20261129-003」で登録しました」と表示
          ↓
   農薬一覧に「未使用」で追加される
```

**ロットIDの規則**: `YYYYMMDD-001`（入荷年月日＋3桁の枝番）。
枝番は**同じ入荷年月日の中**で 001 から連番です。同じ品名を同じ日に何度登録しても構いません。

```
2026-11-29 に3本入荷 → 20261129-001 / 20261129-002 / 20261129-003
2026-11-30 に入荷     → 20261130-001（001 に戻る）
```

枝番は同時に登録されても重複しないよう、DB 側でロックを取って採番しています。

---

## 6. 使用履歴登録方法

```
左メニュー「使用履歴入力」
 ├ ロットIDを選ぶ … 品名・現在重量・残日数が下に表示される
 ├ 使用年月日      … 既定は今日（未来日は不可）
 ├ 作業者          … 必須
 ├ 作業前重量      … 選んだロットの現在重量が自動で入る
 ├ 作業後重量      … 入力すると使用量が自動計算される
 ├ 確認者
 └ 備考            … 圃場・作物・希釈倍率など
      ↓ 「記録する」
 使用量 = 作業前 − 作業後 が保存され、
 そのロットの現在在庫量が「作業後重量」に更新される
```

**入力チェック**（DB 側で強制）

| 条件 | 動作 |
|---|---|
| 作業後重量 > 作業前重量 | 保存できない（エラー表示） |
| 作業後重量 > 現在重量 | 保存できない |
| 使用年月日が入荷年月日より前 | 保存できない |
| 使用年月日が未来 | 保存できない |

保存後の状態は自動で決まります。

| 条件 | 状態 |
|---|---|
| 使用履歴なし | 未使用 |
| 在庫 > 0 | 使用中 |
| 在庫 = 0 | 使用済 |
| 在庫 > 0 かつ期限超過 | 期限切れ |
| 手動で「廃棄にする」 | 廃棄 |

---

## 7. CSV 出力方法

```
左メニュー「CSV出力」
 ├ 「農薬マスター」の「CSVを保存」 … 全ロット（14列）
 └ 「使用履歴」の「CSVを保存」     … 全履歴（11列）
      ↓
 ブラウザのダウンロードに pesticide_master_YYYYMMDD.csv が保存される
```

- 文字コードは **UTF-8（BOM付き）** なので、Excel でダブルクリックしても文字化けしません
- カンマ・改行・引用符を含む値は自動で `"..."` に囲まれます
- 列: 農薬マスター = ロットID／品名／成分／濃度／保管場所／保管容器／入荷年月日／枝番／有効期限／入荷重量／現在重量／状態／残日数／登録日時／更新日時

---

## 8. バックアップ方法

3 つの層で考えます。

### 8-1. CSV（日常・帳簿用）

「CSV出力」から 2 種類を保存するだけです。Excel で開いて保存・印刷できます。
毎月など決まったタイミングで保存し、共有フォルダに置く運用を推奨します。

### 8-2. データベース全体（復元可能なバックアップ）

Supabase → **Database** → **Backups** で日次バックアップの状況を確認できます（有料プラン）。
無料プランでは `pg_dump` を手元で実行します。

```bash
# Supabase → Project Settings → Database → Connection string (URI) をコピー
pg_dump "postgresql://postgres:<パスワード>@db.<ref>.supabase.co:5432/postgres" \
  --no-owner --no-privileges -f backup_20261129.sql
```

復元するときは、空のプロジェクトに対して:

```bash
psql "postgresql://postgres:<パスワード>@db.<ref>.supabase.co:5432/postgres" -f backup_20261129.sql
```

> `pg_dump` / `psql` は PostgreSQL のクライアントツールです。
> 入っていない場合は <https://www.postgresql.org/download/> からインストールしてください。

### 8-3. 変更履歴（監査）

`pesticide_audit_log` テーブルに、登録・更新・削除の前後の値が自動で残ります。
「いつ誰が在庫を書き換えたか」を追跡できるため、農薬取締法の帳簿保存の考え方に沿った確認ができます。

```sql
-- 直近の変更を確認する
select changed_at, table_name, action, record_id, after_data->>'lot_id' as lot
from pesticide_audit_log
order by id desc
limit 50;
```

---

## 9. トラブルシューティング

### 「接続設定が必要です」と出る
`js/config.js` の `SUPABASE_URL` / `SUPABASE_ANON_KEY` が初期値（`YOUR-PROJECT-REF`）のままです。実際の値に書き換えてください。

### 画面が真っ白になる
- `file://` で開いていませんか。`python3 -m http.server` などの簡易サーバー経由で開いてください
- ブラウザの開発者ツール（F12）→ Console に赤いエラーが出ていないか確認
- `js/config.js` に余計な引用符や改行が入っていないか確認

### ログインできない
- Supabase → **Authentication** → **Users** にユーザーが存在するか
- **Auto Confirm User** をオンにせずに作成した場合、メール確認が済むまでログインできません
- パスワードを忘れた場合は Users の該当ユーザー → **Reset password**、または削除して作り直す

### 「relation "v_inventory" does not exist」と出る
`sql/database_schema.sql` が実行されていません。SQL Editor で実行してください。
実行済みなのに出る場合は、Supabase → **Project Settings** → **API** → **Reload schema cache** を押します。

### 「new row violates row-level security policy」と出る
ログインしていない、または RLS のポリシーが未作成です。`database_schema.sql` の
Row Level Security の章を再実行してください。

### 在庫が更新されない
- 使用履歴の保存後に一覧を再読み込みしてください
- `pesticide_usage` のトリガー `trg_usage_recalc` が存在するか確認:

```sql
select tgname from pg_trigger where tgrelid = 'public.pesticide_usage'::regclass;
```

### 期限の色がおかしい／日付が1日ずれる
DB は UTC で動くため、日付判定は `public.today_jst()`（Asia/Tokyo）を使っています。
スキーマを古い版で実行した場合は、`database_schema.sql` を再実行してください。

### 使用日を「今日」にしたら「未来の日付」と怒られる
上記と同じ理由です。`today_jst()` が入った版のスキーマを適用してください。

### CSV が文字化けする
本アプリは UTF-8（BOM付き）で出力します。Excel で開いて文字化けする場合は、
Excel の「データ」→「テキストファイル」から UTF-8 を指定して読み込んでください。

### Vercel で 404 になる
- リポジトリ直下に `index.html` があるか（サブフォルダに入れていないか）
- Vercel の **Root Directory** が空欄になっているか
- `vercel.json` の `cleanUrls` により拡張子なしの URL になります。`/index.html` でも開けます

---

## 付録 A. テーブル定義（要約）

完全版は [`sql/database_schema.sql`](sql/database_schema.sql) を参照してください。

**pesticide_master**

| 列 | 型 | 説明 |
|---|---|---|
| id | uuid PK | |
| product_name | text | 品名 |
| ingredient | text | 成分／濃度 |
| storage_location | text | 保管場所 |
| container_type | text | 保管容器 |
| arrival_date | date | 入荷年月日 |
| arrival_seq | int | 枝番（自動） |
| lot_id | text UNIQUE | ロットID（自動） |
| expiry_date | date | 有効期限 |
| initial_weight | numeric(12,3) | 入荷重量 |
| current_weight | numeric(12,3) | 現在重量（自動） |
| status | enum | 未使用／使用中／使用済／期限切れ／廃棄 |
| created_at / updated_at | timestamptz | 自動 |
| created_by / updated_by | uuid | 実行者（自動） |

**pesticide_usage**

| 列 | 型 | 説明 |
|---|---|---|
| id | uuid PK | |
| pesticide_id | uuid FK | 農薬マスター |
| usage_date | date | 使用年月日 |
| worker | text | 作業者 |
| checker | text | 確認者 |
| weight_before | numeric(12,3) | 作業前重量 |
| weight_after | numeric(12,3) | 作業後重量 |
| used_weight | numeric(12,3) 生成列 | 使用量（自動・改ざん不可） |
| remarks | text | 備考 |
| created_at | timestamptz | 自動 |
| created_by | uuid | 実行者（自動） |

## 付録 B. セキュリティの考え方

- 認証は Supabase Auth（メール／パスワード）。セッションはブラウザに保存され、自動更新されます
- すべてのテーブルで Row Level Security を有効化。**ログイン済みユーザーのみ**読み書きできます
- 未ログイン（anon）はテーブル権限自体を剥奪しています
- 監査ログは書き込みポリシーを作らず、トリガー（SECURITY DEFINER）だけが記録します
- 採番・計算・状態判定は DB 側にあるため、画面を改造してもデータの整合性は崩れません
- `service_role` キーはフロントエンドに置かないでください

---

## 付録 C. バージョン

v1.0.0（初版）。変更履歴は [`CHANGELOG.md`](CHANGELOG.md) を参照してください。


---

## Excel一括取込（v1.1 で追加）

既存の農薬台帳（Excel）をまとめて登録できます。画面右上の **「Excel取込」**（農薬登録ボタンの左隣）から実行します。

| 項目 | 内容 |
| --- | --- |
| 対応形式 | `.xlsx` / `.xls` |
| 対象シート | `農薬リスト`（この名前のシートだけを読みます） |
| 見出し行 | 4行目（1〜3行目はタイトル・説明で自由） |
| 読込開始行 | 5行目 |
| プレビュー | 取込前に全行を一覧表示（エラー行は赤・理由つき） |
| エラー行 | スキップして残りを登録。結果画面に理由を表示 |

### 列の対応

| Excel の見出し | 登録先 | 必須 |
| --- | --- | --- |
| 農薬名 | product_name | ○ |
| 有効成分 | ingredient | |
| 所在① ＋ 所在② ＋ 所在③ | storage_location（半角スペースで連結） | |
| 単位 | container_type | |
| 購入年月日 | arrival_date | ○ |
| 有効期限 | expiry_date | ○ |
| 購入時重量 | initial_weight | ○ |
| 棚卸時重量 | current_weight | 空欄なら購入時重量 |

見出しは `品名` `入荷年月日` `購入時重量` などの表記揺れも自動で認識します（NFKC 正規化・空白除去）。日付は `2026/4/1`・`2026-04-01`・Excel の日付セル・シリアル値に対応しています。

### 自動生成

- **lot_id** … `LOT-YYYYMMDD-0001`（入荷日ごとの連番。既存取込分があれば続きの番号）
- **arrival_seq** … 上記の連番と同じ値
- **status** … 棚卸時重量 > 0 → `未使用` ／ = 0 → `使用済`

### 既存 DB を使っている場合

取込はロットIDの形式が増えるため、**先に `sql/migration_v1.1.sql` を実行**してください（未実行だと「データベースの更新が必要です」と表示されます）。新規構築の場合は `database_schema.sql` だけで足り、マイグレーションは不要です。

### テンプレート

取込画面の **「テンプレートを保存」** から `農薬取込テンプレート.xlsx` をダウンロードできます（`農薬リスト` ＋ `記入例` の2シート）。
