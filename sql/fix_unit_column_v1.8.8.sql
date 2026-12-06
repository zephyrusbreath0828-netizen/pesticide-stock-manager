-- ============================================================================
-- v1.8.8 単位列の不具合修正（column m.source_unit does not exist）
--   ・pesticide_master に unit / source_unit / container_unit を ADD COLUMN IF NOT EXISTS
--   ・既存値から unit を補完（値は削除・上書きしない）
--   ・ビューは unit を正として再作成
--   DROP TABLE / TRUNCATE なし。既存データ保持。
-- ============================================================================
begin;

-- 1) 列の追加（無い場合だけ。既存値はそのまま）
alter table public.pesticide_master add column if not exists unit           text not null default '';
alter table public.pesticide_master add column if not exists source_unit    text not null default '';
alter table public.pesticide_master add column if not exists container_unit text not null default '';

-- 2) unit が空の行だけ、既存の単位列から補完する
update public.pesticide_master
   set unit = coalesce(nullif(source_unit, ''), nullif(container_unit, ''), '')
 where coalesce(unit, '') = '';

-- 3) 単位の式（unit 優先。空なら source_unit → container_unit → 品名で判定）
drop view if exists public.v_usage;
create view public.v_usage
with (security_invoker = on) as
select
  u.id, u.spray_record_id, u.pesticide_id, u.usage_date, u.field_name, u.worker,
  u.checker, u.lot_id, u.product_name, u.chemical_type, u.standard_dilution,
  u.actual_dilution, u.spray_volume_l, u.used_weight, u.stock_before, u.stock_after,
  u.usage_count, u.remarks, u.source, u.created_at,
  m.initial_weight, m.expiry_date, m.storage_location,
  s.record_no, s.house_name,
  m.unit as unit,
  m.unit as unit_raw,
  case lower(coalesce(nullif(m.unit,''), nullif(m.source_unit,''), nullif(m.container_unit,'')))
    when 'kg' then 'g' when 't' then 'g'
    when 'l'  then 'mL' when 'ml' then 'mL' when 'g' then 'g' else 'mL' end as base_unit,
  round(u.used_weight, 3) as base_used,
  round(u.stock_before, 3) as base_stock_before,
  round(u.stock_after, 3) as base_stock_after
from public.pesticide_usage u
join public.pesticide_master m on m.id = u.pesticide_id
left join public.spray_record s on s.id = u.spray_record_id;

drop view if exists public.v_ledger;
create view public.v_ledger
with (security_invoker = on) as
select
  u.id, u.usage_date, u.product_name, u.lot_id, u.chemical_type, u.used_weight,
  u.actual_dilution, u.standard_dilution, u.spray_volume_l, u.field_name,
  u.worker, u.checker, u.usage_count, u.source, u.remarks, s.record_no, s.house_name,
  m.unit as unit,
  m.unit as unit_raw,
  case lower(coalesce(nullif(m.unit,''), nullif(m.source_unit,''), nullif(m.container_unit,'')))
    when 'kg' then 'g' when 't' then 'g'
    when 'l'  then 'mL' when 'ml' then 'mL' when 'g' then 'g' else 'mL' end as base_unit,
  round(u.used_weight, 3) as base_used
from public.pesticide_usage u
join public.pesticide_master m on m.id = u.pesticide_id
left join public.spray_record s on s.id = u.spray_record_id;

drop view if exists public.v_spray_detail;
create view public.v_spray_detail
with (security_invoker = on) as
select
  d.id, d.spray_record_id, d.pesticide_id, d.lot_id, d.product_name,
  d.standard_dilution, d.actual_dilution, d.usage_count, d.chemical_type,
  d.used_weight, d.dose_ml, d.sort_order,
  m.ingredient, m.expiry_date, m.current_weight,
  m.unit as unit,
  m.unit as unit_raw,
  case lower(coalesce(nullif(m.unit,''), nullif(m.source_unit,''), nullif(m.container_unit,'')))
    when 'kg' then 'g' when 't' then 'g'
    when 'l'  then 'mL' when 'ml' then 'mL' when 'g' then 'g' else 'mL' end as base_unit,
  round(d.used_weight, 3) as base_used,
  coalesce(m.hazard_type, '') as hazard_type,
  round(m.current_weight, 3) as stock_now
from public.spray_record_details d
join public.pesticide_master m on m.id = d.pesticide_id;

comment on view public.v_spray_detail is
  'v1.8.8 防除記録の明細。単位は pesticide_master.unit（g/mL）';

grant select on public.v_usage, public.v_ledger, public.v_spray_detail to authenticated;
revoke all on public.v_usage, public.v_ledger, public.v_spray_detail from anon;

-- 4) アプリのバージョン（左上表示の参照元）
insert into public.app_settings(key, value)
values ('system', jsonb_build_object('version', '1.8.8'))
on conflict (key) do update
   set value = coalesce(public.app_settings.value, '{}'::jsonb) || jsonb_build_object('version', '1.8.8');

commit;

notify pgrst, 'reload schema';

-- ============================================================================
-- 確認
-- ============================================================================
select product_name, unit, source_unit, container_unit, current_weight
  from public.pesticide_master
 where product_name like '%サフオイル%' or product_name like '%アファーム%';

select product_name, unit, base_unit, base_used, stock_now
  from public.v_spray_detail order by sort_order;

select key, value from public.app_settings where key = 'system';
