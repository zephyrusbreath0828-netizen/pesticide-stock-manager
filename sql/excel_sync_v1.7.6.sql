-- =====================================================================
-- v1.7.6 元Excelの在庫量・単位に合わせる（換算せず、Excelの数値をそのまま保持）
--   ・DROP TABLE / TRUNCATE / DELETE なし（ALTER TABLE と UPDATE のみ）
--   ・実行前に pesticide_master 全行を JSON で自動バックアップ
--   ・何度実行しても同じ結果（unit_applied_at で一度だけ換算）
-- =====================================================================

-- 1) 自動バックアップ（実行前の全行を JSON で保存）
create table if not exists public.pesticide_master_backup_v176 (
  snapshot_at timestamptz not null default now(),
  label       text        not null,
  row_count   integer     not null,
  rows        jsonb       not null
);
insert into public.pesticide_master_backup_v176 (label, row_count, rows)
select 'before_v1.7.6', count(*), coalesce(jsonb_agg(to_jsonb(m)), '[]'::jsonb)
  from public.pesticide_master m
 where not exists (select 1 from public.pesticide_master_backup_v176 x where x.label = 'before_v1.7.6');

select label, row_count, snapshot_at from public.pesticide_master_backup_v176 order by snapshot_at;

-- 2) 列の追加（元Excel値の控え・換算フラグ）
alter table public.pesticide_master add column if not exists source_unit          text not null default '';
alter table public.pesticide_master add column if not exists excel_initial_weight numeric(14,6);
alter table public.pesticide_master add column if not exists excel_current_weight numeric(14,6);
alter table public.pesticide_master add column if not exists excel_unit           text not null default '';
alter table public.pesticide_master add column if not exists unit_applied_at      timestamptz;

-- 3) （型変更は不要：元Excelの数値をそのまま保持します）

-- 4) 単位の引き当て（Excel の単位が入っている列から）
update public.pesticide_master m
   set source_unit = btrim(m.container_unit)
 where coalesce(btrim(m.source_unit), '') = ''
   and coalesce(btrim(m.container_unit), '') <> '';

-- 5) 元Excel値の控え（換算しない。DB値＝Excel値）
update public.pesticide_master m
   set excel_initial_weight = coalesce(m.excel_initial_weight, m.initial_weight),
       excel_current_weight = coalesce(m.excel_current_weight, m.current_weight),
       excel_unit           = coalesce(nullif(m.excel_unit, ''), m.source_unit),
       unit_applied_at      = now()
 where m.unit_applied_at is null;

-- 7) 検索用インデックス（order by product_name asc を基本とする）
create index if not exists idx_pesticide_master_product_name
  on public.pesticide_master (product_name);

notify pgrst, 'reload schema';

-- 8) 検証：元Excel値とDB値の一致（表示単位に戻して比較）
with v as (
  select m.product_name, m.lot_id, m.source_unit,
         m.excel_initial_weight, m.excel_current_weight,
         round(m.initial_weight, 3) as db_initial,
         round(m.current_weight, 3) as db_current
    from public.pesticide_master m
)
select product_name, lot_id, source_unit,
       excel_initial_weight as excel_initial, db_initial,
       excel_current_weight as excel_current, db_current,
       case when abs(coalesce(excel_current_weight, db_current) - db_current) < 0.002
             and abs(coalesce(excel_initial_weight, db_initial) - db_initial) < 0.002
            then '一致' else '不一致' end as judge
  from v
 order by product_name asc, lot_id asc;

-- 9) 不一致件数（0件なら完了）
with v as (
  select m.excel_initial_weight, m.excel_current_weight,
         round(m.initial_weight, 3) as db_initial,
         round(m.current_weight, 3) as db_current
    from public.pesticide_master m
)
select count(*) as total,
       count(*) filter (where abs(coalesce(excel_current_weight, db_current) - db_current) >= 0.002
                           or abs(coalesce(excel_initial_weight, db_initial) - db_initial) >= 0.002) as mismatch
  from v;
