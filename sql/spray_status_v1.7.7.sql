-- ============================================================================
-- v1.7.7 防除記録の保存不具合（状態 undefined / 記録番号の重複 / 履歴・在庫・台帳が未反映）
--   1) 記録番号：当日の最大連番から発番（SR-YYYYMMDD-001, 002, …）。重複時は自動再採番
--   2) 状態：下書き／承認待ち／承認済／作業完了。未指定なら「作業完了」
--   3) 保存順序：①spray_record ②spray_record_details ③pesticide_usage ④在庫 ⑤台帳 ⑥メッセージ
--   4) 使用履歴は状態に関係なく必ず生成。在庫減算は「作業完了」のときだけ
-- DROP TABLE / TRUNCATE / 全件DELETE は使用しません（既存データは保持）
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

-- ---------------------------------------------------------------------------
-- 3) 記録番号の発番（v1.7.7 で修正）
--    旧実装は substring(record_no from 12) が '-001' を返し、-1 + 1 = 0 のため
--    常に「SR-YYYYMMDD-000」を発番 → 2件目で重複エラーになっていた。
-- ---------------------------------------------------------------------------
create or replace function public.next_spray_record_no(p_date date)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ymd text := to_char(p_date, 'YYYYMMDD');
  v_seq integer;
begin
  perform pg_advisory_xact_lock(hashtext('spray_record_no_' || v_ymd));

  select coalesce(max((regexp_match(record_no, '-([0-9]{3})$'))[1]::integer), 0) + 1
    into v_seq
    from public.spray_record
   where record_no like 'SR-' || v_ymd || '-%';

  if v_seq < 1 then v_seq := 1; end if;
  if v_seq > 999 then
    raise exception '同一日の防除記録が999件を超えました。';
  end if;

  return 'SR-' || v_ymd || '-' || lpad(v_seq::text, 3, '0');
end $$;

comment on function public.next_spray_record_no(date) is
  '当日の最大連番＋1で防除記録番号を発番する（SR-YYYYMMDD-NNN）';

-- トリガーも同じ関数を使う（他の挿入経路も 000 を発番しない）
create or replace function public.assign_record_no()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.record_no is not null and btrim(new.record_no) <> '' then
    return new;
  end if;
  new.record_no := public.next_spray_record_no(new.spray_date);
  if new.created_by is null then new.created_by := auth.uid(); end if;
  return new;
end $$;

drop trigger if exists trg_spray_assign_no on public.spray_record;
create trigger trg_spray_assign_no
  before insert on public.spray_record
  for each row execute function public.assign_record_no();

