-- ============================================================================
-- v1.7.7 防除記録の状態管理・保存処理の緊急修正
--   ・状態（下書き／承認待ち／承認済／作業完了）を確実に保存・返却
--   ・未選択なら「作業完了」を自動設定
--   ・作業完了時は ①ヘッダ ②明細 ③使用履歴 ④在庫減算 ⑤使用台帳 を1トランザクションで実行
--   ・保存結果に 使用履歴件数・在庫更新件数・在庫の前後 を返す
-- DROP TABLE / TRUNCATE / DELETE は使用しません（既存データは保持）
-- 冪等：何度実行しても結果は同じ
-- ============================================================================
begin;

-- 1) 状態列の用意（既にあれば何もしない）
alter table public.spray_record add column if not exists status text;
alter table public.spray_record add column if not exists status_updated_at timestamptz;
alter table public.spray_record add column if not exists completed_at timestamptz;
alter table public.spray_record add column if not exists completed_by uuid;

-- 2) 不正・未設定の状態を「下書き」に補正（行は削除しない）
update public.spray_record
   set status = '下書き'
 where status is null
    or btrim(status) = ''
    or status not in ('下書き', '承認待ち', '承認済', '作業完了');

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
      check (status in ('下書き', '承認待ち', '承認済', '作業完了')) not valid;
  end if;
end $$;

create index if not exists idx_spray_status on public.spray_record (status, spray_date desc);
create index if not exists idx_usage_spray_record on public.pesticide_usage (spray_record_id);

-- 3) 在庫単位をそろえる共通ロジック
--    元Excelの数値をそのまま保持しているロット（source_unit が g/mL）は、
--    投入薬量も g/mL で計算する。kg/L のロットは従来どおり。
create or replace function public.usage_stock_qty(
  p_total_l numeric, p_dilution numeric, p_unit text)
returns numeric
language sql
immutable
as $$
  select round(p_total_l / nullif(p_dilution, 0)
               * case when coalesce(p_unit, '') in ('g', 'mL', 'ml', 'G') then 1000 else 1 end, 3)
$$;

comment on function public.usage_stock_qty(numeric, numeric, text) is
  '散布液総量÷実使用倍率を、そのロットの保存単位（g/mL は ×1000）で返す';

-- 4) 作業完了の適用（単位対応版・在庫の前後を返す）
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
  v_rows    integer := 0;
  v_changes jsonb := '[]'::jsonb;
  d         record;
  v_used    numeric(12,3);
  v_dose    numeric(12,2);
  v_stock   numeric(12,3);
  v_after   numeric(12,3);
  v_unit    text;
  v_before  numeric(12,3);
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

  -- ① 事前チェック（在庫を超える使用は保存しない）
  for d in
    select dd.*,
           coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), 'kg') as unit
      from public.spray_record_details dd
      join public.pesticide_master m on m.id = dd.pesticide_id
     where dd.spray_record_id = p_id
     order by dd.sort_order
  loop
    if coalesce(d.actual_dilution, 0) <= 0 then
      raise exception '%：実使用倍率を入力してください。', d.product_name;
    end if;
    v_used := public.usage_stock_qty(v_total, d.actual_dilution, d.unit);
    select m.current_weight into v_stock from public.pesticide_master m where m.id = d.pesticide_id;
    if v_stock is null then
      raise exception '%：対象の農薬（ロット）が見つかりません。', d.product_name;
    end if;
    if v_used > v_stock + 0.0005 then
      raise exception '%：投入薬量（% %）が現在庫（% %）を超えています。在庫量か実使用倍率を確認してください。',
        d.product_name, v_used, d.unit, v_stock, d.unit;
    end if;
  end loop;

  -- ② 使用履歴を作り直す（この記録の分だけ）
  delete from public.pesticide_usage where spray_record_id = p_id;

  for d in
    select dd.*,
           coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), 'kg') as unit
      from public.spray_record_details dd
      join public.pesticide_master m on m.id = dd.pesticide_id
     where dd.spray_record_id = p_id
     order by dd.sort_order
  loop
    v_used := public.usage_stock_qty(v_total, d.actual_dilution, d.unit);
    v_dose := round(v_total / d.actual_dilution * 1000, 2);  -- 表示は常に g/mL
    v_count := v_count + 1;

    update public.spray_record_details
       set used_weight = v_used,
           dose_ml     = v_dose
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

    -- ③ 在庫は trg_usage_recalc → recalc_pesticide_state が更新する。前後を記録
    select m.current_weight into v_after from public.pesticide_master m where m.id = d.pesticide_id;
    v_before := coalesce(v_after, 0) + v_used;
    v_changes := v_changes || jsonb_build_object(
      'pesticide_id', d.pesticide_id,
      'product_name', d.product_name,
      'lot_id', d.lot_id,
      'unit', d.unit,
      'before', round(v_before, 3),
      'after', round(coalesce(v_after, 0), 3),
      'used', v_used);
    v_rows := v_rows + 1;
  end loop;

  -- ④ 使用台帳（v_ledger）は使用履歴から自動的に反映される
  return jsonb_build_object(
    'usage_count', v_count,
    'stock_rows', v_rows,
    'ledger_rows', v_count,
    'stock_changes', v_changes);
end $$;

comment on function public.apply_spray_completion(uuid) is
  '防除記録を「作業完了」として適用。使用履歴生成・在庫減算・台帳反映を行い、在庫の前後を返す';

-- 5) 保存（ヘッダ＋明細＋状態）。未指定なら「作業完了」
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
  v_stock_rows integer := 0;
  v_changes    jsonb := '[]'::jsonb;
  v_res        jsonb;
