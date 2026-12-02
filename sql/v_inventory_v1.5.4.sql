-- =====================================================================
-- v1.5.4  v_inventory 再作成（chemical_type を追加）
--   ・表は作り直さない／DROP TABLE なし／TRUNCATE なし／DELETE なし
--   ・ビュー（データを持たない）だけを作り直す。pesticide_master の69件はそのまま。
--   ・何度実行しても同じ結果（冪等）
-- =====================================================================

-- ---------------------------------------------------------------
-- 0) 現状の確認（実行前）: いまのビュー定義と列一覧
-- ---------------------------------------------------------------
select pg_get_viewdef('public.v_inventory'::regclass, true) as current_definition;

select a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) as data_type
  from pg_attribute a
 where a.attrelid = 'public.v_inventory'::regclass
   and a.attnum > 0 and not a.attisdropped
 order by a.attnum;

-- ビューに依存しているオブジェクト（通常は 0 件。0 件なら安全に作り直せます）
select dependent_ns.nspname as schema_name, dependent_view.relname as dependent_view
  from pg_depend d
  join pg_rewrite r on r.oid = d.objid
  join pg_class dependent_view on dependent_view.oid = r.ev_class
  join pg_namespace dependent_ns on dependent_ns.oid = dependent_view.relnamespace
 where d.refobjid = 'public.v_inventory'::regclass
   and dependent_view.oid <> 'public.v_inventory'::regclass;

-- ---------------------------------------------------------------
-- 1) 作り直し（列順を固定するため drop → create。ビューはデータを持ちません）
-- ---------------------------------------------------------------
drop view if exists public.v_inventory restrict;

create view public.v_inventory
with (security_invoker = on) as
select
  m.id,
  m.product_name,
  m.chemical_type,                       -- ★v1.5.4 追加（薬剤種類）
  m.lot_id,
  m.ingredient,
  m.storage_location,
  m.container_type,
  m.arrival_date,
  m.arrival_seq,
  m.expiry_date,
  m.initial_weight,
  m.current_weight,
  m.status,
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
    when m.status in ('廃棄', '使用済') then false
    when m.current_weight <= 0 then false
    when m.current_weight <= round(m.initial_weight * 0.2, 3) then true
    else false
  end as is_low_stock,
  m.created_at,
  m.updated_at
from public.pesticide_master m;

comment on view public.v_inventory is
  '農薬一覧。chemical_type＝薬剤種類、days_left＝残日数、alert_level＝色区分、is_low_stock＝在庫不足';

grant select on public.v_inventory to authenticated;

-- PostgREST（Supabase API）のスキーマキャッシュを更新
notify pgrst, 'reload schema';

-- ---------------------------------------------------------------
-- 2) 検証（実行後）
-- ---------------------------------------------------------------
-- 2-1) 行数（69件のままであること）
select count(*) as v_inventory_rows from public.v_inventory;

-- 2-2) chemical_type が返ること
select * from public.v_inventory limit 1;

-- 2-3) 列一覧に chemical_type があること
select a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) as data_type
  from pg_attribute a
 where a.attrelid = 'public.v_inventory'::regclass
   and a.attnum > 0 and not a.attisdropped
 order by a.attnum;

-- 2-4) 薬剤種類の分布（フィルタの選択肢と一致すること）
select chemical_type, count(*) as rows
  from public.v_inventory
 group by chemical_type
 order by 2 desc, 1;

-- 2-5) 薬剤種類フィルタの動作確認（殺虫剤だけを抽出）
select product_name, chemical_type, lot_id, current_weight, status
  from public.v_inventory
 where chemical_type = '殺虫剤'
 order by lot_id
 limit 10;

-- 2-6) 必須列がそろっていること（すべて true が正常）
select
  bool_and(present) as all_required_columns_present,
  string_agg(attname, ', ' order by attname) as columns
from (
  select unnest(array['product_name','chemical_type','lot_id','storage_location',
                       'expiry_date','current_weight','status']) as attname
) req
cross join lateral (
  select exists (
    select 1 from pg_attribute a
     where a.attrelid = 'public.v_inventory'::regclass
       and a.attname = req.attname and a.attnum > 0 and not a.attisdropped
  ) as present
) p;