-- ---------------------------------------------------------------------------
-- 4) 在庫の再計算：在庫に効くのは「作業完了」の使用履歴だけ
--    （下書き・承認待ち・承認済の履歴は記録として残すが、在庫は動かさない）
-- ---------------------------------------------------------------------------
create or replace function public.recalc_pesticide_state(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_initial numeric(12,3);
  v_expiry  date;
  v_status  public.pesticide_status;
  v_product text;
  v_balance numeric(12,3);
  v_has     boolean := false;
  v_sum     numeric(12,3);
  r         record;
begin
  select initial_weight, expiry_date, status, product_name
    into v_initial, v_expiry, v_status, v_product
    from public.pesticide_master
   where id = p_id;

  if not found then
    return;
  end if;

  select coalesce(sum(u.used_weight), 0)
    into v_sum
    from public.pesticide_usage u
   where u.pesticide_id = p_id
     and (u.spray_record_id is null
          or exists (select 1 from public.spray_record s
                      where s.id = u.spray_record_id and s.status = '作業完了'));

  if v_initial - v_sum < -0.0005 then
    raise exception '在庫量が不足しています。% の残量（%）に対して使用量が超過しています。棚卸重量か投入薬量を確認してください。',
      v_product, round(v_initial - v_sum, 3)
      using errcode = '23514';
  end if;

  v_balance := v_initial;

  for r in
    select u.id, u.used_weight
      from public.pesticide_usage u
     where u.pesticide_id = p_id
       and (u.spray_record_id is null
            or exists (select 1 from public.spray_record s
                        where s.id = u.spray_record_id and s.status = '作業完了'))
     order by u.usage_date, u.created_at, u.id
  loop
    v_has := true;
    update public.pesticide_usage
       set stock_before = v_balance,
           stock_after  = v_balance - r.used_weight
     where id = r.id
       and (stock_before is distinct from v_balance
            or stock_after is distinct from (v_balance - r.used_weight));
    v_balance := v_balance - r.used_weight;
  end loop;

  if v_balance < 0 then
    v_balance := 0;
  end if;

  if v_status <> '廃棄' then
    if v_balance <= 0 then
      v_status := '使用済';
    elsif v_expiry < public.today_jst() then
      v_status := '期限切れ';
    elsif v_has then
      v_status := '使用中';
    else
      v_status := '未使用';
    end if;
  end if;

  update public.pesticide_master
     set current_weight = v_balance,
         status         = v_status,
         updated_at     = now()
   where id = p_id
     and (current_weight is distinct from v_balance or status is distinct from v_status);
end $$;

comment on function public.recalc_pesticide_state(uuid) is
  '使用履歴から在庫量・状態を作り直す。在庫に数えるのは「作業完了」の使用履歴のみ（v1.7.7）';

-- ---------------------------------------------------------------------------
-- 5) 投入薬量（保存単位に合わせる）
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 6) 使用履歴の生成（明細 → pesticide_usage）。何度呼んでも同じ結果
-- ---------------------------------------------------------------------------
create or replace function public.generate_spray_usage(p_id uuid)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_total numeric(12,2);
  v_date  date;
  v_field text;
  v_worker text;
  v_checker text;
  v_remarks text;
  d       record;
  v_used  numeric(12,3);
  v_dose  numeric(12,2);
  v_count integer := 0;
begin
  select s.total_spray_volume_l, s.spray_date,
         concat_ws(' ', nullif(s.field_name, ''), nullif(s.house_name, '')),
         s.worker, s.checker, s.remarks
    into v_total, v_date, v_field, v_worker, v_checker, v_remarks
    from public.spray_record s
   where s.id = p_id;

  if v_total is null then
    raise exception '防除記録が見つかりません。';
  end if;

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
    v_dose := round(v_total / d.actual_dilution * 1000, 2);
    v_count := v_count + 1;

    update public.spray_record_details
       set used_weight = v_used, dose_ml = v_dose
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

  return v_count;
end $$;

comment on function public.generate_spray_usage(uuid) is
  '防除記録の明細から使用履歴（pesticide_usage）を作り直す。状態に関係なく必ず生成する';

