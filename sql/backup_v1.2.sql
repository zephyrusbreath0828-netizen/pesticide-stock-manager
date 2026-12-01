-- =====================================================================
-- 農薬在庫管理システム v1.2.0
-- 自動バックアップ・復旧機能
--
-- 既に v1.1.1 までのテーブルがある環境では、このファイルだけを
-- SQL Editor で実行すれば v1.2.0 になります（冪等）。
-- 新規構築の場合は database_schema.sql の末尾に同じ内容が含まれています。
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 利用者・設定（バックアップ対象）
-- ---------------------------------------------------------------------
create table if not exists public.app_users (
  id           uuid primary key default gen_random_uuid(),
  auth_id      uuid unique,
  email        text not null default '',
  display_name text not null default '',
  role         text not null default 'staff' check (role in ('admin', 'staff')),
  is_active    boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

comment on table public.app_users is '利用者と権限。role=admin のみバックアップの復元ができる';

create table if not exists public.app_settings (
  key        text primary key,
  value      jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

comment on table public.app_settings is 'システム設定（バックアップ対象）';

insert into public.app_settings (key, value)
values ('system', jsonb_build_object('version', '1.2.0', 'weight_unit', 'kg'))
on conflict (key) do nothing;

-- ---------------------------------------------------------------------
-- 2. バックアップ履歴・監査
-- ---------------------------------------------------------------------
create table if not exists public.backup_history (
  id               uuid primary key default gen_random_uuid(),
  backup_name      text not null unique,
  kind             text not null default 'auto'
                   check (kind in ('auto', 'daily', 'monthly', 'manual', 'pre_update')),
  trigger_type     text not null default 'manual',
  payload          jsonb not null,
  counts           jsonb not null default '{}'::jsonb,
  size_bytes       bigint not null default 0,
  note             text not null default '',
  created_at       timestamptz not null default now(),
  created_by       uuid null,
  created_by_email text not null default '',
  created_ip       text not null default 'unknown'
);

comment on table public.backup_history is 'バックアップ本体（JSON）。monthly 以外は最新100世代を保持';
comment on column public.backup_history.kind is 'auto=操作時 / daily=日次 / monthly=月次 / manual=手動 / pre_update=更新前';

create index if not exists idx_backup_created on public.backup_history (created_at desc);
create index if not exists idx_backup_kind    on public.backup_history (kind, created_at desc);

create table if not exists public.backup_audit_log (
  id              bigint generated always as identity primary key,
  action          text not null check (action in ('CREATE', 'DELETE', 'RESTORE', 'VERIFY', 'ROLLBACK')),
  backup_id       uuid null,
  backup_name     text not null default '',
  counts          jsonb not null default '{}'::jsonb,
  detail          jsonb not null default '{}'::jsonb,
  performed_by    uuid null,
  performed_email text not null default '',
  performed_ip    text not null default 'unknown',
  at              timestamptz not null default now()
);

comment on table public.backup_audit_log is 'バックアップ作成・削除・復元の監査ログ（日時・実施者・IP・名前・件数）';

create index if not exists idx_backup_audit_at on public.backup_audit_log (at desc);

-- ---------------------------------------------------------------------
-- 3. 補助関数
-- ---------------------------------------------------------------------
create or replace function public.actor_email()
returns text
language plpgsql
stable
as $$
declare
  v text;
begin
  begin
    v := coalesce(
      current_setting('request.jwt.claims', true)::jsonb ->> 'email',
      current_setting('request.jwt.claims', true)::jsonb -> 'user_metadata' ->> 'email',
      ''
    );
  exception when others then
    v := '';
  end;
  return coalesce(v, '');
end $$;

create or replace function public.client_ip()
returns text
language plpgsql
stable
as $$
declare
  v text;
begin
  begin
    v := current_setting('request.headers', true)::jsonb ->> 'x-forwarded-for';
  exception when others then
    v := null;
  end;
  if v is null or v = '' then
    begin
      v := host(inet_client_addr());
    exception when others then
      v := null;
    end;
  end if;
  return coalesce(split_part(v, ',', 1), 'unknown');
end $$;

-- 管理者判定：app_users に admin がいれば admin のみ。1人もいなければ全員可（初期導入時）
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.app_users u
     where u.auth_id = auth.uid() and u.role = 'admin' and u.is_active
  ) or (select count(*) from public.app_users) = 0
$$;

create or replace function public.current_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case when public.is_admin() then 'admin' else 'staff' end
$$;

-- 現在のデータ件数（復元前の比較用）
create or replace function public.data_counts()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'pesticide_master',      (select count(*) from public.pesticide_master),
    'pesticide_usage',       (select count(*) from public.pesticide_usage),
    'spray_record',          (select count(*) from public.spray_record),
    'spray_record_details',  (select count(*) from public.spray_record_details),
    'dilution_master',       (select count(*) from public.dilution_master),
    'app_users',             (select count(*) from public.app_users),
    'app_settings',          (select count(*) from public.app_settings)
  )
