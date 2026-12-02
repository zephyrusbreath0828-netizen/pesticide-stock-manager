-- =====================================================================
-- 農薬在庫管理システム v1.3.0
-- 防除記録の状態管理（下書き / 承認待ち / 承認済 / 作業完了）
--
--   既に v1.2.x までのテーブルがある環境では、このファイルだけを
--   SQL Editor で実行すれば v1.3.0 になります（冪等）。
--
--   ・DROP TABLE / TRUNCATE は行わない（既存データは全件保持）
--   ・既存の防除記録は「作業完了」として引き継ぐ（すでに在庫減算・
--     使用履歴の生成が済んでいるため。下書きに戻すと在庫が戻ってしまう）
--   ・在庫の減算 / 使用履歴の生成 / 使用台帳への反映は
--     「作業完了」になった時だけ実行する
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 状態列の追加
-- ---------------------------------------------------------------------
alter table public.spray_record add column if not exists status text;
alter table public.spray_record add column if not exists status_updated_at timestamptz null;
alter table public.spray_record add column if not exists completed_at timestamptz null;
alter table public.spray_record add column if not exists completed_by uuid null;

update public.spray_record
   set status = '作業完了',
       status_updated_at = coalesce(status_updated_at, now()),
       completed_at = coalesce(completed_at, coalesce(updated_at, created_at, now()))
 where status is null or btrim(status) = '';

alter table public.spray_record alter column status set default '下書き';
alter table public.spray_record alter column status set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'chk_spray_status'
       and conrelid = 'public.spray_record'::regclass
  ) then
    alter table public.spray_record
      add constraint chk_spray_status
      check (status in ('下書き', '承認待ち', '承認済', '作業完了'));
  end if;
end $$;

create index if not exists idx_spray_status on public.spray_record (status, spray_date desc);

comment on column public.spray_record.status is
  '下書き / 承認待ち / 承認済 / 作業完了。「作業完了」になった時だけ在庫を減算し使用履歴を作る';
comment on column public.spray_record.completed_at is '作業完了にした日時（在庫を減算した日時）';

