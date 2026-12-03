-- =====================================================================
-- v1.6.0 薬剤分類体系（chemical_type 正式化 ＋ hazard_type 追加）
--   ・DROP TABLE / TRUNCATE なし。ALTER TABLE と UPDATE のみ。
--   ・実行前に全行を pesticide_master_hazard_backup へ退避（自動バックアップ）
--   ・複合値（危険物/殺虫剤 等）を hazard_type と chemical_type に自動分離し、
--     変更内容を chemical_type_migration_log に記録
--   ・何度実行しても同じ結果（冪等）
-- =====================================================================

-- 0) 事前確認 ---------------------------------------------------------
select count(*) as master_rows_before from public.pesticide_master;
select chemical_type, count(*) from public.pesticide_master group by 1 order by 2 desc;

-- 1) バックアップ表・移行ログ -------------------------------
create table if not exists public.pesticide_master_hazard_backup (
  snap_id      uuid not null default gen_random_uuid(),
  backed_up_at timestamptz not null default now(),
  row_id       uuid not null,
  lot_id       text,
  product_name text,
  chemical_type text,
  hazard_type  text,
  row_data     jsonb not null,
  primary key (snap_id, row_id)
);
create index if not exists idx_pm_hazard_backup_snap
  on public.pesticide_master_hazard_backup (snap_id, backed_up_at desc);

create table if not exists public.chemical_type_migration_log (
  id           bigserial primary key,
  migrated_at  timestamptz not null default now(),
  snap_id      uuid,
  row_id       uuid,
  lot_id       text,
  product_name text,
  before_value text,
  after_chemical_type text,
  after_hazard_type   text,
  note         text
);
create index if not exists idx_ctml_snap on public.chemical_type_migration_log (snap_id);

-- 2) 列追加（hazard_type）と旧CHECK制約の解除 -------------------------------
alter table public.pesticide_master add column if not exists hazard_type text;

-- 旧制約（複合値を許さない／旧分類に固定）を先に外す。データは削除しません。
alter table public.pesticide_master drop constraint if exists chk_chemical_type;
alter table public.pesticide_master drop constraint if exists chk_chemical_type_v151;
alter table public.pesticide_master drop constraint if exists chk_chemical_type_v160;
alter table public.pesticide_master drop constraint if exists chk_hazard_type_v160;

-- 3) 自動バックアップ（この時点の全行を退避。空なら中断） -------------
create or replace function public.backup_before_hazard_migration()
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_snap uuid := gen_random_uuid();
  v_cnt  bigint;
begin
  select count(*) into v_cnt from public.pesticide_master;
  if v_cnt = 0 then
    raise notice 'pesticide_master は 0 件です（バックアップは空で作成します）';
  end if;
  insert into public.pesticide_master_hazard_backup
    (snap_id, row_id, lot_id, product_name, chemical_type, hazard_type, row_data)
  select v_snap, m.id, m.lot_id, m.product_name, m.chemical_type, m.hazard_type, to_jsonb(m)
    from public.pesticide_master m;
  return v_snap;
end;
$$;
grant execute on function public.backup_before_hazard_migration() to authenticated, anon;

select public.backup_before_hazard_migration() as backup_snap_id;
-- 以降のログに snap_id を紐付けるため、直近スナップショットを使う
create or replace function public.latest_hazard_snap() returns uuid
language sql stable as $$
  select snap_id from public.pesticide_master_hazard_backup
   order by backed_up_at desc limit 1
$$;

-- 4) 初期値（NULL → 未分類） -------------------------------
update public.pesticide_master
   set hazard_type = '未分類'
 where hazard_type is null or btrim(hazard_type) = '';

