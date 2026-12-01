# バックアップ・復旧の運用メモ（管理者向け）

## 保存先

| 順 | 保存先 | 内容 |
| --- | --- | --- |
| 1 | Supabase `backup_history` | 全テーブルの JSON。復元の正本 |
| 2 | ブラウザのローカルストレージ | 直近5世代の控え（容量超過時は自動で縮退） |
| 3 | ダウンロード | `backup_YYYYMMDD_HHMMSS.json` / `backup_YYYYMMDD.xlsx` |

## 世代管理

- `kind <> 'monthly'` は最新100世代。101件目で最古を削除
- 削除時は `backup_audit_log` に `action='DELETE'` と **削除日時** を記録
- `monthly` は無期限（`monthly_backup_YYYYMM.json`）

## 管理者の指定

```sql
-- 管理者にする（メールアドレスを合わせる）
insert into public.app_users (auth_id, email, display_name, role)
select id, email, '', 'admin' from auth.users where email = 'admin@example.com'
on conflict (auth_id) do update set role = 'admin';

-- 一般利用者
insert into public.app_users (auth_id, email, display_name, role)
select id, email, '', 'staff' from auth.users where email = 'staff@example.com'
on conflict (auth_id) do update set role = 'staff';
```

`app_users` が1件も無い間は、全員を管理者として扱います（初期導入時の救済措置）。
管理者を1人登録した時点で、`role='admin'` 以外は復元できなくなります。

## 定期実行（pg_cron）

`database_schema.sql` 実行時に、`pg_cron` が使えれば次のジョブが登録されます。

| ジョブ | cron（UTC） | JST |
| --- | --- | --- |
| `pesticide-daily-backup` | `0 18 * * *` | 毎日 3:00 |
| `pesticide-monthly-backup` | `0 18 1 * *` | 毎月1日 3:00 |

`pg_cron` が無効な環境でも、その日の最初のアクセス時に `ensure_periodic_backup()` が日次・月次を補完します。

## 復元の動き

1. 管理者チェック（`is_admin()`）
2. 復元中は監査トリガー・在庫再計算トリガーを停止（`app.restoring`）
3. 使用履歴 → 明細 → 防除記録 → 農薬マスター → 希釈倍率 の順に削除し、JSONから再投入
4. 設定は完全復元、**利用者は追加のみ**（現在の管理者を消さないため）
5. `recalculate_all()` で在庫・使用量・防除記録の集計を再計算
6. 復元件数を `backup_audit_log` に記録

## 復旧時間の目安

データ量が数千件規模であれば、復元は数秒〜数十秒で完了します（目標 5分以内）。

## 障害時の手順

1. 左メニュー **バックアップ** を開く
2. 「前日のバックアップへ復元」を押す
3. 件数比較を確認して実行
4. ダッシュボードで農薬数・在庫を確認