-- ---------------------------------------------------------------------------
-- 7) 作業完了の適用：使用履歴を確定 → 在庫減算（前後の値を返す）
-- ---------------------------------------------------------------------------
create or replace function public.apply_spray_completion(p_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_status  text;
  v_avail   numeric(12,3);
  v_used    numeric(12,3);
  v_rows    integer := 0;
  v_count   integer := 0;
  v_changes jsonb := '[]'::jsonb;
  r         record;
  v_before  numeric(12,3);
  v_after   numeric(12,3);
begin
  select s.status into v_status from public.spray_record s where s.id = p_id for update;
  if v_status is null then
    raise exception '防除記録が見つかりません。';
  end if;
  if v_status <> '作業完了' then
    raise exception '「作業完了」以外では在庫を更新できません（現在：%）。', v_status;
  end if;
  if not exists (select 1 from public.spray_record_details where spray_record_id = p_id) then
    raise exception '使用薬剤が登録されていません。薬剤を1つ以上入力してください。';
  end if;

  -- ① 事前チェック（この記録で既に使った分は戻して判定する）
  for r in
    select dd.pesticide_id,
           dd.product_name,
           coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), 'kg') as unit,
           public.usage_stock_qty(
             (select s.total_spray_volume_l from public.spray_record s where s.id = p_id),
             dd.actual_dilution, coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), 'kg')
           ) as need,
           m.current_weight
             + coalesce((select sum(u.used_weight) from public.pesticide_usage u
                          where u.spray_record_id = p_id and u.pesticide_id = dd.pesticide_id), 0) as avail
      from public.spray_record_details dd
      join public.pesticide_master m on m.id = dd.pesticide_id
     where dd.spray_record_id = p_id
     order by dd.sort_order
  loop
    if coalesce(r.need, -1) <= 0 then
      raise exception '%：実使用倍率を入力してください。', r.product_name;
    end if;
    if r.need > r.avail + 0.0005 then
      raise exception '%：投入薬量（% %）が現在庫（% %）を超えています。在庫量か実使用倍率を確認してください。',
        r.product_name, r.need, r.unit, r.avail, r.unit;
    end if;
  end loop;

  -- ② 使用履歴を確定
  v_count := public.generate_spray_usage(p_id);

  -- ③ 在庫を再計算し、前後の値を返す
  for r in
    select u.pesticide_id,
           min(u.product_name) as product_name,
           min(u.lot_id) as lot_id,
           coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), 'kg') as unit,
           sum(u.used_weight) as used_sum
      from public.pesticide_usage u
      join public.pesticide_master m on m.id = u.pesticide_id
     where u.spray_record_id = p_id
     group by u.pesticide_id, m.source_unit, m.container_unit
     order by min(u.product_name)
  loop
    perform public.recalc_pesticide_state(r.pesticide_id);
    select current_weight into v_after from public.pesticide_master where id = r.pesticide_id;
    v_before := coalesce(v_after, 0) + coalesce(r.used_sum, 0);
    v_changes := v_changes || jsonb_build_object(
      'pesticide_id', r.pesticide_id,
      'product_name', r.product_name,
      'lot_id', r.lot_id,
      'unit', r.unit,
      'before', round(v_before, 3),
      'after', round(coalesce(v_after, 0), 3),
      'used', round(coalesce(r.used_sum, 0), 3));
    v_rows := v_rows + 1;
  end loop;

  return jsonb_build_object(
    'usage_count', v_count,
    'stock_rows', v_rows,
    'ledger_rows', v_count,
    'stock_changes', v_changes);
end $$;

comment on function public.apply_spray_completion(uuid) is
  '作業完了の防除記録に使用履歴を確定し、在庫を減算する。在庫の前後を返す';

-- ---------------------------------------------------------------------------
-- 8) 保存（①ヘッダ ②明細 ③使用履歴 ④在庫 ⑤台帳）。状態未指定なら作業完了
-- ---------------------------------------------------------------------------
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
  v_try        integer := 0;