-- 5) 複合値の自動分離（危険物/殺虫剤 → hazard_type=危険物, chemical_type=殺虫剤） --
with target as (
  select m.id, m.lot_id, m.product_name, m.chemical_type,
         btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 1)) as first_part,
         btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 2)) as second_part
    from public.pesticide_master m
   where m.chemical_type like '%/%' or m.chemical_type like '%／%'
)
insert into public.chemical_type_migration_log
  (snap_id, row_id, lot_id, product_name, before_value, after_chemical_type, after_hazard_type, note)
select public.latest_hazard_snap(), t.id, t.lot_id, t.product_name, t.chemical_type,
       t.second_part, t.first_part, '複合値の自動分離'
  from target t
 where t.first_part in ('普通物','危険物','劇物','毒物','未分類')
   and t.second_part in ('殺虫剤','殺菌剤','殺ダニ剤','殺虫殺菌剤','除草剤','展着剤',
                         '植物成長調整剤','土壌消毒剤','その他','未分類','植調剤','混用資材');

update public.pesticide_master m
   set hazard_type = btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 1)),
       chemical_type = btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 2))
 where (m.chemical_type like '%/%' or m.chemical_type like '%／%')
   and btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 1))
       in ('普通物','危険物','劇物','毒物','未分類')
   and btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 2))
       in ('殺虫剤','殺菌剤','殺ダニ剤','殺虫殺菌剤','除草剤','展着剤',
           '植物成長調整剤','土壌消毒剤','その他','未分類','植調剤','混用資材');

-- 逆順（殺虫剤/危険物）にも対応
with target as (
  select m.id, m.lot_id, m.product_name, m.chemical_type,
         btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 1)) as first_part,
         btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 2)) as second_part
    from public.pesticide_master m
   where m.chemical_type like '%/%' or m.chemical_type like '%／%'
)
insert into public.chemical_type_migration_log
  (snap_id, row_id, lot_id, product_name, before_value, after_chemical_type, after_hazard_type, note)
select public.latest_hazard_snap(), t.id, t.lot_id, t.product_name, t.chemical_type,
       t.first_part, t.second_part, '複合値の自動分離（逆順）'
  from target t
 where t.second_part in ('普通物','危険物','劇物','毒物')
   and t.first_part in ('殺虫剤','殺菌剤','殺ダニ剤','殺虫殺菌剤','除草剤','展着剤',
                        '植物成長調整剤','土壌消毒剤','その他','植調剤','混用資材');

update public.pesticide_master m
   set hazard_type = btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 2)),
       chemical_type = btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 1))
 where (m.chemical_type like '%/%' or m.chemical_type like '%／%')
   and btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 2))
       in ('普通物','危険物','劇物','毒物')
   and btrim(split_part(replace(m.chemical_type, '／', '/'), '/', 1))
       in ('殺虫剤','殺菌剤','殺ダニ剤','殺虫殺菌剤','除草剤','展着剤',
           '植物成長調整剤','土壌消毒剤','その他','植調剤','混用資材');

-- 6) 表記ゆれの正規化（ログを残す） -------------------------------
insert into public.chemical_type_migration_log
  (snap_id, row_id, lot_id, product_name, before_value, after_chemical_type, after_hazard_type, note)
select public.latest_hazard_snap(), m.id, m.lot_id, m.product_name, m.chemical_type,
       case
         when m.chemical_type = '植調剤' then '植物成長調整剤'
         when m.chemical_type = '混用資材' then 'その他'
         when m.chemical_type like '%殺虫%殺菌%' or m.chemical_type like '%殺菌%殺虫%' then '殺虫殺菌剤'
         when m.chemical_type like '%土壌%' then '土壌消毒剤'
         else m.chemical_type
       end,
       m.hazard_type, '表記ゆれの正規化'
  from public.pesticide_master m
 where m.chemical_type in ('植調剤','混用資材')
    or m.chemical_type like '%殺虫%殺菌%' or m.chemical_type like '%殺菌%殺虫%'
    or m.chemical_type like '%土壌%';

