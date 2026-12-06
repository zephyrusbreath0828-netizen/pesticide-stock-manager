-- ============================================================================
-- v1.8.4 単位の統一（g / mL）— ビューに単位と g/mL 換算値を追加
--   ・kg → g、L → mL（値は ×1000）に換算した base_unit / base_used を返す
--   ・既存データ（pesticide_master / pesticide_usage）は変更しない
--   ・DROP TABLE / TRUNCATE なし。ビュー再作成のみ（冪等）
-- ============================================================================
begin;

-- ---------------------------------------------------------------------------
-- 1) 使用履歴（unit / base_unit / base_used / base 在庫）
-- ---------------------------------------------------------------------------
-- 既存ビューは列構成が版によって異なるため、いったん削除して作り直す（テーブルは削除しない）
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
  -- 単位（g / mL に寄せる）
  coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), 'g') as unit_raw,
  case lower(coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, '')))
    when 'kg' then 'g' when 't' then 'g'
    when 'l'  then 'mL' when 'ml' then 'mL'
    when 'g'  then 'g' else 'mL' end as base_unit,
  -- g / mL に換算した使用量・在庫
  round(u.used_weight * case when lower(coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''))) in ('kg', 'l', 't') then 1000 else 1 end, 3) as base_used,
  round(u.stock_before * case when lower(coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''))) in ('kg', 'l', 't') then 1000 else 1 end, 3) as base_stock_before,
  round(u.stock_after  * case when lower(coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''))) in ('kg', 'l', 't') then 1000 else 1 end, 3) as base_stock_after
from public.pesticide_usage u
join public.pesticide_master m on m.id = u.pesticide_id
left join public.spray_record s on s.id = u.spray_record_id;

comment on view public.v_usage is '使用履歴一覧。単位は g / mL、base_used は換算済みの使用量';

-- ---------------------------------------------------------------------------
-- 2) 台帳（単位付き）
-- ---------------------------------------------------------------------------
drop view if exists public.v_ledger;
create view public.v_ledger
with (security_invoker = on) as
select
  u.id, u.usage_date, u.product_name, u.lot_id, u.chemical_type, u.used_weight,
  u.actual_dilution, u.standard_dilution, u.spray_volume_l, u.field_name,
  u.worker, u.checker, u.usage_count, u.source, u.remarks, s.record_no, s.house_name,
  coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), 'g') as unit_raw,
  case lower(coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, '')))
    when 'kg' then 'g' when 't' then 'g'
    when 'l'  then 'mL' when 'ml' then 'mL'
    when 'g'  then 'g' else 'mL' end as base_unit,
  round(u.used_weight * case when lower(coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''))) in ('kg', 'l', 't') then 1000 else 1 end, 3) as base_used
from public.pesticide_usage u
join public.pesticide_master m on m.id = u.pesticide_id
left join public.spray_record s on s.id = u.spray_record_id;

comment on view public.v_ledger is '農薬使用台帳。使用量は g / mL（base_used は換算済み）';

-- ---------------------------------------------------------------------------
-- 3) 防除記録の明細（単位付き）
-- ---------------------------------------------------------------------------
drop view if exists public.v_spray_detail;
create view public.v_spray_detail
with (security_invoker = on) as
select
  d.id, d.spray_record_id, d.pesticide_id, d.lot_id, d.product_name,
  d.standard_dilution, d.actual_dilution, d.usage_count, d.chemical_type,
  d.used_weight, d.dose_ml, d.sort_order,
  m.ingredient, m.expiry_date, m.current_weight,
  coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), 'g') as unit_raw,
  case lower(coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, '')))
    when 'kg' then 'g' when 't' then 'g'
    when 'l'  then 'mL' when 'ml' then 'mL'
    when 'g'  then 'g' else 'mL' end as base_unit,
  round(d.used_weight * case when lower(coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''))) in ('kg', 'l', 't') then 1000 else 1 end, 3) as base_used
from public.spray_record_details d
join public.pesticide_master m on m.id = d.pesticide_id;

comment on view public.v_spray_detail is '防除記録の明細。使用量は g / mL（base_used は換算済み）';

grant select on public.v_usage, public.v_ledger, public.v_spray_detail to authenticated;
revoke all on public.v_usage, public.v_ledger, public.v_spray_detail from anon;

commit;

notify pgrst, 'reload schema';

-- ============================================================================
-- 4) 確認（単位が g / mL になっているか）
-- ============================================================================
select product_name, base_unit, used_weight, base_used, record_no
  from public.v_ledger order by usage_date desc limit 10;

select base_unit, round(sum(base_used), 3) as total
  from public.v_ledger group by base_unit order by base_unit;
