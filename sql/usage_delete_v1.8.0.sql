-- ============================================================================
-- v1.8.0 使用履歴・防除記録の削除（管理者パスワード認証・在庫復元・監査ログ）
--   ・パスワードは bcrypt ハッシュのみ保存（平文は保存しない）
--   ・削除は is_admin() かつ パスワード一致のときだけ
--   ・削除した使用量は在庫（current_weight）へ戻す（使用履歴から再計算）
--   ・記録内容／日時／実施者／削除レコード／復元在庫量／IP を監査ログに残す
-- DROP TABLE / TRUNCATE なし（既存データ保持）
-- ============================================================================
begin;

create extension if not exists pgcrypto;

-- 1) 監査ログ（追記のみ）
create table if not exists public.usage_delete_log (
  id              bigint generated always as identity primary key,
  kind            text not null,                     -- 'spray_record' / 'usage'
  target_id       uuid not null,
  record_no       text not null default '',
  product_name    text not null default '',
  lot_id          text not null default '',
  deleted_usage   integer not null default 0,
  deleted_details integer not null default 0,
  restored        jsonb   not null default '[]'::jsonb,
  detail          jsonb   not null default '{}'::jsonb,
  performed_by    uuid null,
  performed_email text not null default '',
  performed_ip    text not null default '',
  performed_at    timestamptz not null default now()
);

create index if not exists idx_del_log_at on public.usage_delete_log (performed_at desc);

alter table public.usage_delete_log enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies
                  where schemaname='public' and tablename='usage_delete_log'
                    and policyname='usage_delete_log_read') then
    create policy usage_delete_log_read on public.usage_delete_log
      for select to authenticated using (true);
  end if;
end $$;

comment on table public.usage_delete_log is
  '削除監査ログ（防除記録・使用履歴の削除、復元在庫量、実施者、IP）。追記のみ';

-- 実施者メール（auth.jwt が無い環境でも落ちない）
create or replace function public.actor_email()
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  return public.actor_email();
exception when others then
  return '';
end $$;

-- 2) 管理者パスワード（ハッシュ保存）
create or replace function public.admin_password_status()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'configured', coalesce((value ->> 'password_hash') is not null, false),
    'updated_at', value ->> 'updated_at')
    from public.app_settings where key = 'admin_security';
$$;

create or replace function public.verify_admin_password(p_password text)
returns boolean
language sql
security definer
set search_path = public
as $$
  select coalesce(
    (select value ->> 'password_hash' is not null
        and (value ->> 'password_hash') = crypt(coalesce(p_password, ''), value ->> 'password_hash')
       from public.app_settings where key = 'admin_security'), false);
$$;

