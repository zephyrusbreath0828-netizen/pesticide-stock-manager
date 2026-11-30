# Supabase 設定手順

このアプリは Supabase を「認証 + PostgreSQL + API」として使います。
所要時間は約 10 分です。すべてブラウザの管理画面で完結します。

---

## 0. 前提

- Supabase アカウント（無料プランで可）: <https://supabase.com/>
- このフォルダ一式（`sql/` に 2 つの SQL ファイル）

---

## 1. プロジェクトを作成する

1. <https://supabase.com/dashboard> にログイン
2. **New project** を押す
3. 次のように入力する

| 項目 | 値 |
|---|---|
| Organization | 既定のままで可 |
| Name | `pesticide-stock` |
| Database Password | 任意の強いパスワード（**必ず控える**） |
| Region | `Northeast Asia (Tokyo)` |
| Pricing Plan | Free |

4. **Create new project** → 1〜2 分待つ

> Database Password は `pg_dump` によるバックアップで使います。
> パスワードマネージャーなどに保存してください。

---

## 2. スキーマを作成する（1回目）

1. 左メニューの **SQL Editor** を開く
2. **New query** を押す
3. このフォルダの `sql/database_schema.sql` をテキストエディタで開き、**全文をコピー**して貼り付ける
4. 右下の **Run**（または `Ctrl + Enter`）

成功すると次のように表示されます。

```
Success. No rows returned
NOTICE: スキーマを作成しました。続けて seed_data.sql を実行してください。
```

### 何が作られるか

| 種類 | 名前 | 用途 |
|---|---|---|
| 型 | `pesticide_status` | 未使用／使用中／使用済／期限切れ／廃棄 |
| テーブル | `pesticide_master` | 農薬在庫マスター（容器単位） |
| テーブル | `pesticide_usage` | 使用履歴 |
| テーブル | `pesticide_audit_log` | 監査ログ（トリガー専用） |
| 関数 | `assign_lot_id()` | ロットIDの自動採番 |
| 関数 | `recalc_pesticide_state()` | 現在重量・状態の再計算 |
| 関数 | `today_jst()` | 日本時間での「今日」 |
| ビュー | `v_inventory` / `v_usage` / `v_dashboard` / `v_alerts` | 画面用 |
| ポリシー | 各テーブルの RLS | ログイン済みのみ読み書き |

### 失敗したとき

| メッセージ | 対処 |
|---|---|
| `type "pesticide_status" already exists` | 既に作成済みです。このまま次へ進んで構いません |
| `permission denied for schema public` | プロジェクト作成直後の可能性があります。1分待って再実行 |
| `syntax error at or near ...` | コピーが途中で切れています。全文を貼り直してください |

> **再実行は安全です。** テーブルは `create table if not exists`、関数は `create or replace`、
> ビューも `create or replace`、ポリシーは `drop policy if exists` してから作り直すため、
> 何度実行してもデータは消えません（既存データは保持されます）。

---

## 3. 初期データを投入する（任意）

動作確認用のサンプル（農薬5件・使用履歴10件）を入れます。
**実際のデータで使い始める場合は、この手順を飛ばしてください。**

1. **New query** → `sql/seed_data.sql` を全文貼り付けて **Run**
2. 結果に次のような表が出れば成功です

| master_rows | usage_rows | audit_rows |
|---|---|---|
| 5 | 10 | 25〜 |

続けてロット一覧が表示され、`lot_id` が `YYYYMMDD-001` 形式になっていることを確認できます。

> この SQL は**既存データを削除してから**投入します。
> 本番データが入っているプロジェクトでは実行しないでください。

---

## 4. ログインユーザーを作成する

1. 左メニュー **Authentication** → **Users**
2. **Add user** → **Create new user**
3. 入力する

| 項目 | 値 |
|---|---|
| Email | 例：`admin@example.com` |
| Password | 8文字以上 |
| Auto Confirm User | **オン**（オンにしないとメール確認待ちでログインできません） |

4. **Create user**

複数人で使う場合は、作業者・確認者ごとにユーザーを作ります（同じ手順）。

### 新規登録を禁止する（社内利用の場合）

