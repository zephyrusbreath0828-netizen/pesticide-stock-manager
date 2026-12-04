-- =====================================================================
-- v1.7.4 防除記録に「対象作物」を追加（ハウス名入力の置き換え）
--   ・DROP TABLE / TRUNCATE / DELETE なし
--   ・既存の spray_record / house_name はそのまま残す（target_crop を追加するだけ）
--   ・何度実行しても同じ結果（冪等）
-- =====================================================================

-- 0) 実行前
select count(*) as spray_records_before from public.spray_record;

-- 1) 列の追加
alter table public.spray_record
  add column if not exists target_crop text not null default '';

comment on column public.spray_record.target_crop is
  '対象作物（アッケシソウ／いちご／きのこ／トマト）。旧 house_name はハウス名として残す。';

-- 2) 保存RPC：target_crop を書き込む（シグネチャは従来と同じ）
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
  v_crop       text;
begin
  if p_header is null then
    raise exception '防除記録の内容がありません。';
  end if;

  v_date   := nullif(p_header ->> 'spray_date', '')::date;
  v_total  := nullif(p_header ->> 'total_spray_volume_l', '')::numeric;
  v_status := coalesce(nullif(btrim(p_header ->> 'status'), ''), '下書き');
  v_crop   := coalesce(p_header ->> 'target_crop', '');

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

  v_field := concat_ws(' ', nullif(p_header ->> 'field_name', ''), nullif(v_crop, ''));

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
       set spray_date   = v_date,
           field_name   = coalesce(p_header ->> 'field_name', ''),
           target_crop  = v_crop,
           house_name   = coalesce(p_header ->> 'house_name', ''),
           worker       = coalesce(p_header ->> 'worker', ''),
           checker      = coalesce(p_header ->> 'checker', ''),
           total_spray_volume_l = v_total,
           remarks      = coalesce(p_header ->> 'remarks', ''),
           status       = v_status,
           status_updated_at = case when v_status is distinct from v_old_status then now() else status_updated_at end,
           completed_at = case when v_status = '作業完了' then coalesce(completed_at, now()) else completed_at end,
           completed_by = case when v_status = '作業完了' then coalesce(completed_by, auth.uid()) else completed_by end
     where id = v_id;
  else
    insert into public.spray_record
      (spray_date, field_name, target_crop, house_name, worker, checker,
       total_spray_volume_l, remarks, status, status_updated_at)
    values (v_date,
            coalesce(p_header ->> 'field_name', ''),
            v_crop,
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

-- 3) 一覧ビュー：末尾に target_crop を追加（既存の列順は変えない）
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
  (select count(*) from public.pesticide_usage u where u.spray_record_id = s.id) as usage_rows,
  s.target_crop
from public.spray_record s;

grant select on public.v_spray_record to authenticated;

notify pgrst, 'reload schema';

-- 4) 検証
select
  count(*) as spray_records_after,
  count(*) filter (where coalesce(target_crop, '') <> '') as with_crop
from public.spray_record;

select count(*) as view_rows,
       count(*) filter (where target_crop is null) as view_null_crop
  from public.v_spray_record;
