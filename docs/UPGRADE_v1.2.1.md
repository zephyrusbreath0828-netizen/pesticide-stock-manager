# v1.2.0 → v1.2.1 アップデート手順（既存データを保持したまま）

## 1. 何が起きていたか（原因）

v1.2.0 の画面は使用履歴を `v_usage` ビューから読むとき、次の列を要求します。

```
js/db.js  fetchUsage()   → v_usage の field_name / house_name / checker / spray_record_id /
                            usage_count / stock_before / stock_after を利用
js/db.js  fetchDashboard() → v_usage の field_name を利用
```

しかし、実際に Supabase 上にあったのは **v1.0 のスキーマ**でした。v1.0 の `pesticide_usage` は
「計量方式（weight_before / weight_after）」で作られており、`field_name` などの列を持ちません。
v1.0 の `v_usage` も 15 列だけで、`field_name` / `house_name` / `spray_record_id` /
`usage_count` / `stock_before` / `stock_after` は含まれていません。

そのため PostgREST が `42703 column v_usage.field_name does not exist` を返していました。
**画面（v1.2）とデータベース（v1.0）のバージョン不一致**が原因で、データ破損ではありません。

## 2. 実測した差分（2026-12-01 時点の本番 Supabase）

PostgREST に列を1つずつ問い合わせて確認した結果です（`42703` = 列が無い / `42501` = 列はあるが権限なし）。

| 列 | `pesticide_usage`（実DB） | `v_usage`（実DB） | v1.2.1 で必要 |
| --- | --- | --- | --- |
| `field_name` | 無し | 無し | 必要 |
| `house_name` | 無し（`spray_record` 側の列） | 無し | 必要（ビューで結合） |
| `checker` | あり | あり | 必要 |
| `spray_record_id` | 無し | 無し | 必要 |
| `usage_count` | 無し | 無し | 必要 |
| `stock_before` | 無し | 無し | 必要 |
| `stock_after` | 無し | 無し | 必要 |

さらに、次のオブジェクトが本番DBに存在していませんでした。

| 種別 | 名前 | 状態 |
| --- | --- | --- |
| テーブル | `spray_record` / `spray_record_details` / `dilution_master` | 未作成 |
| テーブル | `app_users` / `app_settings` / `backup_history` / `backup_audit_log` | 未作成 |
| ビュー | `v_spray_record` / `v_spray_detail` / `v_ledger` / `v_backup_status` | 未作成 |
| ビュー | `v_usage` | 存在するが v1.0 の 15 列のみ |
| ビュー | `v_inventory` / `v_dashboard` / `v_alerts` | 存在（RLS により anon は拒否＝正常） |

## 3. アップデート手順（5分）

1. **バックアップ（必須）**：画面右上の「バックアップ作成」を押し、JSON をダウンロードしておく。
   v1.0 のままだとバックアップ機能自体が無いため、その場合は Supabase の
   Database → Backups（日次バックアップ）か、SQL Editor で次を実行して手元に保存してください。

   ```sql
   select jsonb_pretty(jsonb_agg(to_jsonb(m))) from public.pesticide_master m;
   select jsonb_pretty(jsonb_agg(to_jsonb(u))) from public.pesticide_usage u;
   ```

2. Supabase ダッシュボード → **SQL Editor** → New query に
   `sql/upgrade_v1.2.1.sql` の全文を貼り付けて **Run**（1回だけ）。
   - 冒頭で全テーブルのスナップショットを `upgrade_snapshot_v121` に自動保存します。
   - Excel 取込ロット（`LOT-YYYYMMDD-0001`）は `excel_protect_v121` に退避されます。
   - `DROP TABLE` / `TRUNCATE` は一切実行しません。

3. 実行後に表示される **9-1〜9-5 の検証結果**を確認します。
   - 9-1：7列すべて `t`（`house_name` は `spray_record` 側の `t`）
   - 9-3：`before_update` と `after_update` が一致（`same = t`）
   - 9-3-b：`used_weight_before` と `used_weight_after` が同額

4. 画面を再読み込み（Ctrl+F5）し、使用履歴・防除記録・ダッシュボードを開く。

5. 誤りがあった場合の復旧：`upgrade_snapshot_v121` から元の行を取り戻せます（DROP TABLE は不要）。

   ```sql
   -- 例：農薬マスターをスナップショット時点の内容で洗い替え（TRUNCATE は使いません）
   delete from public.pesticide_master
    where id not in (select (e ->> 'id')::uuid
                       from public.upgrade_snapshot_v121 s, jsonb_array_elements(s.payload) e
                      where s.table_name = 'pesticide_master'
                        and s.id = (select min(id) from public.upgrade_snapshot_v121 where table_name = 'pesticide_master'));
   ```

## 4. Excel 取込データの保護について

- v1.1 以降の Excel 一括取込はロットIDが `LOT-YYYYMMDD-0001` 形式です。該当ロットは
  `excel_protect_v121` に `row_data`（元の行そのまま）として複写されます。
- アップデートは列の追加のみで、`pesticide_master` / `pesticide_usage` の既存行は削除・上書きしません。
- 取込済みの使用履歴は `used_weight` の値をそのまま保持します（生成列を式だけ外す方式のため再計算による丸め誤差が出ません）。
- 取込後に再取込したい場合は、同じロットIDが重複エラーになるため、先に該当ロットを「廃棄」にするか、
  ロットIDを変えて取込んでください（v1.1 と同じ挙動）。

## 5. 実行後の確認 SQL（任意）

```sql
-- 必須列が揃っているか
select column_name from information_schema.columns
 where table_schema='public' and table_name='v_usage'
   and column_name in ('field_name','house_name','checker','spray_record_id','usage_count','stock_before','stock_after');

-- 使用履歴が v1.2 の形で読めるか
select usage_date, field_name, house_name, checker, usage_count, stock_before, stock_after
  from public.v_usage order by usage_date desc limit 5;

-- Excel 取込ロットの退避件数
select count(*) from public.excel_protect_v121;
```
