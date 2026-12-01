# システム導入メモ（管理者向け）

利用者向けの操作手順は `README.md` を参照してください。
本文書は、システムを新規に構築・移設する場合の管理者向けメモです。

## 構成

- フロントエンド：静的ファイル（Vercel などで配信）
- バックエンド：Supabase（PostgreSQL ＋ メール／パスワード認証）
- 接続情報：`js/env.js` に同梱（利用者による入力・編集は行いません）

## データベースの初期化

1. Supabase でプロジェクトを作成（Tokyo リージョン推奨）。
2. SQL Editor で `sql/database_schema.sql` を実行。
3. 必要に応じて `sql/sample_data.sql` を実行（動作確認用：農薬7件・防除記録3件・使用履歴11件）。

作成されるテーブル：

- `pesticide_master`（農薬マスター）
- `pesticide_usage`（使用履歴）
- `spray_record` / `spray_record_details`（防除記録と明細）
- `dilution_master`（希釈倍率マスター）
- `pesticide_audit_log`（監査ログ）

ビュー：`v_inventory` / `v_usage` / `v_dashboard` / `v_alerts` / `v_spray_record` / `v_spray_detail` / `v_ledger`

## ユーザーの発行

**Authentication → Users → Add user** でメールアドレスとパスワードを発行し、利用者へ配布します。
アプリからの自己登録を禁止する場合は **Authentication → Providers → Email** の
`Allow new users to sign up` をオフにしてください。

## RLS（行レベルセキュリティ）

`database_schema.sql` 実行時に以下が設定されます。

| テーブル | ポリシー |
| --- | --- |
| pesticide_master / pesticide_usage / spray_record / spray_record_details / dilution_master | `authenticated` のみ全操作可、`anon` は全拒否 |
| pesticide_audit_log | `authenticated` は参照のみ（INSERT/UPDATE/DELETE 権限なし） |

## 配布パッケージの作り方（接続情報の同梱）

配布用の ZIP を作る際は、`js/env.js` の2つの値を対象プロジェクトのものに差し替えてから固めます。
この作業はシステム側で行うものであり、利用者が触ることはありません。

```js
export const SUPABASE_URL = 'https://<project-ref>.supabase.co';
export const SUPABASE_ANON_KEY = '<anon public key>';
```

- `anon public` キーはブラウザ配布前提の公開キーです。データ保護は RLS が行います。
- `service_role` キーは絶対に同梱しないでください。

## 動作確認

1. 配信 URL を開く → ログイン画面が直接表示される（設定画面は出ない）。
2. ログイン → ダッシュボードが表示される。
3. 防除記録を1件保存 → 使用履歴が増え、在庫が減る。

## 障害時の表示

Supabase に到達できない場合のみ「データベースへ接続できません」を表示します（再試行ボタンあり）。
ダッシュボード等で通信が切れた場合も、同じメッセージをエラー欄に表示します。