create or replace function public.set_admin_password(p_current text, p_next text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hash text;
begin
  if not public.is_admin() then
    raise exception '管理者のみ設定できます。';
  end if;
  if p_next is null or length(btrim(p_next)) < 8 then
    raise exception 'パスワードは8文字以上にしてください。';
  end if;

  select value ->> 'password_hash' into v_hash
    from public.app_settings where key = 'admin_security';

  if v_hash is not null and not public.verify_admin_password(p_current) then
    raise exception '現在の管理者パスワードが違います。';
  end if;

  insert into public.app_settings (key, value, updated_at)
  values ('admin_security',
          jsonb_build_object(
            'password_hash', crypt(p_next, gen_salt('bf', 10)),
            'updated_at', to_char(now() at time zone 'Asia/Tokyo', 'YYYY-MM-DD"T"HH24:MI:SS'),
            'updated_by', public.actor_email()),
          now())
  on conflict (key) do update
     set value = excluded.value, updated_at = now();

  return jsonb_build_object('configured', true, 'updated', true);
end $$;

-- 3) 削除（防除記録まるごと：明細・使用履歴・在庫復元・監査）
create or replace function public.delete_spray_record_admin(
  p_id uuid, p_password text, p_ip text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_no      text;
  v_usage   integer;
  v_details integer;
  v_rest    jsonb := '[]'::jsonb;
  v_log_id  bigint;
  v_ip      text;
  v_email   text;
  r         record;
  v_before  numeric(12,3);
  v_after   numeric(12,3);
begin
  if not public.is_admin() then
    raise exception '削除はシステム管理者のみ実行できます。';
  end if;
  if not public.verify_admin_password(p_password) then
    raise exception '管理者パスワードが違います。';
  end if;

  select record_no into v_no from public.spray_record where id = p_id for update;
  if v_no is null then
    raise exception '削除対象の防除記録が見つかりません。';
  end if;

  select count(*) into v_details from public.spray_record_details where spray_record_id = p_id;
  select count(*) into v_usage   from public.pesticide_usage   where spray_record_id = p_id;

  -- 削除前の在庫を控える
  for r in
    select m.id, m.product_name, m.lot_id, m.current_weight,
           coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), '') as unit,
           coalesce(sum(u.used_weight), 0) as used
      from public.pesticide_usage u
      join public.pesticide_master m on m.id = u.pesticide_id
     where u.spray_record_id = p_id
     group by m.id, m.product_name, m.lot_id, m.current_weight, m.source_unit, m.container_unit
  loop
    v_before := coalesce(r.current_weight, 0);
    delete from public.pesticide_usage where spray_record_id = p_id and pesticide_id = r.id;
    -- 使用履歴の削除トリガーで在庫が再計算される（＝使用量が戻る）
    perform public.recalc_pesticide_state(r.id);
    select current_weight into v_after from public.pesticide_master where id = r.id;
    v_rest := v_rest || jsonb_build_object(
      'product_name', r.product_name, 'lot_id', r.lot_id,
      'unit', r.unit, 'before', round(v_before, 3),
      'after', round(coalesce(v_after, 0), 3),
      'restored', round(coalesce(v_after, 0) - v_before, 3));
  end loop;

  v_ip := coalesce(nullif(btrim(coalesce(p_ip, '')), ''), nullif(inet_client_addr()::text, ''), '不明');
  v_email := public.actor_email();

  delete from public.spray_record where id = p_id;

  insert into public.usage_delete_log
    (kind, target_id, record_no, deleted_usage, deleted_details, restored, detail,
     performed_by, performed_email, performed_ip)
  values ('spray_record', p_id, v_no, v_usage, v_details, v_rest,
          jsonb_build_object('note', '防除記録の削除（明細・使用履歴を含む）'),
          auth.uid(), v_email, v_ip)
  returning id into v_log_id;

  return jsonb_build_object(
    'kind', 'spray_record',
    'record_no', v_no,
    'deleted_records', 1,
    'deleted_usage', v_usage,
    'deleted_details', v_details,
    'restored', v_rest,
    'recalc_rows', jsonb_array_length(v_rest),
    'audit_log_id', v_log_id,
    'ip', v_ip);
end $$;