-- ---------------------------------------------------------------------
-- 2. 作業完了の適用（在庫減算・使用履歴の生成・明細の投入薬量確定）
--    何度呼んでも同じ結果になる（既存の使用履歴を消してから作り直す）
-- ---------------------------------------------------------------------
create or replace function public.apply_spray_completion(p_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_total   numeric(12,2);
  v_date    date;
  v_field   text;
  v_worker  text;
  v_checker text;
  v_remarks text;
  v_count   integer := 0;
  d         record;
  v_used    numeric(12,3);
  v_stock   numeric(12,3);
begin
  select s.total_spray_volume_l, s.spray_date,
         concat_ws(' ', nullif(s.field_name, ''), nullif(s.house_name, '')),
         s.worker, s.checker, s.remarks
    into v_total, v_date, v_field, v_worker, v_checker, v_remarks
    from public.spray_record s
   where s.id = p_id
     for update;

  if v_total is null then
    raise exception '防除記録が見つかりません。';
  end if;

  if not exists (select 1 from public.spray_record_details where spray_record_id = p_id) then
    raise exception '使用薬剤が登録されていません。薬剤を1つ以上入力してください。';
  end if;

  delete from public.pesticide_usage where spray_record_id = p_id;

  for d in
    select dd.* from public.spray_record_details dd
     where dd.spray_record_id = p_id order by dd.sort_order
  loop
    if coalesce(d.actual_dilution, 0) <= 0 then
      raise exception '%：実使用倍率を入力してください。', d.product_name;
    end if;
    v_used := round(v_total / d.actual_dilution, 3);
    select m.current_weight into v_stock from public.pesticide_master m where m.id = d.pesticide_id;
    if v_stock is null then
      raise exception '%：対象の農薬（ロット）が見つかりません。', d.product_name;
    end if;
    if v_used > v_stock + 0.0005 then
      raise exception '%：投入薬量（% kg/L）が現在庫（% kg/L）を超えています。在庫量か実使用倍率を確認してください。',
        d.product_name, v_used, v_stock;
    end if;
  end loop;

  for d in
    select dd.* from public.spray_record_details dd
     where dd.spray_record_id = p_id order by dd.sort_order
  loop
    v_used := round(v_total / d.actual_dilution, 3);
    v_count := v_count + 1;

    update public.spray_record_details
       set used_weight = v_used,
           dose_ml     = round(v_used * 1000, 2)
     where id = d.id;

    insert into public.pesticide_usage (
      spray_record_id, pesticide_id, usage_date, field_name, worker, checker,
      lot_id, product_name, chemical_type, standard_dilution, actual_dilution,
      spray_volume_l, used_weight, usage_count, remarks, source)
    values (
      p_id, d.pesticide_id, v_date, coalesce(v_field, ''),
      coalesce(v_worker, ''), coalesce(v_checker, ''),
      d.lot_id, d.product_name, coalesce(d.chemical_type, ''),
      d.standard_dilution, d.actual_dilution,
      v_total, v_used, coalesce(d.usage_count, 1),
      coalesce(v_remarks, ''), 'spray');
  end loop;

  return jsonb_build_object('usage_count', v_count);
end $$;

comment on function public.apply_spray_completion(uuid) is
  '防除記録を「作業完了」として適用する。在庫減算・使用履歴の生成・明細の投入薬量確定をまとめて行う';

-- ---------------------------------------------------------------------
-- 3. 状態の変更（承認フロー）
-- ---------------------------------------------------------------------
create or replace function public.set_spray_status(p_id uuid, p_status text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_old   text;
  v_usage integer := 0;
  v_res   jsonb;
begin
  if p_status not in ('下書き', '承認待ち', '承認済', '作業完了') then
    raise exception '不明な状態です：%', p_status;
  end if;

  select status into v_old from public.spray_record where id = p_id for update;

  if v_old is null then
    raise exception '防除記録が見つかりません。';
  end if;

  if v_old = p_status then
    return jsonb_build_object('status', v_old, 'previous', v_old, 'changed', false, 'usage_count', 0);
  end if;

  if v_old = '作業完了' then
    raise exception '「作業完了」の防除記録は差し戻せません。修正が必要な場合は管理者に相談してください。';
  end if;

  if not (
       (v_old = '下書き'   and p_status = '承認待ち')
    or (v_old = '承認待ち' and p_status in ('承認済', '下書き'))
    or (v_old = '承認済'   and p_status in ('作業完了', '承認待ち'))
  ) then
    raise exception '「%」から「%」へは変更できません。', v_old, p_status;
  end if;

  if p_status = '作業完了' then
    v_res := public.apply_spray_completion(p_id);
    v_usage := coalesce((v_res ->> 'usage_count')::integer, 0);
  end if;

  update public.spray_record
     set status = p_status,
         status_updated_at = now(),
         completed_at = case when p_status = '作業完了' then now() else completed_at end,
         completed_by = case when p_status = '作業完了' then auth.uid() else completed_by end
   where id = p_id;

  return jsonb_build_object(
    'status', p_status, 'previous', v_old, 'changed', true, 'usage_count', v_usage);
end $$;

comment on function public.set_spray_status(uuid, text) is
  '防除記録の状態を変更する。作業完了への遷移でのみ在庫減算・使用履歴生成を行う';

-- ---------------------------------------------------------------------
-- 4. 保存（ヘッダ＋明細）。状態も同時に保存する
-- ---------------------------------------------------------------------
create or replace function public.save_spray_record(p_header jsonb, p_details jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_id         uuid;
  v_record_no  text;
  v_date       date;
  v_total      numeric(12,2);
  v_detail     jsonb;
  v_item       record;
  v_count      integer := 0;
  v_used       numeric(12,3);
  v_dose       numeric(12,2);
  v_field      text;
  v_status     text;
  v_old_status text;
  v_usage      integer := 0;
  v_res        jsonb;
begin
  if p_header is null then
    raise exception '防除記録の内容がありません。';
  end if;

  v_date   := nullif(p_header ->> 'spray_date', '')::date;
  v_total  := nullif(p_header ->> 'total_spray_volume_l', '')::numeric;
  v_status := coalesce(nullif(btrim(p_header ->> 'status'), ''), '下書き');

  if v_status not in ('下書き', '承認待ち', '承認済', '作業完了') then
    raise exception '不明な状態です：%', v_status;
  end if;
  if v_date is null then
    raise exception '散布日を入力してください。';
  end if;
  if v_date > public.today_jst() then
    raise exception '散布日に未来の日付は指定できません。';
  end if;
  if v_total is null or v_total <= 0 then
    raise exception '散布液総量は0より大きい値を入力してください。';
  end if;
  if p_details is null or jsonb_typeof(p_details) <> 'array' or jsonb_array_length(p_details) = 0 then
    raise exception '薬剤を1つ以上指定してください。';
  end if;
  if jsonb_array_length(p_details) > 3 then
    raise exception '薬剤は3種類までです。';
  end if;

  v_field := concat_ws(' ', nullif(p_header ->> 'field_name', ''), nullif(p_header ->> 'house_name', ''));

  if nullif(p_header ->> 'id', '') is not null then
    v_id := (p_header ->> 'id')::uuid;

    select record_no, status into v_record_no, v_old_status
      from public.spray_record where id = v_id for update;

    if v_record_no is null then
      raise exception '編集対象の防除記録が見つかりません。';
    end if;
    if v_old_status = '作業完了' and v_status <> '作業完了' then
      raise exception '「作業完了」の防除記録は他の状態へ戻せません。';
    end if;

    update public.spray_record
       set spray_date  = v_date,
           field_name  = coalesce(p_header ->> 'field_name', ''),
           house_name  = coalesce(p_header ->> 'house_name', ''),
           worker      = coalesce(p_header ->> 'worker', ''),
           checker     = coalesce(p_header ->> 'checker', ''),
           total_spray_volume_l = v_total,
           remarks     = coalesce(p_header ->> 'remarks', ''),
           status      = v_status,
           status_updated_at = case when v_status is distinct from v_old_status then now() else status_updated_at end,
           completed_at = case when v_status = '作業完了' then coalesce(completed_at, now()) else completed_at end,
           completed_by = case when v_status = '作業完了' then coalesce(completed_by, auth.uid()) else completed_by end
     where id = v_id;
  else
    insert into public.spray_record
      (spray_date, field_name, house_name, worker, checker, total_spray_volume_l, remarks, status, status_updated_at)
    values (v_date,
            coalesce(p_header ->> 'field_name', ''),
            coalesce(p_header ->> 'house_name', ''),
            coalesce(p_header ->> 'worker', ''),
            coalesce(p_header ->> 'checker', ''),
            v_total,
            coalesce(p_header ->> 'remarks', ''),
            v_status,
            now())
    returning id, record_no into v_id, v_record_no;
  end if;

  delete from public.spray_record_details where spray_record_id = v_id;

  for v_detail in select * from jsonb_array_elements(p_details) loop
    v_count := v_count + 1;

    select m.id, m.product_name, m.lot_id
      into v_item
      from public.pesticide_master m
     where m.id = nullif(v_detail ->> 'pesticide_id', '')::uuid;

    if v_item.id is null then
      raise exception '%行目：使用薬剤を選択してください。', v_count;
    end if;

    if coalesce(nullif(v_detail ->> 'actual_dilution', '')::numeric, 0) <= 0 then
      raise exception '%行目（%）：実使用倍率は0より大きい値を入力してください。', v_count, v_item.product_name;
    end if;

    v_used := round(v_total / (v_detail ->> 'actual_dilution')::numeric, 3);
    v_dose := round(v_used * 1000, 2);

    insert into public.spray_record_details (
      spray_record_id, pesticide_id, lot_id, product_name,
      standard_dilution, actual_dilution, usage_count, chemical_type,
      used_weight, dose_ml, sort_order)
    values (
      v_id, v_item.id, v_item.lot_id, v_item.product_name,
      nullif(v_detail ->> 'standard_dilution', '')::numeric,
      (v_detail ->> 'actual_dilution')::numeric,
      coalesce(nullif(v_detail ->> 'usage_count', '')::integer, 1),
      coalesce(v_detail ->> 'chemical_type', ''),
      v_used, v_dose, v_count);
  end loop;

  if v_status = '作業完了' then
    v_res := public.apply_spray_completion(v_id);
    v_usage := coalesce((v_res ->> 'usage_count')::integer, 0);
    update public.spray_record set completed_at = coalesce(completed_at, now()) where id = v_id;
  else
    delete from public.pesticide_usage where spray_record_id = v_id;
  end if;

  return jsonb_build_object(
    'id', v_id,
    'record_no', v_record_no,
    'status', v_status,
    'usage_count', v_count,
    'stock_applied', v_status = '作業完了',
    'usage_rows', v_usage);
end $$;

comment on function public.save_spray_record(jsonb, jsonb) is
  '防除記録を保存する。状態が「作業完了」の時だけ在庫を減算し使用履歴を生成する';

-- ---------------------------------------------------------------------
-- 5. 削除（作業完了の記録は管理者のみ）
-- ---------------------------------------------------------------------
create or replace function public.delete_spray_record(p_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_no     text;
  v_status text;
begin
  select record_no, status into v_no, v_status
    from public.spray_record where id = p_id for update;

  if v_no is null then
    raise exception '削除対象の防除記録が見つかりません。';
  end if;

  if v_status = '作業完了' and not public.is_admin() then
    raise exception '「作業完了」の防除記録を削除できるのは管理者だけです。';
  end if;

  delete from public.spray_record where id = p_id;
  return jsonb_build_object('record_no', v_no, 'status', v_status);
end $$;

-- ---------------------------------------------------------------------
-- 6. 一覧ビュー（状態を追加。既存の列順は変えず末尾に追加）
-- ---------------------------------------------------------------------
create or replace view public.v_spray_record
with (security_invoker = on) as
select
  s.id, s.record_no, s.spray_date, s.field_name, s.house_name,
  s.worker, s.checker, s.total_spray_volume_l, s.remarks, s.created_at,
  (select count(*) from public.spray_record_details d where d.spray_record_id = s.id) as detail_count,
  (select coalesce(sum(d.used_weight), 0) from public.spray_record_details d
    where d.spray_record_id = s.id) as total_used_weight,
  (select string_agg(d.product_name, ' / ' order by d.sort_order)
     from public.spray_record_details d where d.spray_record_id = s.id) as product_names,
  s.status,
  s.status_updated_at,
  s.completed_at,
  (select count(*) from public.pesticide_usage u where u.spray_record_id = s.id) as usage_rows
from public.spray_record s;

comment on view public.v_spray_record is
  '防除記録一覧。status＝下書き/承認待ち/承認済/作業完了、usage_rows＝生成済み使用履歴の件数';

create or replace view public.v_spray_detail
with (security_invoker = on) as
select
  d.id, d.spray_record_id, d.pesticide_id, d.lot_id, d.product_name,
  d.standard_dilution, d.actual_dilution, d.usage_count, d.chemical_type,
  d.used_weight, d.dose_ml, d.sort_order,
  m.ingredient, m.expiry_date, m.current_weight,
  s.status as spray_status
from public.spray_record_details d
join public.pesticide_master m on m.id = d.pesticide_id
join public.spray_record s on s.id = d.spray_record_id;

-- ---------------------------------------------------------------------
-- 7. 権限
-- ---------------------------------------------------------------------
grant execute on function public.apply_spray_completion(uuid) to authenticated;
grant execute on function public.set_spray_status(uuid, text) to authenticated;
grant execute on function public.save_spray_record(jsonb, jsonb) to authenticated;
grant execute on function public.delete_spray_record(uuid) to authenticated;

revoke execute on function public.apply_spray_completion(uuid) from anon;
revoke execute on function public.set_spray_status(uuid, text) from anon;
revoke execute on function public.save_spray_record(jsonb, jsonb) from anon;
revoke execute on function public.delete_spray_record(uuid) from anon;

grant select on public.v_spray_record, public.v_spray_detail to authenticated;

-- ---------------------------------------------------------------------
-- 8. 検証（実行結果を目視確認）
-- ---------------------------------------------------------------------
select column_name, data_type, column_default, is_nullable
  from information_schema.columns
 where table_schema = 'public' and table_name = 'spray_record'
   and column_name in ('status', 'status_updated_at', 'completed_at', 'completed_by')
 order by column_name;

select status, count(*) as records
  from public.spray_record group by status order by 1;

select count(*) as completed_without_usage
  from public.spray_record s
 where s.status = '作業完了'
   and not exists (select 1 from public.pesticide_usage u where u.spray_record_id = s.id);

select count(*) as draft_with_usage
  from public.spray_record s
 where s.status <> '作業完了'
   and exists (select 1 from public.pesticide_usage u where u.spray_record_id = s.id);
