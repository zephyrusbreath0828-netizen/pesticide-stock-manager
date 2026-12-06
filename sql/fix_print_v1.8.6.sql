-- ============================================================================
-- v1.8.6 帳票PDF用: 防除記録の明細ビューに 法規区分・現在在庫 を追加
--   ・DROP TABLE / TRUNCATE なし。ビュー再作成のみ（既存データは変更しない）
--   ・列は末尾に追加（フロントは select('*') のため自動で受け取る）
-- ============================================================================
begin;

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
  round(d.used_weight, 3) as base_used,
  coalesce(m.hazard_type, '') as hazard_type,
  round(m.current_weight, 3) as stock_now
from public.spray_record_details d
join public.pesticide_master m on m.id = d.pesticide_id;

comment on view public.v_spray_detail is
  'v1.8.6 防除記録の明細。使用量は g/mL（base_used）、法規区分と現在在庫を含む';

grant select on public.v_spray_detail to authenticated;
revoke all on public.v_spray_detail from anon;

commit;

notify pgrst, 'reload schema';

-- 確認
select record_no, product_name, lot_id, chemical_type, hazard_type,
       stock_now, standard_dilution, actual_dilution, base_used, base_unit
  from public.v_spray_detail
 order by sort_order;
