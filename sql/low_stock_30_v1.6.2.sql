-- =====================================================================
-- v1.6.2 在庫不足しきい値を 20% → 30% に変更
--   ・DROP TABLE / TRUNCATE / DELETE なし（ビューの作り直しのみ）
--   ・v_inventory / v_alerts / v_dashboard の is_low_stock を 0.3 に統一
--   ・何度実行しても同じ結果（冪等）
-- =====================================================================

-- 0-1) 前提列（v1.6.0 / v1.6.1 が未実行でも動くように）
alter table public.pesticide_master add column if not exists hazard_type text;
update public.pesticide_master set hazard_type = '未分類'
 where hazard_type is null or btrim(hazard_type) = '';

-- 0) 実行前：現在のしきい値で「在庫不足」と判定されている件数
do $$ begin
  if to_regclass('public.v_inventory') is not null then
    execute 'select count(*) as low_stock_before from public.v_inventory where is_low_stock';
  end if;
end $$;

-- 1) v_inventory（一覧・詳細・フィルタの元）
drop view if exists public.v_inventory restrict;
create view public.v_inventory with (security_invoker = on) as
select
  m.*,
  (m.expiry_date - public.today_jst()) as days_left,
  case
    when m.expiry_date < public.today_jst() then 'red'
    when m.expiry_date - public.today_jst() < 30 then 'red'
    when m.expiry_date - public.today_jst() < 90 then 'orange'
    when m.expiry_date - public.today_jst() < 180 then 'yellow'
    else 'green'
  end as alert_level,
  (m.expiry_date < public.today_jst()) as is_expired,
  case
    when m.status in ('廃棄','使用済') then false
    when m.current_weight <= 0 then false
    when m.initial_weight > 0 and m.current_weight <= round(m.initial_weight * 0.3, 3) then true
    else false
  end as is_low_stock,
  round(case when m.initial_weight > 0 then m.current_weight / m.initial_weight * 100 else null end, 1) as stock_ratio
from public.pesticide_master m;

comment on view public.v_inventory is
  '農薬一覧。is_low_stock＝現在在庫が購入時の30%以下、stock_ratio＝残量比率(%)';
grant select on public.v_inventory to authenticated;

-- 2) v_alerts（ダッシュボードのアラート一覧）
drop view if exists public.v_alerts restrict;
create view public.v_alerts with (security_invoker = on) as
select
  m.*,
  (m.expiry_date - public.today_jst()) as days_left,
  round(case when m.initial_weight > 0 then m.current_weight / m.initial_weight * 100 else null end, 1) as stock_ratio,
  case
    when m.expiry_date < public.today_jst() then 'red'
    when m.expiry_date - public.today_jst() < 30 then 'red'
    when m.expiry_date - public.today_jst() < 90 then 'orange'
    when m.expiry_date - public.today_jst() < 180 then 'yellow'
    else 'green'
  end as alert_level,
  (m.status not in ('廃棄','使用済') and m.current_weight > 0
   and m.initial_weight > 0 and m.current_weight <= round(m.initial_weight * 0.3, 3)) as is_low_stock
from public.pesticide_master m
where m.status not in ('廃棄','使用済');

comment on view public.v_alerts is 'アラート一覧。is_low_stock＝購入時の30%以下';
grant select on public.v_alerts to authenticated;

-- 3) v_dashboard（KPI の low_stock_count）
drop view if exists public.v_dashboard restrict;
create view public.v_dashboard with (security_invoker = on) as
select
  (select count(*) from public.pesticide_master) as total_count,
  (select count(*) from public.pesticide_master where status = '使用中') as in_use_count,
  (select count(*) from public.pesticide_master
    where expiry_date >= public.today_jst() and expiry_date - public.today_jst() <= 180) as expiring_180,
  (select count(*) from public.pesticide_master
    where expiry_date >= public.today_jst() and expiry_date - public.today_jst() <= 90) as expiring_90,
  (select count(*) from public.pesticide_master
    where expiry_date >= public.today_jst() and expiry_date - public.today_jst() <= 30) as expiring_30,
  (select count(*) from public.pesticide_master where expiry_date < public.today_jst()) as expired_count,
  (select count(*) from public.pesticide_master
    where status not in ('廃棄','使用済') and current_weight > 0
      and initial_weight > 0 and current_weight <= round(initial_weight * 0.3, 3)) as low_stock_count,
  (select coalesce(sum(current_weight), 0) from public.pesticide_master) as total_remaining,
  (select count(*) from public.spray_record) as spray_count;

comment on view public.v_dashboard is 'ダッシュボードKPI。low_stock_count＝購入時の30%以下';
grant select on public.v_dashboard to authenticated;

notify pgrst, 'reload schema';

-- 4) 検証（30%しきい値の確認）
select count(*) as low_stock_after from public.v_inventory where is_low_stock;
select count(*) as dashboard_low_stock from public.v_dashboard;
select product_name, lot_id, initial_weight, current_weight, stock_ratio, is_low_stock
  from public.v_inventory
 where status not in ('廃棄','使用済')
 order by stock_ratio nulls last
 limit 10;
