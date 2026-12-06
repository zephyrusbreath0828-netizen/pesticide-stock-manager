-- ============================================================================
-- v1.8.5 倍率・使用量・在庫減算の修正
--   ・usage_stock_qty(): 散布液量(L) × 1000 ÷ 倍率 を常に g/mL で返す
--   ・v_spray_detail に単位（unit_raw / base_unit / base_used）を付与
--   ・既存の誤った使用量（例 0.25）を再計算して補正し、在庫を戻す
--   DROP TABLE / TRUNCATE なし。テーブルは削除しない。ビュー再作成のみ。
-- ============================================================================
begin;

-- ---------------------------------------------------------------------------
-- 1) 使用量の計算（g / mL 固定）
-- ---------------------------------------------------------------------------
create or replace function public.usage_stock_qty(
  p_total_l numeric, p_dilution numeric, p_unit text)
returns numeric
language sql
immutable
as $$
  -- 散布液量 L → mL/g に換算（×1000）してから倍率で割る。
  -- p_unit は互換のため残すが、在庫は g / mL で保持するため係数は常に 1000。
  select round(coalesce(p_total_l, 0) * 1000 / nullif(p_dilution, 0), 3)
$$;

comment on function public.usage_stock_qty(numeric, numeric, text) is
  'v1.8.5 散布液総量(L)×1000÷実使用倍率 を g/mL で返す';

-- ---------------------------------------------------------------------------
-- 2) 防除記録の明細ビュー（単位付き）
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
  round(d.used_weight, 3) as base_used
from public.spray_record_details d
join public.pesticide_master m on m.id = d.pesticide_id;

comment on view public.v_spray_detail is '防除記録の明細。使用量は g / mL（base_used）';

grant select on public.v_spray_detail to authenticated;
revoke all on public.v_spray_detail from anon;

-- ---------------------------------------------------------------------------
-- 3) 既存データの補正（1回だけ・冪等）
--    保存値が「散布液量×1000÷倍率」より極端に小さい行だけを直す。
--    補正後は条件を満たさないため、再実行しても変化しない。
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  v_expected numeric;
begin
  -- 明細
  for r in
    select d.id, d.used_weight, s.total_spray_volume_l, d.actual_dilution
      from public.spray_record_details d
      join public.spray_record s on s.id = d.spray_record_id
     where coalesce(d.actual_dilution, 0) > 0
       and coalesce(s.total_spray_volume_l, 0) > 0
  loop
    v_expected := round(r.total_spray_volume_l * 1000 / r.actual_dilution, 3);
    if coalesce(r.used_weight, 0) < v_expected * 0.5 then
      update public.spray_record_details
         set used_weight = v_expected, dose_ml = v_expected
       where id = r.id;
    end if;
  end loop;

  -- 使用履歴（不足分を在庫に戻す）
  for r in
    select u.id, u.pesticide_id, u.used_weight, s.total_spray_volume_l, u.actual_dilution
      from public.pesticide_usage u
      join public.spray_record s on s.id = u.spray_record_id
     where u.source = 'spray'
       and coalesce(u.actual_dilution, 0) > 0
       and coalesce(s.total_spray_volume_l, 0) > 0
  loop
    v_expected := round(r.total_spray_volume_l * 1000 / r.actual_dilution, 3);
    if coalesce(r.used_weight, 0) < v_expected * 0.5 then
      update public.pesticide_master
         set current_weight = coalesce(current_weight, 0) + (v_expected - coalesce(r.used_weight, 0))
       where id = r.pesticide_id;
      update public.pesticide_usage
         set used_weight = v_expected
       where id = r.id;
    end if;
  end loop;
end $$;

commit;

notify pgrst, 'reload schema';

-- ============================================================================
-- 確認SQL
-- ============================================================================
select record_no, product_name, actual_dilution, used_weight
  from public.v_spray_detail order by sort_order;

select product_name, current_weight
  from public.pesticide_master
 where product_name like '%アファーム%';