begin
  if p_header is null then
    raise exception '防除記録の内容がありません。';
  end if;

  v_date   := nullif(p_header ->> 'spray_date', '')::date;
  v_total  := nullif(p_header ->> 'total_spray_volume_l', '')::numeric;
  -- 状態が未選択・空・null のときは「作業完了」を自動設定（v1.7.7）
  v_status := coalesce(nullif(btrim(coalesce(p_header ->> 'status', '')), ''), '作業完了');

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

  -- ② 明細はこの記録の分だけ作り直す（DELETE は明細の入れ替えのみ）
  delete from public.spray_record_details where spray_record_id = v_id;

  for v_detail in select * from jsonb_array_elements(p_details) loop
    v_count := v_count + 1;

    select m.id, m.product_name, m.lot_id,
           coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), 'kg') as unit
      into v_item
      from public.pesticide_master m
     where m.id = nullif(v_detail ->> 'pesticide_id', '')::uuid;

    if v_item.id is null then
      raise exception '%行目：使用薬剤を選択してください。', v_count;
    end if;

    if coalesce(nullif(v_detail ->> 'actual_dilution', '')::numeric, 0) <= 0 then
      raise exception '%行目（%）：実使用倍率は0より大きい値を入力してください。', v_count, v_item.product_name;
    end if;

    v_used := public.usage_stock_qty(v_total, (v_detail ->> 'actual_dilution')::numeric, v_item.unit);
    v_dose := round(v_total / (v_detail ->> 'actual_dilution')::numeric * 1000, 2);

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

  -- ③④⑤ 作業完了のときだけ 使用履歴→在庫→台帳 を反映
  if v_status = '作業完了' then
    v_res := public.apply_spray_completion(v_id);
    v_usage      := coalesce((v_res ->> 'usage_count')::integer, 0);
    v_stock_rows := coalesce((v_res ->> 'stock_rows')::integer, 0);
    v_changes    := coalesce(v_res -> 'stock_changes', '[]'::jsonb);
    update public.spray_record set completed_at = coalesce(completed_at, now()) where id = v_id;
  else
    delete from public.pesticide_usage where spray_record_id = v_id;
  end if;

  return jsonb_build_object(
    'id', v_id,
    'spray_record_id', v_id,
    'record_no', v_record_no,
    'status', v_status,
    'detail_count', v_count,
    'usage_rows', v_usage,
    'usage_count', v_usage,
    'stock_rows', v_stock_rows,
    'ledger_rows', v_usage,
    'stock_applied', v_status = '作業完了',
    'stock_changes', v_changes);
end $$;

comment on function public.save_spray_record(jsonb, jsonb) is
  'v1.7.7 防除記録を保存。状態未指定なら作業完了。作業完了時のみ使用履歴・在庫・台帳を更新し、結果を返す';

-- 6) 状態変更（作業完了への遷移で在庫反映）
create or replace function public.set_spray_status(p_id uuid, p_status text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_old   text;
  v_usage integer := 0;
  v_rows  integer := 0;
  v_res   jsonb;
  v_chg   jsonb := '[]'::jsonb;
begin
  if p_status not in ('下書き', '承認待ち', '承認済', '作業完了') then
    raise exception '不明な状態です：%', p_status;
  end if;

  select status into v_old from public.spray_record where id = p_id for update;

  if v_old is null then
    raise exception '防除記録が見つかりません。';
  end if;

  if v_old = p_status then
    return jsonb_build_object('status', v_old, 'previous', v_old, 'changed', false,
                              'usage_count', 0, 'stock_rows', 0, 'stock_changes', '[]'::jsonb);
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
    v_rows  := coalesce((v_res ->> 'stock_rows')::integer, 0);
    v_chg   := coalesce(v_res -> 'stock_changes', '[]'::jsonb);
  end if;

  update public.spray_record
     set status = p_status,
         status_updated_at = now(),
         completed_at = case when p_status = '作業完了' then now() else completed_at end,
         completed_by = case when p_status = '作業完了' then auth.uid() else completed_by end
   where id = p_id;

  return jsonb_build_object(
    'status', p_status, 'previous', v_old, 'changed', true,
    'usage_count', v_usage, 'stock_rows', v_rows, 'stock_changes', v_chg);
end $$;

-- 7) 一覧ビュー（列構成は現行のまま）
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

grant execute on function public.usage_stock_qty(numeric, numeric, text) to authenticated;
grant execute on function public.apply_spray_completion(uuid) to authenticated;
grant execute on function public.set_spray_status(uuid, text) to authenticated;
grant execute on function public.save_spray_record(jsonb, jsonb) to authenticated;
grant select on public.v_spray_record to authenticated;

commit;

-- ============================================================================
-- 8) 整合性確認（このまま実行して結果を確認）
-- ============================================================================
select 'spray_record' as table_name, count(*) as rows from public.spray_record
union all
select 'spray_record_details', count(*) from public.spray_record_details
union all
select 'pesticide_usage', count(*) from public.pesticide_usage;

-- 作業完了なのに使用履歴が無い記録（0件が正常）
select s.record_no, s.status
  from public.spray_record s
 where s.status = '作業完了'
   and not exists (select 1 from public.pesticide_usage u where u.spray_record_id = s.id);

-- 明細件数と使用履歴件数が一致しない記録（0件が正常）
select s.record_no, s.status,
       (select count(*) from public.spray_record_details d where d.spray_record_id = s.id) as detail_count,
       (select count(*) from public.pesticide_usage u where u.spray_record_id = s.id) as usage_count
  from public.spray_record s
 where (select count(*) from public.spray_record_details d where d.spray_record_id = s.id)
    <> (select count(*) from public.pesticide_usage u where u.spray_record_id = s.id);