$$;

grant execute on function public.data_counts() to authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.current_role() to authenticated;

-- ---------------------------------------------------------------------
-- 4. バックアップの作成
-- ---------------------------------------------------------------------
create or replace function public.backup_payload()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'format', 'pesticide-stock-manager',
    'version', '1.2.0',
    'created_at', to_char(now() at time zone 'Asia/Tokyo', 'YYYY-MM-DD"T"HH24:MI:SS'),
    'counts', public.data_counts(),
    'tables', jsonb_build_object(
      'pesticide_master', coalesce((
        select jsonb_agg(to_jsonb(t) order by t.lot_id) from public.pesticide_master t), '[]'::jsonb),
      'pesticide_usage', coalesce((
        select jsonb_agg(to_jsonb(t) order by t.usage_date, t.created_at) from public.pesticide_usage t), '[]'::jsonb),
      'spray_record', coalesce((
        select jsonb_agg(to_jsonb(t) order by t.spray_date, t.record_no) from public.spray_record t), '[]'::jsonb),
      'spray_record_details', coalesce((
        select jsonb_agg(to_jsonb(t) order by t.created_at) from public.spray_record_details t), '[]'::jsonb),
      'dilution_master', coalesce((
        select jsonb_agg(to_jsonb(t) order by t.product_name) from public.dilution_master t), '[]'::jsonb),
      'app_users', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', u.id, 'auth_id', u.auth_id, 'email', u.email,
          'display_name', u.display_name, 'role', u.role,
          'is_active', u.is_active, 'created_at', u.created_at) order by u.created_at)
        from public.app_users u), '[]'::jsonb),
      'app_settings', coalesce((
        select jsonb_agg(jsonb_build_object('key', s.key, 'value', s.value, 'updated_at', s.updated_at)
                order by s.key) from public.app_settings s), '[]'::jsonb)
    )
  )
$$;

/**
 * バックアップを1件作成する。戻り値に id / 名前 / 件数 / 容量 を含む。
 */