1. **Authentication** → **Providers** → **Email**
2. **Allow new users to sign up** を**オフ**
3. **Save**

これで、管理画面で作ったユーザーだけがログインできます。
（オンのままにすると、URL を知っている人が自分で登録できてしまいます。）

---

## 5. 接続情報をアプリに設定する

1. 左メニュー最下部の **Project Settings**（歯車）→ **API**
2. 次の 2 つをコピーする

| 項目 | 場所 |
|---|---|
| Project URL | `https://xxxxxxxx.supabase.co` |
| anon public | `Project API keys` の `anon` `public` |

3. `js/config.js` を開いて書き換える

```js
export const SUPABASE_URL = 'https://xxxxxxxx.supabase.co';
export const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9....';
```

4. ブラウザで `index.html` を再読み込み（簡易サーバー経由）

ログイン画面が表示され、作成したユーザーでログインできれば設定完了です。

> **anon キーについて**
> anon キーはブラウザに配布される前提の公開キーです。これだけでデータを守るのではなく、
> RLS（Row Level Security）が実際の防御を担います。本アプリでは RLS を有効化し、
> 未ログインからのアクセスを全て拒否しています。
> `service_role` キーは**絶対に** `config.js` に書かないでください。

---

## 6. 認証の URL を設定する（デプロイ後）

Vercel に公開したら、その URL を Supabase に登録します。

1. **Authentication** → **URL Configuration**
2. **Site URL**: `https://<プロジェクト名>.vercel.app`
3. **Redirect URLs**: `https://<プロジェクト名>.vercel.app/**` を追加
4. **Save**

ローカル開発も併用する場合は `http://localhost:5500/**` も追加しておくと便利です。

---

## 7. 動作確認（SQL で確認する）

**SQL Editor** で以下を実行すると、画面に出るはずの数値が確認できます。

```sql
-- ダッシュボードの6指標
select * from v_dashboard;

-- 一覧（残日数と色区分つき）
select lot_id, product_name, current_weight, status, days_left, alert_level
from v_inventory order by expiry_date;

-- 使用履歴
select usage_date, lot_id, product_name, worker, used_weight, stock_weight
from v_usage order by usage_date desc limit 10;
```

### 自動計算のテスト（任意）

```sql
-- 1) 適当なロットのIDを控える
select id, lot_id, current_weight from pesticide_master limit 1;

-- 2) 使用履歴を1件入れる（<ID> と <現在重量> を置き換える）
insert into pesticide_usage (pesticide_id, usage_date, worker, checker, weight_before, weight_after, remarks)
values ('<ID>', current_date, 'テスト太郎', 'テスト花子', 1.000, 0.400, '動作確認');

-- 3) 在庫が 0.400 になり、状態が「使用中」になっていれば正常
select lot_id, current_weight, status from pesticide_master where id = '<ID>';

-- 4) 後片付け
delete from pesticide_usage where pesticide_id = '<ID>' and remarks = '動作確認';
```

削除すると在庫は削除前の状態に自動で戻ります（直前の履歴から再計算）。

---

## 8. よくある設定ミス

| 症状 | 原因 | 対処 |
|---|---|---|
| ログイン画面は出るがログインできない | メール未確認 | Users で該当ユーザーを削除し、Auto Confirm をオンにして作り直す |
| ログインできるが一覧が空 | サンプル未投入 / RLS 未設定 | `seed_data.sql` を実行、スキーマを再実行 |
| 「relation does not exist」 | スキーマ未実行 | `database_schema.sql` を実行 |
| 403 / permission denied | anon キーの取り違え | Project Settings → API の anon キーを再確認 |
| CSV が空 | データが0件 | 農薬登録から1件登録して再実行 |
| 日付が1日ずれる | 古いスキーマ | `database_schema.sql` を再実行（`today_jst()` が入ります） |

---

## 9. テーブルを直接確認・修正する場合

**Table Editor** で `pesticide_master` / `pesticide_usage` を開いて確認できます。
セルを直接編集しても、トリガーが在庫と状態を再計算するため整合性は保たれます。
（`used_weight` は生成列のため編集できません。）

監査ログ `pesticide_audit_log` は読み取り専用です（アプリからも編集できません）。
