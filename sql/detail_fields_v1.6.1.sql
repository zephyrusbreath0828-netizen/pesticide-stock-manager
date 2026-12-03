-- =====================================================================
-- v1.6.1 農薬詳細情報の追加（既存テーブルに列を追加するだけ）
--   ・DROP TABLE / TRUNCATE / DELETE なし。ALTER TABLE ... ADD COLUMN IF NOT EXISTS のみ
--   ・既存の69件・使用履歴・防除記録はそのまま
--   ・v_inventory に新列を追加（一覧・詳細ダイアログから参照できるようにする）
-- =====================================================================

-- 0) 実行前の確認
select count(*) as master_rows_before from public.pesticide_master;

-- 1) 列追加（すべて IF NOT EXISTS なので何度実行しても安全）
alter table public.pesticide_master
  add column if not exists business_office      text,   -- 所在事業所
  add column if not exists container_volume     numeric, -- 容器記載重量/容量
  add column if not exists container_unit       text,   -- 単位（g / ml / kg / L）
  add column if not exists inventory_date       date,   -- 棚卸年月日
  add column if not exists purchaser            text,   -- 購入者
  add column if not exists registration_no      text,   -- 農薬登録番号等
  add column if not exists cas_no               text,   -- CAS No（改行区切りの複数可）
  add column if not exists sds_available        text,   -- SDS入手
  add column if not exists poison_class         text,   -- 毒劇物
  add column if not exists poison_appendix2     text,   -- 劇物 別表第2
  add column if not exists poison_appendix2_94  text,   -- 劇物 別表第2-94
  add column if not exists prtr_type            text,   -- PRTR 種別
  add column if not exists prtr_law_no          text,   -- PRTR 政令番号
  add column if not exists prtr_mgmt_no         text,   -- PRTR 管理番号
  add column if not exists fire_service_act     text,   -- 消防法
  add column if not exists special_rule         text,   -- 特化則
  add column if not exists organic_rule         text,   -- 有機則
  add column if not exists risk_assessment      text,   -- リスクアセスメント
  add column if not exists jisui                text,   -- 事推（旧C列）
  add column if not exists ghs_flame            text,   -- GHS 炎
  add column if not exists ghs_flame_over       text,   -- GHS 炎上の炎
  add column if not exists ghs_explosion        text,   -- GHS 爆弾の爆発
  add column if not exists ghs_corrosive        text,   -- GHS 腐食性
  add column if not exists ghs_gas_cyl          text,   -- GHS ガスボンベ
  add column if not exists ghs_skull            text,   -- GHS どくろ
  add column if not exists ghs_exclamation      text,   -- GHS 感嘆符
  add column if not exists ghs_environment      text,   -- GHS 環境
  add column if not exists ghs_health           text;   -- GHS 健康有害性

-- 1-2) 前提列（v1.6.0 未実行でも動くように）と初期値
alter table public.pesticide_master add column if not exists hazard_type text;
update public.pesticide_master set hazard_type = '未分類'
 where hazard_type is null or btrim(hazard_type) = '';

-- 2) 一覧ビューに新列を追加（列順は明示。ビューはデータを持たないので作り直し可）
drop view if exists public.v_inventory restrict;
create view public.v_inventory with (security_invoker = on) as
select
  m.id, m.product_name, m.chemical_type, m.hazard_type, m.lot_id,
  m.ingredient, m.storage_location, m.container_type,
  m.arrival_date, m.arrival_seq, m.expiry_date,
  m.initial_weight, m.current_weight, m.status,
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
    when m.current_weight <= round(m.initial_weight * 0.2, 3) then true
    else false
  end as is_low_stock,
  m.created_at, m.updated_at,
  m.business_office, m.container_volume, m.container_unit, m.inventory_date, m.purchaser,
  m.registration_no, m.cas_no, m.sds_available, m.poison_class,
  m.poison_appendix2, m.poison_appendix2_94,
  m.prtr_type, m.prtr_law_no, m.prtr_mgmt_no,
  m.fire_service_act, m.special_rule, m.organic_rule, m.risk_assessment, m.jisui,
  m.ghs_flame, m.ghs_flame_over, m.ghs_explosion, m.ghs_corrosive, m.ghs_gas_cyl,
  m.ghs_skull, m.ghs_exclamation, m.ghs_environment, m.ghs_health
from public.pesticide_master m;

comment on view public.v_inventory is
  '農薬一覧＋詳細情報（GHS・毒劇物・PRTR・消防法・特化則・有機則・CAS No 等）';
grant select on public.v_inventory to authenticated;

notify pgrst, 'reload schema';

-- 3) 検証
select count(*) as master_rows_after from public.pesticide_master;
select count(*) as detail_columns
  from information_schema.columns
 where table_schema = 'public' and table_name = 'pesticide_master'
   and column_name in ('business_office','container_volume','container_unit','inventory_date','purchaser',
     'registration_no','cas_no','sds_available','poison_class','poison_appendix2','poison_appendix2_94',
     'prtr_type','prtr_law_no','prtr_mgmt_no','fire_service_act','special_rule','organic_rule',
     'risk_assessment','jisui','ghs_flame','ghs_flame_over','ghs_explosion','ghs_corrosive',
     'ghs_gas_cyl','ghs_skull','ghs_exclamation','ghs_environment','ghs_health');
select product_name, chemical_type, hazard_type, registration_no, cas_no, poison_class, fire_service_act
  from public.v_inventory limit 1;
