-- =====================================================================
-- 農薬在庫管理システム v1.5.0
-- 農薬マスターへ「薬剤種類（chemical_type）」を正式追加
--
--   ・ALTER TABLE のみ。DROP TABLE / TRUNCATE / DELETE は行わない
--   ・既存データは 1 件も削除しない（69件すべて保持）
--   ・既存行の chemical_type は「未分類」で補完
--   ・冪等（何度実行しても同じ結果）
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 列の追加（ALTER TABLE のみ）
-- ---------------------------------------------------------------------
alter table public.pesticide_master
  add column if not exists chemical_type text;

-- ---------------------------------------------------------------------
-- 2. 既存データの移行（NULL / 空文字 → 未分類）
-- ---------------------------------------------------------------------
update public.pesticide_master
   set chemical_type = '未分類'
 where chemical_type is null
    or btrim(chemical_type) = '';

-- ---------------------------------------------------------------------
-- 3. 既定値と制約（追加のみ・既存値は変更しない）
-- ---------------------------------------------------------------------
alter table public.pesticide_master alter column chemical_type set default '未分類';
alter table public.pesticide_master alter column chemical_type set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'chk_chemical_type'
       and conrelid = 'public.pesticide_master'::regclass
  ) then
    alter table public.pesticide_master
      add constraint chk_chemical_type
      check (chemical_type in ('殺虫剤', '殺菌剤', '殺ダニ剤', '除草剤', '展着剤',
                               '植物成長調整剤', '混用資材', 'その他', '未分類'));
  end if;
end $$;

create index if not exists idx_master_chemical on public.pesticide_master (chemical_type);

comment on column public.pesticide_master.chemical_type is
  '薬剤種類：殺虫剤/殺菌剤/殺ダニ剤/除草剤/展着剤/植物成長調整剤/混用資材/その他/未分類（既存データは未分類）';

-- ---------------------------------------------------------------------
-- 4. ビューへ chemical_type を追加（列の追加のみ・既存列は維持）
-- ---------------------------------------------------------------------
create or replace view public.v_inventory
with (security_invoker = on) as
select
  m.id,
  m.lot_id,
  m.product_name,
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
  m.updated_at,
  m.chemical_type   -- v1.5.0 追加（既存の列順を変えないため末尾に追加）
from public.pesticide_master m;

comment on view public.v_inventory is
  '農薬一覧。chemical_type＝薬剤種類、days_left＝残日数、alert_level＝色区分、is_low_stock＝在庫不足';

grant select on public.v_inventory to authenticated;

-- ---------------------------------------------------------------------
-- 5. 検証（実行結果を確認してください）
-- ---------------------------------------------------------------------
-- 5-1) 件数（69件以上であること）
select count(*) as pesticide_master_rows from public.pesticide_master;

-- 5-2) 薬剤種類の内訳
select chemical_type, count(*) as rows
  from public.pesticide_master
 group by chemical_type
 order by chemical_type;

-- 5-3) 未分類の残り（0 件が正常）
select count(*) as still_null
  from public.pesticide_master
 where chemical_type is null or btrim(chemical_type) = '';

-- 5-4) ビューから薬剤種類が取れること
select chemical_type, count(*) from public.v_inventory group by chemical_type order by 1;
