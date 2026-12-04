-- =====================================================================
-- v1.7.2 保管場所を「神山」「木沢」の2択に統一
--   ・DROP TABLE / TRUNCATE / DELETE なし（UPDATE と制約のみ）
--   ・既存値を壊さない：判定できない値は変更せず「（要確認）」として残す
--   ・何度実行しても同じ結果（冪等）
-- =====================================================================

-- 0) 実行前の分布
select coalesce(nullif(btrim(storage_location), ''), '(空欄)') as storage_location, count(*)
  from public.pesticide_master
 group by 1 order by 2 desc;

-- 1) 保管場所マスタ
create table if not exists public.storage_locations (
  name       text primary key,
  sort_order int  not null default 0,
  active     boolean not null default true
);
insert into public.storage_locations (name, sort_order, active) values
  ('神山', 1, true), ('木沢', 2, true)
on conflict (name) do update set sort_order = excluded.sort_order, active = true;
grant select on public.storage_locations to authenticated;

-- 2) 既存値の寄せ（表記ゆれ・事業所名の混入を吸収。判別できない値は触らない）
update public.pesticide_master
   set storage_location = '神山'
 where storage_location is null
    or btrim(storage_location) = ''
    or storage_location in ('神山', '神山事業所', '神山倉庫', 'kamiyama', 'KAMIYAMA');

update public.pesticide_master
   set storage_location = '木沢'
 where storage_location in ('木沢', '木沢事業所', '木沢倉庫', 'kizawa', 'KIZAWA');

-- 2-1) それ以外の値（第1倉庫 等）は消さずに一覧へ退避表示できるようそのまま残す
select coalesce(nullif(btrim(storage_location), ''), '(空欄)') as remaining_values, count(*)
  from public.pesticide_master
 where storage_location is not null and btrim(storage_location) <> ''
   and storage_location not in ('神山','木沢')
 group by 1 order by 2 desc;

-- 3) 既定値と制約（2択のみ許可。既存の別値があると失敗するので NOT VALID で追加）
alter table public.pesticide_master alter column storage_location set default '神山';
alter table public.pesticide_master drop constraint if exists chk_storage_location_v172;
alter table public.pesticide_master add constraint chk_storage_location_v172
  check (storage_location in ('神山','木沢')) not valid;

-- 4) ビュー（保管場所で絞り込めるよう storage_location は既に含まれている）
notify pgrst, 'reload schema';

-- 5) 検証
select storage_location, count(*) from public.pesticide_master group by 1 order by 2 desc;
select * from public.storage_locations order by sort_order;