create or replace function public.create_backup(
  p_trigger text default 'manual',
  p_kind    text default 'auto',
  p_note    text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_kind     text := coalesce(nullif(p_kind, ''), 'auto');
  v_trigger  text := coalesce(nullif(p_trigger, ''), 'manual');
  v_payload  jsonb;
  v_counts   jsonb;
  v_name     text;
  v_suffix   integer := 0;
  v_id       uuid;
  v_size     bigint;
  v_ts       timestamp := (now() at time zone 'Asia/Tokyo');
  v_deleted  integer := 0;
  r          record;
begin
  if v_kind not in ('auto', 'daily', 'monthly', 'manual', 'pre_update') then
    raise exception '不明なバックアップ種別です：%', v_kind;
  end if;

  v_payload := public.backup_payload();
  v_counts  := v_payload -> 'counts';
  v_size    := octet_length(v_payload::text);

  -- ファイル名（backup_YYYYMMDD_HHMMSS.json / daily_backup_YYYYMMDD.json / monthly_backup_YYYYMM.json）
  if v_kind = 'daily' then
    v_name := 'daily_backup_' || to_char(v_ts, 'YYYYMMDD') || '.json';
  elsif v_kind = 'monthly' then
    v_name := 'monthly_backup_' || to_char(v_ts, 'YYYYMM') || '.json';
  else
    v_name := 'backup_' || to_char(v_ts, 'YYYYMMDD_HH24MISS') || '.json';
  end if;

  -- 同名（同一秒）は連番を付けて重複を避ける
  while exists (select 1 from public.backup_history where backup_name = v_name) loop
    v_suffix := v_suffix + 1;
    v_name := regexp_replace(v_name, '(_[0-9]+)?\.json$', '') || '_' || v_suffix || '.json';
  end loop;

  insert into public.backup_history
    (backup_name, kind, trigger_type, payload, counts, size_bytes, note, created_by, created_by_email, created_ip)
  values
    (v_name, v_kind, v_trigger, v_payload, v_counts, v_size, coalesce(p_note, ''),
     auth.uid(), public.actor_email(), public.client_ip())
  returning id into v_id;

  insert into public.backup_audit_log
    (action, backup_id, backup_name, counts, detail, performed_by, performed_email, performed_ip)
  values
    ('CREATE', v_id, v_name, v_counts,
     jsonb_build_object('kind', v_kind, 'trigger', v_trigger, 'size_bytes', v_size),
     auth.uid(), public.actor_email(), public.client_ip());

  -- 世代管理：monthly 以外は最新100世代。超過分は削除日時をログに残してから削除する
  for r in
    select id, backup_name, counts
      from public.backup_history
     where kind <> 'monthly'
     order by created_at desc
    offset 100
  loop
    insert into public.backup_audit_log
      (action, backup_id, backup_name, counts, detail, performed_by, performed_email, performed_ip)
    values
      ('DELETE', r.id, r.backup_name, r.counts,
       jsonb_build_object('reason', '世代管理（100世代を超えたため削除）',
                          'deleted_at', to_char(now() at time zone 'Asia/Tokyo', 'YYYY-MM-DD"T"HH24:MI:SS')),
       auth.uid(), public.actor_email(), public.client_ip());
    delete from public.backup_history where id = r.id;
    v_deleted := v_deleted + 1;
  end loop;

  return jsonb_build_object(
    'id', v_id, 'name', v_name, 'kind', v_kind, 'trigger', v_trigger,
    'counts', v_counts, 'size_bytes', v_size, 'deleted', v_deleted,
    'created_at', to_char(v_ts, 'YYYY-MM-DD"T"HH24:MI:SS')
  );
end $$;

comment on function public.create_backup(text, text, text) is
  'バックアップを1件作成し、100世代を超えた古いものを削除（削除日時を監査ログに保存）';

grant execute on function public.create_backup(text, text, text) to authenticated;

-- 日次（毎日3時）・月次（毎月1日）の取りこぼしを防ぐフォールバック
create or replace function public.ensure_periodic_backup()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today  date := public.today_jst();
  v_result jsonb := '[]'::jsonb;
  v_daily  boolean;
begin
  -- 日次：当日3時以降で当日分が無ければ作成
  select exists (
    select 1 from public.backup_history
     where kind = 'daily' and backup_name = 'daily_backup_' || to_char(v_today, 'YYYYMMDD') || '.json'
  ) into v_daily;

  if not v_daily and (now() at time zone 'Asia/Tokyo')::time >= time '03:00' then
    v_result := v_result || jsonb_build_array(public.create_backup('schedule', 'daily', '日次バックアップ（自動）'));
  end if;

  -- 月次：毎月1日以降で当月分が無ければ作成
  if not exists (
    select 1 from public.backup_history
     where kind = 'monthly' and backup_name = 'monthly_backup_' || to_char(v_today, 'YYYYMM') || '.json'
  ) and extract(day from v_today) >= 1 then
    v_result := v_result || jsonb_build_array(public.create_backup('schedule', 'monthly', '月次バックアップ（自動）'));
  end if;

  return v_result;
end $$;

grant execute on function public.ensure_periodic_backup() to authenticated;

-- ---------------------------------------------------------------------
-- 5. 復元
-- ---------------------------------------------------------------------
create or replace function public.restore_backup_payload(
  p_payload jsonb,
  p_source  text default 'json',
  p_note    text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_counts_before jsonb;
  v_counts_after  jsonb;
  v_target        jsonb;
  v_tables        jsonb;
  v_master        integer := 0;
  v_usage         integer := 0;
  v_spray         integer := 0;
  v_detail        integer := 0;
  v_dilution      integer := 0;
  v_settings      integer := 0;
  v_users         integer := 0;
  v_id            uuid;
  r               record;
begin
  if not public.is_admin() then
    raise exception '復元は管理者のみ実行できます。' using errcode = '42501';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'バックアップの内容が正しくありません。';
  end if;

  v_tables := p_payload -> 'tables';
  if v_tables is null then
    raise exception 'バックアップ形式が違います（tables がありません）。';
  end if;

  if p_payload ->> 'format' is not null and p_payload ->> 'format' <> 'pesticide-stock-manager' then
    raise exception 'このシステムのバックアップではありません。';
  end if;

  v_counts_before := public.data_counts();
  v_target := coalesce(p_payload -> 'counts', '{}'::jsonb);

  -- 復元中は監査トリガー・在庫再計算トリガーを抑止（最後にまとめて再計算する）
  perform set_config('app.restoring', 'on', true);

  delete from public.pesticide_usage;
  delete from public.spray_record_details;
  delete from public.spray_record;
  delete from public.pesticide_master;
  delete from public.dilution_master;

  insert into public.pesticide_master
    (id, product_name, ingredient, storage_location, container_type, arrival_date, arrival_seq,
     lot_id, expiry_date, initial_weight, current_weight, status, created_at, updated_at, created_by, updated_by)
  select x.id, x.product_name, coalesce(x.ingredient, ''), coalesce(x.storage_location, ''),
         coalesce(x.container_type, ''), x.arrival_date, x.arrival_seq, x.lot_id, x.expiry_date,
         x.initial_weight, x.current_weight, x.status::public.pesticide_status,
         coalesce(x.created_at, now()), coalesce(x.updated_at, now()), x.created_by, x.updated_by
    from jsonb_to_recordset(coalesce(v_tables -> 'pesticide_master', '[]'::jsonb)) as x(
      id uuid, product_name text, ingredient text, storage_location text, container_type text,
      arrival_date date, arrival_seq integer, lot_id text, expiry_date date,
      initial_weight numeric, current_weight numeric, status text,
      created_at timestamptz, updated_at timestamptz, created_by uuid, updated_by uuid);
  get diagnostics v_master = row_count;

  insert into public.dilution_master
    (id, product_name, standard_dilution_min, standard_dilution_max, chemical_type, usage_timing, notes, created_at, updated_at)
  select x.id, x.product_name, x.standard_dilution_min, x.standard_dilution_max,
         coalesce(x.chemical_type, ''), coalesce(x.usage_timing, ''), coalesce(x.notes, ''),
         coalesce(x.created_at, now()), coalesce(x.updated_at, now())
    from jsonb_to_recordset(coalesce(v_tables -> 'dilution_master', '[]'::jsonb)) as x(
      id uuid, product_name text, standard_dilution_min numeric, standard_dilution_max numeric,
      chemical_type text, usage_timing text, notes text, created_at timestamptz, updated_at timestamptz);
  get diagnostics v_dilution = row_count;

  insert into public.spray_record
    (id, record_no, spray_date, field_name, house_name, worker, checker, total_spray_volume_l,
     remarks, created_at, created_by, updated_at, updated_by)
  select x.id, x.record_no, x.spray_date, coalesce(x.field_name, ''), coalesce(x.house_name, ''),
         coalesce(x.worker, ''), coalesce(x.checker, ''), x.total_spray_volume_l,
         coalesce(x.remarks, ''), coalesce(x.created_at, now()), x.created_by,
         coalesce(x.updated_at, now()), x.updated_by
    from jsonb_to_recordset(coalesce(v_tables -> 'spray_record', '[]'::jsonb)) as x(
      id uuid, record_no text, spray_date date, field_name text, house_name text, worker text,
      checker text, total_spray_volume_l numeric, remarks text,
      created_at timestamptz, created_by uuid, updated_at timestamptz, updated_by uuid);
  get diagnostics v_spray = row_count;

  insert into public.pesticide_usage
    (id, spray_record_id, pesticide_id, usage_date, field_name, worker, checker, lot_id, product_name,
     chemical_type, standard_dilution, actual_dilution, spray_volume_l, used_weight,
     stock_before, stock_after, usage_count, remarks, source, created_at, created_by)
  select x.id, x.spray_record_id, x.pesticide_id, x.usage_date, coalesce(x.field_name, ''),
         coalesce(x.worker, ''), coalesce(x.checker, ''), coalesce(x.lot_id, ''), coalesce(x.product_name, ''),
         coalesce(x.chemical_type, ''), x.standard_dilution, x.actual_dilution, x.spray_volume_l,
         coalesce(x.used_weight, 0), coalesce(x.stock_before, 0), coalesce(x.stock_after, 0),
         coalesce(x.usage_count, 1), coalesce(x.remarks, ''),
         coalesce(x.source, 'manual'), coalesce(x.created_at, now()), x.created_by
    from jsonb_to_recordset(coalesce(v_tables -> 'pesticide_usage', '[]'::jsonb)) as x(
      id uuid, spray_record_id uuid, pesticide_id uuid, usage_date date, field_name text, worker text,
      checker text, lot_id text, product_name text, chemical_type text,
      standard_dilution numeric, actual_dilution numeric, spray_volume_l numeric, used_weight numeric,
      stock_before numeric, stock_after numeric, usage_count integer, remarks text, source text,
      created_at timestamptz, created_by uuid);
  get diagnostics v_usage = row_count;

  insert into public.spray_record_details
    (id, spray_record_id, pesticide_id, lot_id, product_name, standard_dilution, actual_dilution,
     usage_count, chemical_type, used_weight, dose_ml, sort_order, created_at)
  select x.id, x.spray_record_id, x.pesticide_id, coalesce(x.lot_id, ''), coalesce(x.product_name, ''),
         x.standard_dilution, x.actual_dilution, coalesce(x.usage_count, 1),
         coalesce(x.chemical_type, ''), coalesce(x.used_weight, 0), coalesce(x.dose_ml, 0),
         coalesce(x.sort_order, 1), coalesce(x.created_at, now())
    from jsonb_to_recordset(coalesce(v_tables -> 'spray_record_details', '[]'::jsonb)) as x(
      id uuid, spray_record_id uuid, pesticide_id uuid, lot_id text, product_name text,
      standard_dilution numeric, actual_dilution numeric, usage_count integer, chemical_type text,
      used_weight numeric, dose_ml numeric, sort_order integer, created_at timestamptz);
  get diagnostics v_detail = row_count;

  -- 設定は完全復元
  delete from public.app_settings;
  insert into public.app_settings (key, value, updated_at)
  select x.key, coalesce(x.value, '{}'::jsonb), coalesce(x.updated_at, now())
    from jsonb_to_recordset(coalesce(v_tables -> 'app_settings', '[]'::jsonb)) as x(
      key text, value jsonb, updated_at timestamptz);
  get diagnostics v_settings = row_count;

  -- 利用者は追加のみ（現在ログイン中の管理者を消さないため削除しない）
  insert into public.app_users (id, auth_id, email, display_name, role, is_active, created_at)
  select x.id, x.auth_id, coalesce(x.email, ''), coalesce(x.display_name, ''),
         case when x.role = 'admin' then 'admin' else 'staff' end,
         coalesce(x.is_active, true), coalesce(x.created_at, now())
    from jsonb_to_recordset(coalesce(v_tables -> 'app_users', '[]'::jsonb)) as x(
      id uuid, auth_id uuid, email text, display_name text, role text,
      is_active boolean, created_at timestamptz)
  on conflict (id) do update
    set email = excluded.email, display_name = excluded.display_name,
        role = excluded.role, is_active = excluded.is_active;
  get diagnostics v_users = row_count;

  -- 復元後処理：在庫・使用量の再計算、防除記録の再集計
  perform public.recalculate_all();

  perform set_config('app.restoring', 'off', true);

  v_counts_after := public.data_counts();

  insert into public.backup_audit_log
    (action, backup_id, backup_name, counts, detail, performed_by, performed_email, performed_ip)
  values
    ('RESTORE', null, coalesce(p_payload ->> 'created_at', '') || ' / ' || p_source,
     v_counts_after,
     jsonb_build_object(
       'source', p_source,
       'note', coalesce(p_note, ''),
       'before', v_counts_before,
       'target', v_target,
       'after', v_counts_after,
       'restored_rows', jsonb_build_object(
         'pesticide_master', v_master, 'pesticide_usage', v_usage, 'spray_record', v_spray,
         'spray_record_details', v_detail, 'dilution_master', v_dilution,
         'app_settings', v_settings, 'app_users', v_users)),
     auth.uid(), public.actor_email(), public.client_ip());

  return jsonb_build_object(
    'ok', true, 'source', p_source,
    'counts_before', v_counts_before, 'counts_after', v_counts_after,
    'rows', jsonb_build_object(
      'pesticide_master', v_master, 'pesticide_usage', v_usage, 'spray_record', v_spray,
      'spray_record_details', v_detail, 'dilution_master', v_dilution,
      'app_settings', v_settings, 'app_users', v_users)
  );
end $$;

create or replace function public.restore_backup(p_backup_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payload jsonb;
  v_name    text;
begin
  if not public.is_admin() then
    raise exception '復元は管理者のみ実行できます。' using errcode = '42501';
  end if;

  select payload, backup_name into v_payload, v_name
    from public.backup_history where id = p_backup_id;

  if v_payload is null then
    raise exception '指定されたバックアップが見つかりません。';
  end if;

  return public.restore_backup_payload(v_payload, 'supabase:' || v_name, '');
end $$;

/** 前日（直近の daily）へ1クリック復元。daily が無ければ最新のバックアップを使う。 */
create or replace function public.restore_previous_day()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id   uuid;
  v_name text;
begin
  if not public.is_admin() then
    raise exception '復元は管理者のみ実行できます。' using errcode = '42501';
  end if;

  select id, backup_name into v_id, v_name
    from public.backup_history
   where kind = 'daily' and backup_name <> 'daily_backup_' || to_char(public.today_jst(), 'YYYYMMDD') || '.json'
   order by created_at desc
   limit 1;

  if v_id is null then
    select id, backup_name into v_id, v_name
      from public.backup_history order by created_at desc limit 1;
  end if;

  if v_id is null then
    raise exception '復元できるバックアップがありません。';
  end if;

  return public.restore_backup_payload(
    (select payload from public.backup_history where id = v_id),
    'previous_day:' || v_name, '障害時の復旧');
end $$;

/** 復元・更新後の再計算（在庫・使用量・防除記録の集計） */
create or replace function public.recalculate_all()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r     record;
  v_cnt integer := 0;
begin
  for r in select id from public.pesticide_master loop
    perform public.recalc_pesticide_state(r.id);
    v_cnt := v_cnt + 1;
  end loop;

  -- 使用履歴のないロットは入荷重量に戻す（差分の取りこぼし防止）
  update public.pesticide_master m
     set current_weight = m.initial_weight
   where not exists (select 1 from public.pesticide_usage u where u.pesticide_id = m.id)
     and m.current_weight <> m.initial_weight;

  -- 防除記録の明細と使用履歴の整合（明細の投入薬量を使用履歴から引き直す）
  update public.spray_record_details d
     set used_weight = s.used_weight,
         dose_ml     = round(s.used_weight * 1000, 2)
    from public.pesticide_usage s
   where s.spray_record_id = d.spray_record_id
     and s.pesticide_id = d.pesticide_id
     and (d.used_weight is distinct from s.used_weight);

  insert into public.app_settings (key, value, updated_at)
  values ('last_recalc', jsonb_build_object('at', to_char(now() at time zone 'Asia/Tokyo', 'YYYY-MM-DD"T"HH24:MI:SS'),
                                            'lots', v_cnt), now())
  on conflict (key) do update set value = excluded.value, updated_at = now();

  return jsonb_build_object('lots', v_cnt);
end $$;

grant execute on function public.restore_backup(uuid) to authenticated;
grant execute on function public.restore_previous_day() to authenticated;
grant execute on function public.restore_backup_payload(jsonb, text, text) to authenticated;
grant execute on function public.recalculate_all() to authenticated;

-- ---------------------------------------------------------------------
-- 6. システム更新の保護
-- ---------------------------------------------------------------------
/**
 * 更新前バックアップ。失敗すれば例外で戻るので、呼び出し側は更新を中止できる。
 */
create or replace function public.begin_system_update(p_version text default '', p_note text default '')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v jsonb;
begin
  if not public.is_admin() then
    raise exception 'システム更新は管理者のみ実行できます。' using errcode = '42501';
  end if;

  v := public.create_backup('pre_update', 'pre_update',
        coalesce(nullif(p_note, ''), 'システム更新前の自動バックアップ') ||
        case when coalesce(p_version, '') <> '' then '（v' || p_version || '）' else '' end);

  insert into public.app_settings (key, value, updated_at)
  values ('pending_update', jsonb_build_object(
            'version', coalesce(p_version, ''),
            'backup_id', v ->> 'id',
            'started_at', v ->> 'created_at'), now())
  on conflict (key) do update set value = excluded.value, updated_at = now();

  return v;
end $$;

/**
 * 更新後の件数検証。3項目（農薬・使用履歴・防除記録）が一致しなければ自動ロールバックする。
 */
create or replace function public.verify_after_update(p_backup_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_before jsonb;
  v_after  jsonb;
  v_name   text;
  v_match  boolean;
  v_diff   jsonb := '{}'::jsonb;
  k        text;
  v_rollback jsonb := null;
begin
  if not public.is_admin() then
    raise exception '更新後の検証は管理者のみ実行できます。' using errcode = '42501';
  end if;

  select counts, backup_name into v_before, v_name
    from public.backup_history where id = p_backup_id;

  if v_before is null then
    raise exception '更新前バックアップが見つかりません。';
  end if;

  v_after := public.data_counts();

  foreach k in array array['pesticide_master', 'pesticide_usage', 'spray_record'] loop
    if coalesce((v_before ->> k)::bigint, 0) <> coalesce((v_after ->> k)::bigint, 0) then
      v_diff := v_diff || jsonb_build_object(k, jsonb_build_object(
        'before', coalesce((v_before ->> k)::bigint, 0),
        'after',  coalesce((v_after ->> k)::bigint, 0)));
    end if;
  end loop;

  v_match := v_diff = '{}'::jsonb;

  if v_match then
    insert into public.backup_audit_log
      (action, backup_id, backup_name, counts, detail, performed_by, performed_email, performed_ip)
    values ('VERIFY', p_backup_id, v_name, v_after,
            jsonb_build_object('result', 'ok', 'before', v_before),
            auth.uid(), public.actor_email(), public.client_ip());

    delete from public.app_settings where key = 'pending_update';
  else
    v_rollback := public.restore_backup_payload(
      (select payload from public.backup_history where id = p_backup_id),
      'rollback:' || v_name, '件数不一致のため自動ロールバック');

    insert into public.backup_audit_log
      (action, backup_id, backup_name, counts, detail, performed_by, performed_email, performed_ip)
    values ('ROLLBACK', p_backup_id, v_name, public.data_counts(),
            jsonb_build_object('reason', '更新後の件数不一致', 'diff', v_diff),
            auth.uid(), public.actor_email(), public.client_ip());

    delete from public.app_settings where key = 'pending_update';
  end if;

  return jsonb_build_object(
    'ok', v_match, 'diff', v_diff, 'before', v_before, 'after', v_after,
    'rollback', v_rollback);
end $$;

grant execute on function public.begin_system_update(text, text) to authenticated;
grant execute on function public.verify_after_update(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 7. 一覧・状態ビュー
-- ---------------------------------------------------------------------
create or replace view public.v_backup_status
with (security_invoker = on) as
select
  (select count(*) from public.backup_history) as backup_count,
  (select count(*) from public.backup_history where kind = 'monthly') as monthly_count,
  (select coalesce(sum(size_bytes), 0) from public.backup_history) as total_size_bytes,
  (select max(created_at) from public.backup_history) as last_backup_at,
  (select backup_name from public.backup_history order by created_at desc limit 1) as last_backup_name,
  (select max(created_at) from public.backup_history where kind = 'daily') as last_daily_at,
  (select max(created_at) from public.backup_history where kind = 'pre_update') as last_pre_update_at,
  (select max(at) from public.backup_audit_log where action = 'RESTORE') as last_restore_at,
  (select counts from public.backup_audit_log where action = 'RESTORE' order by at desc limit 1) as last_restore_counts,
  (select count(*) from public.backup_audit_log where action in ('DELETE')) as deleted_count,
  (select max(at) from public.backup_audit_log where action = 'DELETE') as last_delete_at,
  (select value ->> 'at' from public.app_settings where key = 'last_recalc') as last_recalc_at,
  public.is_admin() as is_admin;

comment on view public.v_backup_status is 'ダッシュボード用：最終バックアップ・件数・容量・最終復元';

create or replace view public.v_backup_history
with (security_invoker = on) as
select
  id, backup_name, kind, trigger_type, counts, size_bytes, note,
  created_at, created_by_email, created_ip,
  coalesce((counts ->> 'pesticide_master')::bigint, 0) as master_count,
  coalesce((counts ->> 'pesticide_usage')::bigint, 0) as usage_count,
  coalesce((counts ->> 'spray_record')::bigint, 0) as spray_count
from public.backup_history;

-- ---------------------------------------------------------------------
-- 8. 監査トリガーの抑止（復元中は差分を記録しない）
-- ---------------------------------------------------------------------
create or replace function public.write_audit_log()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(current_setting('app.restoring', true), 'off') = 'on' then
    return null;
  end if;

  insert into public.pesticide_audit_log (table_name, record_id, action, changed_by, before_data, after_data)
  values (
    tg_table_name,
    case when tg_op = 'DELETE' then old.id else new.id end,
    tg_op,
    auth.uid(),
    case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) else null end,
    case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) else null end
  );
  return null;
end $$;

create or replace function public.trg_recalc_after_usage()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(current_setting('app.restoring', true), 'off') = 'on' then
    return null;
  end if;
  if pg_trigger_depth() > 1 then
    return null;
  end if;

  if tg_op = 'DELETE' then
    perform public.recalc_pesticide_state(old.pesticide_id);
    return old;
  end if;

  perform public.recalc_pesticide_state(new.pesticide_id);
  if tg_op = 'UPDATE' and new.pesticide_id is distinct from old.pesticide_id then
    perform public.recalc_pesticide_state(old.pesticide_id);
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------
-- 9. RLS と権限
-- ---------------------------------------------------------------------
alter table public.app_users          enable row level security;
alter table public.app_settings       enable row level security;
alter table public.backup_history     enable row level security;
alter table public.backup_audit_log   enable row level security;

do $$
begin
  drop policy if exists app_users_read on public.app_users;
  create policy app_users_read on public.app_users for select to authenticated using (true);
  drop policy if exists app_users_admin_write on public.app_users;
  create policy app_users_admin_write on public.app_users for all to authenticated
    using (public.is_admin()) with check (public.is_admin());

  drop policy if exists app_settings_all on public.app_settings;
  create policy app_settings_all on public.app_settings for all to authenticated
    using (true) with check (true);

  -- バックアップは参照のみ（作成・削除は関数経由。復元は管理者のみ）
  drop policy if exists backup_history_read on public.backup_history;
  create policy backup_history_read on public.backup_history for select to authenticated using (true);
  drop policy if exists backup_audit_read on public.backup_audit_log;
  create policy backup_audit_read on public.backup_audit_log for select to authenticated using (true);

  revoke all on public.app_users, public.app_settings, public.backup_history, public.backup_audit_log from anon;
  grant select on public.app_users, public.app_settings, public.backup_history, public.backup_audit_log to authenticated;
  grant insert, update, delete on public.app_settings to authenticated;
  grant insert, update, delete on public.app_users to authenticated;

  grant usage, select on all sequences in schema public to authenticated;
  grant select on public.v_backup_status, public.v_backup_history to authenticated;
end $$;

-- ---------------------------------------------------------------------
-- 10. 定期実行（pg_cron が使える場合のみ）
--     18:00 UTC = 03:00 JST / 毎月1日 18:00 UTC = 2日 03:00 JST を避け、1日 18:00 UTC に実行
-- ---------------------------------------------------------------------
do $$
begin
  begin
    create extension if not exists pg_cron;
  exception when others then
    raise notice 'pg_cron を有効化できませんでした（Supabase の Database → Extensions から有効化できます）';
  end;

  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      perform cron.unschedule('pesticide-daily-backup');
    exception when others then null;
    end;
    begin
      perform cron.unschedule('pesticide-monthly-backup');
    exception when others then null;
    end;

    perform cron.schedule('pesticide-daily-backup', '0 18 * * *',
      $cron$select public.create_backup('cron', 'daily', '日次バックアップ（03:00 JST）')$cron$);
    perform cron.schedule('pesticide-monthly-backup', '0 18 1 * *',
      $cron$select public.create_backup('cron', 'monthly', '月次バックアップ（毎月1日）')$cron$);

    raise notice 'pg_cron に日次・月次バックアップを登録しました';
  end if;
end $$;

-- =====================================================================
-- 完了
-- 管理者を指定する場合（初回のみ・メールアドレスを合わせて実行）:
--   insert into public.app_users (auth_id, email, display_name, role)
--   select id, email, '', 'admin' from auth.users where email = 'admin@example.com'
--   on conflict (auth_id) do update set role = 'admin';
-- =====================================================================
