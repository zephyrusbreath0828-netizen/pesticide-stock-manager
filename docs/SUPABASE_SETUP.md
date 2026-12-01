# Supabase 設定手順書（v1.1.0）

## 1. プロジェクト作成

1. https://supabase.com にログインし **New project**。
2. Name：`pesticide-stock`、Region：`Northeast Asia (Tokyo)`、パスワードを控えて作成。
3. 作成完了まで数分待ちます。

## 2. テーブル作成

1. 左メニュー **SQL Editor** → **New query**。
2. `sql/database_schema.sql` の全文を貼り付けて **Run**。
3. 続けて `sql/sample_data.sql` を貼り付けて **Run**（任意。動作確認用のサンプル）。

実行後、**Table Editor** に次のテーブルができていることを確認してください。

- `pesticide_master`（農薬マスター）
- `pesticide_usage`（使用履歴）
- `spray_record` / `spray_record_details`（防除記録と明細）
- `dilution_master`（希釈倍率マスター）
- `pesticide_audit_log`（監査ログ）

Views に `v_inventory` / `v_usage` / `v_dashboard` / `v_alerts` / `v_spray_record` / `v_spray_detail` / `v_ledger` ができていれば成功です。

## 3. 認証ユーザーの作成

1. **Authentication → Users → Add user → Create new user**。
2. メールアドレスとパスワードを入力（`Auto Confirm User` をオンにすると確認メールなしでログインできます）。
3. アプリのログイン画面で同じ情報を入力します。

> アプリからの「新規登録」は、Supabase の **Authentication → Providers → Email** で
> `Allow new users to sign up` をオフにすると無効化できます（管理者発行のみ運用）。

## 4. 接続情報の設定

**Project Settings → API** の値を `js/config.js` に貼ります。

```js
export const SUPABASE_URL = 'https://xxxxxxxx.supabase.co';
export const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6...';
```

- `anon public` キーはブラウザ配布前提の公開キーです。データ保護は RLS が行います。
- `service_role` キーは絶対にフロントエンドへ置かないでください。

## 5. RLS（行レベルセキュリティ）の確認

`database_schema.sql` 実行時に以下が設定されます。

| テーブル | ポリシー |
| --- | --- |
| pesticide_master / pesticide_usage / spray_record / spray_record_details / dilution_master | `authenticated` のみ全操作可、`anon` は全拒否 |
| pesticide_audit_log | `authenticated` は参照のみ（INSERT/UPDATE/DELETE 権限なし） |

確認方法：**Authentication → Policies** でポリシーが並んでいること、`anon` ロールに権限がないことを確認します。

## 6. 既存データベース（v1.0 系）からの更新

すでに v1.0 のテーブルがある場合は、`sql/migration_v1.1.sql` を実行すると差分（防除記録テーブル・列追加・ロットID書式）が適用されます。新規構築なら不要です。

## 7. 動作確認

1. アプリを開き、ログイン。
2. ダッシュボードにサンプルの指標（登録農薬数 7 など）が出ることを確認。
3. **防除記録 → 防除記録を作成** で1件保存し、使用履歴と在庫が変わることを確認。

## 8. よくあるエラー

| エラー | 原因と対処 |
| --- | --- |
| `relation "v_dashboard" does not exist` | `database_schema.sql` が途中で失敗しています。エラー行を確認して再実行してください。 |
| `permission denied for table ...` | RLS ポリシー未作成、または `anon` でアクセスしています。ログイン状態を確認してください。 |
| `column ... does not exist` | v1.0 のスキーマのままです。`pesticide_audit_log` などに `table_name` 列が必要です。`migration_v1.1.sql` を実行してください。 |
| 保存時に `在庫量が不足しています` | 投入薬量が在庫を超えています。実使用倍率を確認するか、棚卸で在庫を補正してください。 |