begin
  if p_header is null then
    raise exception '防除記録の内容がありません。';
  end if;

  v_date   := nullif(p_header ->> 'spray_date', '')::date;
  v_total  := nullif(p_header ->> 'total_spray_volume_l', '')::numeric;
  -- 状態が未選択・空・null のときは「作業完了」を自動設定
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
    -- ① ヘッダ（記録番号は当日の最大連番＋1。重複したら自動で採り直す）
    loop
      v_try := v_try + 1;
      v_record_no := public.next_spray_record_no(v_date);
      begin
        insert into public.spray_record
          (record_no, spray_date, field_name, house_name, worker, checker,
           total_spray_volume_l, remarks, status, status_updated_at)
        values (v_record_no, v_date,
                coalesce(p_header ->> 'field_name', ''),
                coalesce(p_header ->> 'house_name', ''),
                coalesce(p_header ->> 'worker', ''),
                coalesce(p_header ->> 'checker', ''),
                v_total,
                coalesce(p_header ->> 'remarks', ''),
                v_status,
                now())
        returning id into v_id;
        exit;
      exception when unique_violation then
        if v_try >= 8 then
          raise exception '記録番号の採番に失敗しました（自動再採番 8回）。管理者に連絡してください。';
        end if;
        v_id := null;
      end;
    end loop;
  end if;

  -- ② 明細（この記録の分だけ入れ替える）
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

  -- ③使用履歴 → ④在庫 → ⑤台帳（作業完了のときだけ在庫を減算）
  if v_status = '作業完了' then
    v_res := public.apply_spray_completion(v_id);
    v_usage      := coalesce((v_res ->> 'usage_count')::integer, 0);
    v_stock_rows := coalesce((v_res ->> 'stock_rows')::integer, 0);
    v_changes    := coalesce(v_res -> 'stock_changes', '[]'::jsonb);
    update public.spray_record set completed_at = coalesce(completed_at, now()) where id = v_id;
  else
    v_usage := public.generate_spray_usage(v_id);
  end if;

  -- ⑥ 完了メッセージ用の結果
  return jsonb_build_object(
    'saved_rows', 1,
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
  'v1.7.7 防除記録を保存。①ヘッダ ②明細 ③使用履歴 ④在庫 ⑤台帳 の順に実行し結果を返す';

-- ---------------------------------------------------------------------------
-- 9) 状態変更（作業完了にした時点で在庫を減算）
-- ---------------------------------------------------------------------------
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

  -- 状態を先に更新してから在庫を再計算（recalc は作業完了の履歴だけ数える）
  update public.spray_record
     set status = p_status,
         status_updated_at = now(),
         completed_at = case when p_status = '作業完了' then now() else completed_at end,
         completed_by = case when p_status = '作業完了' then auth.uid() else completed_by end
   where id = p_id;

  if p_status = '作業完了' then
    v_res := public.apply_spray_completion(p_id);
    v_usage := coalesce((v_res ->> 'usage_count')::integer, 0);
    v_rows  := coalesce((v_res ->> 'stock_rows')::integer, 0);
    v_chg   := coalesce(v_res -> 'stock_changes', '[]'::jsonb);
  end if;

  return jsonb_build_object(
    'status', p_status, 'previous', v_old, 'changed', true,
    'usage_count', v_usage, 'stock_rows', v_rows, 'stock_changes', v_chg);
end $$;

-- ---------------------------------------------------------------------------
-- 10) 一覧ビュー（列構成は現行のまま）
-- ---------------------------------------------------------------------------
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

grant execute on function public.next_spray_record_no(date) to authenticated;
grant execute on function public.usage_stock_qty(numeric, numeric, text) to authenticated;
grant execute on function public.generate_spray_usage(uuid) to authenticated;
grant execute on function public.apply_spray_completion(uuid) to authenticated;
grant execute on function public.set_spray_status(uuid, text) to authenticated;
grant execute on function public.save_spray_record(jsonb, jsonb) to authenticated;
grant select on public.v_spray_record to authenticated;

commit;

-- ============================================================================
-- 確認SQL（このまま実行して結果を確認）
-- ============================================================================
select 'spray_record' as table_name, count(*) as rows from public.spray_record
union all select 'spray_record_details', count(*) from public.spray_record_details
union all select 'pesticide_usage', count(*) from public.pesticide_usage;

-- 記録番号の重複・000番（0件が正常）
select record_no, count(*) as dup
  from public.spray_record
 group by record_no
having count(*) > 1
    or record_no like '%-000';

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

-- ============================================================================
-- v1.7.7 追加：使用履歴の生成保証・既存記録の遡及生成・確認用
--   （防除記録はあるのに pesticide_usage が0件、という状態を修復する）
-- ============================================================================
begin;

