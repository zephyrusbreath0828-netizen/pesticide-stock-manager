-- =====================================================================
-- v1.5.1 薬剤種類（chemical_type）を Excel の B列「所在②」から一括反映する
-- ---------------------------------------------------------------------
-- ・既存データは削除しない（DROP TABLE / TRUNCATE / DELETE なし）
-- ・更新するのは chemical_type のみ
-- ・取込前にバックアップを自動作成する（pesticide_master_type_backup）
-- ・冪等：何度実行しても結果は同じ
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1) バックアップ表（行そのものを jsonb で丸ごと退避する）
-- ---------------------------------------------------------------------
create table if not exists public.pesticide_master_type_backup (
  snap_id        uuid        not null,
  backed_up_at   timestamptz not null default now(),
  row_id         uuid        not null,
  lot_id         text        not null,
  product_name   text        not null,
  chemical_type  text,
  row_data       jsonb       not null,
  primary key (snap_id, row_id)
);

create index if not exists idx_type_backup_snap on public.pesticide_master_type_backup (snap_id);

comment on table public.pesticide_master_type_backup is
  'v1.5.1 薬剤種類の一括更新前バックアップ（snap_id 単位で全行を保持）';

-- ---------------------------------------------------------------------
-- 2) 取込前バックアップを作る関数（アプリの「実行」直前に呼ばれる）
-- ---------------------------------------------------------------------
create or replace function public.backup_before_type_import()
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_snap uuid := gen_random_uuid();
  v_cnt  integer;
begin
  insert into public.pesticide_master_type_backup
    (snap_id, row_id, lot_id, product_name, chemical_type, row_data)
  select v_snap, m.id, m.lot_id, m.product_name, m.chemical_type, to_jsonb(m)
    from public.pesticide_master m;

  get diagnostics v_cnt = row_count;

  if v_cnt = 0 then
    raise exception 'バックアップ対象が0件です（pesticide_master が空）。取込を中止しました。';
  end if;

  return v_snap;
end $$;

comment on function public.backup_before_type_import() is
  'v1.5.1 薬剤種類の一括更新前に全行をバックアップし、snap_id を返す';

grant execute on function public.backup_before_type_import() to anon, authenticated;

-- ---------------------------------------------------------------------
-- 3) 薬剤種類の CHECK 制約を「自由入力可」に置き換える
--    ※ 所在②（保管場所）をそのまま chemical_type に入れる運用のため、
--      9分類以外の値でも保存できるようにする。空文字・40文字超は不可。
-- ---------------------------------------------------------------------
alter table public.pesticide_master drop constraint if exists chk_chemical_type;
alter table public.pesticide_master drop constraint if exists chk_chemical_type_v151;

alter table public.pesticide_master
  add constraint chk_chemical_type_v151
  check (chemical_type is not null and length(btrim(chemical_type)) between 1 and 40);

comment on column public.pesticide_master.chemical_type is
  '薬剤種類（v1.5.1：Excel 所在② を取り込むため自由入力可／空欄は未分類）';

-- ---------------------------------------------------------------------
-- 4) 検証（Supabase SQL Editor の結果欄にそのまま出る）
-- ---------------------------------------------------------------------
commit;

\echo '--- ① 既存件数（取込前後で変わらないこと） ---'
select count(*) as pesticide_master_rows from public.pesticide_master;

\echo '--- ② chemical_type の分布 ---'
select chemical_type, count(*) as rows
  from public.pesticide_master
 group by chemical_type
 order by rows desc, chemical_type;

\echo '--- ③ 未設定（NULL・空文字）件数：0 であること ---'
select count(*) as still_null
  from public.pesticide_master
 where chemical_type is null or btrim(chemical_type) = '';

\echo '--- ④ バックアップ表の件数（取込実行後に増える） ---'
select count(*) as backup_rows,
       count(distinct snap_id) as snapshots
  from public.pesticide_master_type_backup;
