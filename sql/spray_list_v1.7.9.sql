-- ============================================================================
-- v1.7.9 防除記録一覧（0件表示）の修正 — DB側
--   ・一覧ビュー v_spray_record を再作成（列構成は現行のまま）
--   ・一覧に必要な権限を付与（権限不足で0件になるのを防ぐ）
--   ・状態別件数・一覧・不整合の確認SQLを出力
-- DROP TABLE / TRUNCATE / 全件DELETE なし（既存データ保持）
-- ============================================================================
begin;

-- 1) 状態列（未適用環境向け。既にあれば何もしない）
alter table public.spray_record add column if not exists status text;
alter table public.spray_record add column if not exists status_updated_at timestamptz;
alter table public.spray_record add column if not exists completed_at timestamptz;

update public.spray_record
   set status = '下書き'
 where status is null or btrim(status) = '';

-- 2) 一覧ビュー（アプリが読む列をすべて含める）
create or replace view public.v_spray_record
with (security_invoker = on) as
select
  s.id, s.record_no, s.spray_date, s.field_name, s.house_name,
  s.worker, s.checker, s.total_spray_volume_l, s.remarks, s.created_at,
  (select count(*) from public.spray_record_details d where d.spray_record_id = s.id) as detail_count,
  (select coalesce(sum(d.used_weight), 0) from public.spray_record_details d
    where d.spray_record_id = s.id) as total_used_weight,
  (select string_agg(d.product_name, ' / ' order by d.sort_order)
     from public.spray_record_details d where d.spray_record_id = s.id) as product_names,
  s.status,
  s.status_updated_at,
  s.completed_at,
  (select count(*) from public.pesticide_usage u where u.spray_record_id = s.id) as usage_rows
from public.spray_record s;

-- 3) 権限（不足していると一覧が「0件」または権限エラーになる）
grant usage on schema public to authenticated;
grant select on public.spray_record, public.spray_record_details, public.pesticide_usage to authenticated;
grant select on public.v_spray_record, public.v_spray_detail to authenticated;

commit;

-- ============================================================================
-- 4) 確認（このまま実行して結果を見る）
-- ============================================================================
-- 4-1) 3テーブルの件数
select 'spray_record' as table_name, count(*) as rows from public.spray_record
union all select 'spray_record_details', count(*) from public.spray_record_details
union all select 'pesticide_usage', count(*) from public.pesticide_usage;

-- 4-2) 状態別の件数（画面のカードと同じ数え方）
select coalesce(status, '未設定') as status, count(*) as rows
  from public.spray_record
 group by 1
 order by 1;

-- 4-3) ビュー経由で読めるか（一覧が使う経路）
select count(*) as view_rows from public.v_spray_record;

-- 4-4) 一覧の中身（先頭20件）
select record_no, spray_date, status, field_name, worker,
       (select count(*) from public.spray_record_details d where d.spray_record_id = s.id) as details,
       (select count(*) from public.pesticide_usage u where u.spray_record_id = s.id) as usage
  from public.v_spray_record s
 order by spray_date desc, record_no desc
 limit 20;

-- 4-5) ビューの select 権限（空なら権限不足）
select grantee, privilege_type
  from information_schema.role_table_grants
 where table_name in ('v_spray_record', 'spray_record')
   and grantee = 'authenticated'
 order by table_name, privilege_type;