-- 11) 指定した防除記録の使用履歴を「必ずある」状態にする（冪等）
create or replace function public.ensure_spray_usage(p_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_status text;
  v_detail integer;
  v_have   integer;
  v_made   integer := 0;
  v_rows   integer := 0;
  v_chg    jsonb := '[]'::jsonb;
  v_res    jsonb;
begin
  select s.status into v_status from public.spray_record s where s.id = p_id;
  if v_status is null then
    raise exception '防除記録が見つかりません。';
  end if;

  select count(*) into v_detail from public.spray_record_details where spray_record_id = p_id;
  select count(*) into v_have   from public.pesticide_usage   where spray_record_id = p_id;

  if v_detail = 0 then
    return jsonb_build_object('status', v_status, 'detail_count', 0,
                              'usage_count', v_have, 'created', 0,
                              'stock_rows', 0, 'stock_changes', '[]'::jsonb);
  end if;

  if v_have = 0 then
    v_made := public.generate_spray_usage(p_id);
  end if;

  -- 作業完了なら在庫を再計算（在庫に数えるのは作業完了の履歴だけ）
  if v_status = '作業完了' then
    v_res := public.apply_spray_completion(p_id);
    v_rows := coalesce((v_res ->> 'stock_rows')::integer, 0);
    v_chg  := coalesce(v_res -> 'stock_changes', '[]'::jsonb);
  end if;

  select count(*) into v_have from public.pesticide_usage where spray_record_id = p_id;

  return jsonb_build_object(
    'status', v_status,
    'detail_count', v_detail,
    'usage_count', v_have,
    'created', v_made,
    'stock_rows', v_rows,
    'stock_changes', v_chg);
end $$;

comment on function public.ensure_spray_usage(uuid) is
  '防除記録の使用履歴が無ければ生成する（冪等）。作業完了なら在庫も再計算する';

-- 12) 既存の防除記録をまとめて修復（履歴が0件の記録だけを対象。既存データは消さない）
create or replace function public.backfill_spray_usage()
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_target  integer := 0;
  v_made    integer := 0;
  v_records jsonb := '[]'::jsonb;
  r         record;
  v_n       integer;
begin
  for r in
    select s.id, s.record_no, s.status,
           (select count(*) from public.spray_record_details d where d.spray_record_id = s.id) as detail_count
      from public.spray_record s
     where (select count(*) from public.spray_record_details d where d.spray_record_id = s.id) > 0
       and not exists (select 1 from public.pesticide_usage u where u.spray_record_id = s.id)
     order by s.spray_date, s.record_no
  loop
    v_target := v_target + 1;
    v_n := public.generate_spray_usage(r.id);
    v_made := v_made + v_n;
    if r.status = '作業完了' then
      perform public.apply_spray_completion(r.id);
    end if;
    v_records := v_records || jsonb_build_object('record_no', r.record_no, 'status', r.status, 'created', v_n);
  end loop;

  return jsonb_build_object('target_records', v_target, 'created_rows', v_made, 'records', v_records);
end $$;

comment on function public.backfill_spray_usage() is
  '使用履歴が0件の既存防除記録に、明細から使用履歴を生成する（削除はしない）';

-- 13) 確認用（アプリの保存結果にも表示する）
create or replace function public.spray_sync_check()
returns jsonb
language sql
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'spray_record',          (select count(*) from public.spray_record),
    'spray_record_details',  (select count(*) from public.spray_record_details),
    'pesticide_usage',       (select count(*) from public.pesticide_usage),
    'missing_usage',         (select count(*) from public.spray_record s
                               where (select count(*) from public.spray_record_details d where d.spray_record_id = s.id) > 0
                                 and not exists (select 1 from public.pesticide_usage u where u.spray_record_id = s.id)),
    'status_counts',         (select coalesce(jsonb_object_agg(t.status, t.n), '{}'::jsonb)
                                from (select coalesce(status, '未設定') as status, count(*) n
                                        from public.spray_record group by 1) t));
$$;

grant execute on function public.ensure_spray_usage(uuid) to authenticated;
grant execute on function public.backfill_spray_usage() to authenticated;
grant execute on function public.spray_sync_check() to authenticated;

commit;

-- ============================================================================
-- 14) 既存記録の修復（この2行を実行するだけで、履歴0件の記録に履歴が作られる）
-- ============================================================================
select public.backfill_spray_usage();

-- 修復後の件数（3テーブル）
select 'spray_record' as table_name, count(*) as rows from public.spray_record
union all select 'spray_record_details', count(*) from public.spray_record_details
union all select 'pesticide_usage', count(*) from public.pesticide_usage;

-- 履歴が作られた記録の内訳
select s.record_no, s.status,
       (select count(*) from public.spray_record_details d where d.spray_record_id = s.id) as details,
       (select count(*) from public.pesticide_usage u where u.spray_record_id = s.id) as usage
  from public.spray_record s
 order by s.record_no;