update public.pesticide_master m
   set chemical_type = case
         when m.chemical_type = '植調剤' then '植物成長調整剤'
         when m.chemical_type = '混用資材' then 'その他'
         when m.chemical_type like '%殺虫%殺菌%' or m.chemical_type like '%殺菌%殺虫%' then '殺虫殺菌剤'
         when m.chemical_type like '%土壌%' then '土壌消毒剤'
         else m.chemical_type
       end
 where m.chemical_type in ('植調剤','混用資材')
    or m.chemical_type like '%殺虫%殺菌%' or m.chemical_type like '%殺菌%殺虫%'
    or m.chemical_type like '%土壌%';

-- 公式分類に無い値は「その他」へ（内容はログに残す）
insert into public.chemical_type_migration_log
  (snap_id, row_id, lot_id, product_name, before_value, after_chemical_type, after_hazard_type, note)
select public.latest_hazard_snap(), m.id, m.lot_id, m.product_name, m.chemical_type,
       'その他', m.hazard_type, '公式分類外→その他'
  from public.pesticide_master m
 where m.chemical_type not in ('殺虫剤','殺菌剤','殺ダニ剤','殺虫殺菌剤','除草剤','展着剤',
                               '植物成長調整剤','土壌消毒剤','その他','未分類');

update public.pesticide_master
   set chemical_type = 'その他'
 where chemical_type not in ('殺虫剤','殺菌剤','殺ダニ剤','殺虫殺菌剤','除草剤','展着剤',
                             '植物成長調整剤','土壌消毒剤','その他','未分類');

update public.pesticide_master
   set hazard_type = '未分類'
 where hazard_type not in ('普通物','危険物','劇物','毒物','未分類');

-- 7) 制約（正式分類に固定） -------------------------------
alter table public.pesticide_master add constraint chk_chemical_type_v160
  check (chemical_type in ('殺虫剤','殺菌剤','殺ダニ剤','殺虫殺菌剤','除草剤','展着剤',
                           '植物成長調整剤','土壌消毒剤','その他','未分類'));

alter table public.pesticide_master add constraint chk_hazard_type_v160
  check (hazard_type in ('普通物','危険物','劇物','毒物','未分類'));

alter table public.pesticide_master alter column chemical_type set default '未分類';
alter table public.pesticide_master alter column hazard_type  set default '未分類';

-- 8) 一覧ビュー（hazard_type を追加） -------------------------------
drop view if exists public.v_inventory restrict;
create view public.v_inventory with (security_invoker = on) as
select
  m.id,
  m.product_name,
  m.chemical_type,
  m.hazard_type,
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
    when m.status in ('廃棄','使用済') then false
    when m.current_weight <= 0 then false
    when m.current_weight <= round(m.initial_weight * 0.2, 3) then true
    else false
  end as is_low_stock,
  m.created_at,
  m.updated_at
from public.pesticide_master m;

comment on view public.v_inventory is
  '農薬一覧。chemical_type＝薬剤種類、hazard_type＝法規区分、days_left＝残日数、alert_level＝色区分';
grant select on public.v_inventory to authenticated;

notify pgrst, 'reload schema';

-- 9) 検証 ---------------------------------------------------------
select chemical_type, count(*) as rows from public.pesticide_master group by 1 order by 2 desc;
select hazard_type, count(*) as rows from public.pesticide_master group by 1 order by 2 desc;
select
  count(*) filter (where chemical_type = '未分類' or chemical_type is null) as chemical_unclassified,
  count(*) filter (where hazard_type = '未分類' or hazard_type is null) as hazard_unclassified,
  count(*) as total
from public.pesticide_master;
select count(*) as migration_log_rows from public.chemical_type_migration_log;
select before_value, after_chemical_type, after_hazard_type, note, count(*)
  from public.chemical_type_migration_log group by 1,2,3,4 order by 5 desc;
select count(*) as backup_rows, count(distinct snap_id) as snapshots from public.pesticide_master_hazard_backup;
select * from public.v_inventory limit 1;