-- 4) 削除（使用履歴1件）
create or replace function public.delete_usage_admin(
  p_id uuid, p_password text, p_ip text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rec      record;
  v_before   numeric(12,3);
  v_after    numeric(12,3);
  v_rest     jsonb;
  v_log_id   bigint;
  v_ip       text;
  v_detail   integer := 0;
begin
  if not public.is_admin() then
    raise exception '削除はシステム管理者のみ実行できます。';
  end if;
  if not public.verify_admin_password(p_password) then
    raise exception '管理者パスワードが違います。';
  end if;

  select u.*, m.product_name as m_name, m.lot_id as m_lot, m.current_weight,
         coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), '') as unit,
         s.record_no
    into v_rec
    from public.pesticide_usage u
    left join public.pesticide_master m on m.id = u.pesticide_id
    left join public.spray_record s on s.id = u.spray_record_id
   where u.id = p_id
     for update of u;

  if v_rec.id is null then
    raise exception '削除対象の使用履歴が見つかりません。';
  end if;

  v_before := coalesce(v_rec.current_weight, 0);

  delete from public.pesticide_usage where id = p_id;
  perform public.recalc_pesticide_state(v_rec.pesticide_id);

  select current_weight into v_after from public.pesticide_master where id = v_rec.pesticide_id;

  v_rest := jsonb_build_array(jsonb_build_object(
    'product_name', coalesce(v_rec.m_name, v_rec.product_name),
    'lot_id', coalesce(v_rec.m_lot, v_rec.lot_id),
    'unit', v_rec.unit,
    'before', round(v_before, 3),
    'after', round(coalesce(v_after, 0), 3),
    'restored', round(coalesce(v_after, 0) - v_before, 3)));

  if v_rec.spray_record_id is not null then
    select count(*) into v_detail
      from public.spray_record_details
     where spray_record_id = v_rec.spray_record_id and pesticide_id = v_rec.pesticide_id;
  end if;

  v_ip := coalesce(nullif(btrim(coalesce(p_ip, '')), ''), nullif(inet_client_addr()::text, ''), '不明');

  insert into public.usage_delete_log
    (kind, target_id, record_no, product_name, lot_id, deleted_usage, deleted_details,
     restored, detail, performed_by, performed_email, performed_ip)
  values ('usage', p_id, coalesce(v_rec.record_no, ''), coalesce(v_rec.m_name, v_rec.product_name),
          coalesce(v_rec.m_lot, v_rec.lot_id), 1, v_detail, v_rest,
          jsonb_build_object('used_weight', v_rec.used_weight,
                             'usage_date', v_rec.usage_date,
                             'source', v_rec.source),
          auth.uid(), public.actor_email(), v_ip)
  returning id into v_log_id;

  return jsonb_build_object(
    'kind', 'usage',
    'record_no', coalesce(v_rec.record_no, ''),
    'deleted_records', 0,
    'deleted_usage', 1,
    'deleted_details', 0,
    'restored', v_rest,
    'recalc_rows', 1,
    'audit_log_id', v_log_id,
    'ip', v_ip);
end $$;

-- 5) 削除監査ログの取得（画面表示用）
create or replace function public.fetch_delete_log(p_limit integer default 20)
returns jsonb
language sql
security invoker
set search_path = public
as $$
  select coalesce(jsonb_agg(t order by t.performed_at desc), '[]'::jsonb)
    from (select id, kind, record_no, product_name, lot_id,
                 deleted_usage, deleted_details, restored,
                 performed_email, performed_ip, performed_at
            from public.usage_delete_log
           order by performed_at desc
           limit greatest(1, least(coalesce(p_limit, 20), 200))) t;
$$;

grant execute on function public.actor_email() to authenticated;
grant execute on function public.admin_password_status() to authenticated;
grant execute on function public.verify_admin_password(text) to authenticated;
grant execute on function public.set_admin_password(text, text) to authenticated;
grant execute on function public.delete_spray_record_admin(uuid, text, text) to authenticated;
grant execute on function public.delete_usage_admin(uuid, text, text) to authenticated;
grant execute on function public.fetch_delete_log(integer) to authenticated;
grant select on public.usage_delete_log to authenticated;

revoke execute on function public.delete_spray_record_admin(uuid, text, text) from anon;
revoke execute on function public.delete_usage_admin(uuid, text, text) from anon;
revoke execute on function public.set_admin_password(text, text) from anon;

commit;

-- ============================================================================
-- 6) 確認
-- ============================================================================
select 'spray_record' as table_name, count(*) as rows from public.spray_record
union all select 'spray_record_details', count(*) from public.spray_record_details
union all select 'pesticide_usage', count(*) from public.pesticide_usage;

select public.admin_password_status() as admin_password;
select coalesce(jsonb_array_length(public.fetch_delete_log(5)), 0) as delete_log_rows;
