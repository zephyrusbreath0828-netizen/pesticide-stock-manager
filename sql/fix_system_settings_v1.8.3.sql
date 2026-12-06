-- ============================================================================
-- v1.8.3 管理者パスワード（システム設定）（システム設定）＋ 使用履歴・防除記録の削除
--   ・初期管理者パスワードは tom（未登録のときだけ自動登録）
--   ・保存先 app_settings / key = 'admin_password_hash' / value = bcrypt ハッシュ
--   ・平文は保存しない（pgcrypto crypt + gen_salt('bf',10)）
--   ・削除は is_admin() かつ パスワード一致のときだけ
--   ・削除順 ① pesticide_usage ② spray_record_details ③ spray_record
--            ④ current_weight 復元 ⑤ 監査ログ
--   ・監査ログ：日時／実施者／対象使用履歴ID／防除記録番号／復元在庫量／IP
-- DROP TABLE / TRUNCATE なし（既存データ保持）。再実行しても安全（冪等）
-- ============================================================================
begin;

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 0) 補助（auth.jwt / auth.uid が無い環境でも落ちない）
-- ---------------------------------------------------------------------------
create or replace function public.actor_email()
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  begin
    return coalesce(auth.jwt() ->> 'email', '');
  exception when others then
    return '';
  end;
end $$;

create or replace function public.actor_uid()
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  begin
    return auth.uid();
  exception when others then
    return null;
  end;
end $$;

-- ---------------------------------------------------------------------------
-- 1) 監査ログ（追記のみ）
-- ---------------------------------------------------------------------------
create table if not exists public.usage_delete_log (
  id              bigint generated always as identity primary key,
  kind            text not null,                    -- 'spray_record' / 'usage'
  target_id       uuid not null,                    -- 削除した使用履歴ID または 防除記録ID
  record_no       text not null default '',         -- 対象防除記録番号
  product_name    text not null default '',
  lot_id          text not null default '',
  deleted_usage   integer not null default 0,
  deleted_details integer not null default 0,
  restored        jsonb   not null default '[]'::jsonb,  -- 復元在庫量（before/after/restored）
  detail          jsonb   not null default '{}'::jsonb,
  performed_by    uuid null,
  performed_email text not null default '',
  performed_ip    text not null default '',
  performed_at    timestamptz not null default now()
);

alter table public.usage_delete_log add column if not exists target_id uuid;
alter table public.usage_delete_log add column if not exists record_no text not null default '';

create index if not exists idx_del_log_at on public.usage_delete_log (performed_at desc);

alter table public.usage_delete_log enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies
                  where schemaname = 'public' and tablename = 'usage_delete_log'
                    and policyname = 'usage_delete_log_read') then
    create policy usage_delete_log_read on public.usage_delete_log
      for select to authenticated using (true);
  end if;
end $$;

comment on table public.usage_delete_log is
  '削除監査ログ（日時・実施者・対象使用履歴ID・防除記録番号・復元在庫量・IP）。追記のみ';

-- ---------------------------------------------------------------------------
-- 2) 初期管理者パスワード 'tom'（未登録のときだけ登録＝初回起動）
-- ---------------------------------------------------------------------------
insert into public.app_settings (key, value, updated_at)
values ('admin_password_hash', to_jsonb(crypt('tom', gen_salt('bf', 10))), now())
on conflict (key) do nothing;

create or replace function public.ensure_admin_password()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.app_settings where key = 'admin_password_hash') then
    insert into public.app_settings (key, value, updated_at)
    values ('admin_password_hash', to_jsonb(crypt('tom', gen_salt('bf', 10))), now())
    on conflict (key) do nothing;
    return jsonb_build_object('initialized', true, 'initial_password', 'tom');
  end if;
  return jsonb_build_object('initialized', false);
end $$;

-- 設定状態（ハッシュは返さない）
create or replace function public.admin_password_status()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hash text;
  v_upd  timestamptz;
begin
  perform public.ensure_admin_password();
  select value #>> '{}', updated_at into v_hash, v_upd
    from public.app_settings where key = 'admin_password_hash';
  return jsonb_build_object(
    'configured', coalesce(v_hash, '') <> '',
    'updated_at', to_char(v_upd at time zone 'Asia/Tokyo', 'YYYY-MM-DD"T"HH24:MI:SS'),
    'is_default', coalesce(v_hash, '') <> '' and v_hash = crypt('tom', v_hash));
end $$;

-- パスワード照合（bcrypt）
create or replace function public.verify_admin_password(p_password text)
returns boolean
language sql
security definer
set search_path = public
as $$
  select coalesce((
    select (h = crypt(coalesce(p_password, ''), h)) and coalesce(h, '') <> ''
      from (select value #>> '{}' as h
              from public.app_settings where key = 'admin_password_hash') t), false);
$$;

-- パスワード変更（現在のパスワード必須）
create or replace function public.set_admin_password(p_current text, p_next text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hash text;
  v_next text := btrim(coalesce(p_next, ''));
begin
  if not public.is_admin() then
    raise exception '管理者のみ設定できます。';
  end if;
  if length(v_next) < 3 then
    raise exception '新しいパスワードは3文字以上にしてください。';
  end if;
  if octet_length(v_next) > 72 then
    raise exception '新しいパスワードが長すぎます（72バイト以内）。';
  end if;

  perform public.ensure_admin_password();
  select value #>> '{}' into v_hash
    from public.app_settings where key = 'admin_password_hash';

  if coalesce(v_hash, '') <> '' and not public.verify_admin_password(p_current) then
    raise exception '現在の管理者パスワードが正しくありません';
  end if;

  update public.app_settings
     set value = to_jsonb(crypt(v_next, gen_salt('bf', 10))),
         updated_at = now()
   where key = 'admin_password_hash';

  return jsonb_build_object('configured', true, 'updated', true,
                            'updated_at', to_char(now() at time zone 'Asia/Tokyo', 'YYYY-MM-DD"T"HH24:MI:SS'));
end $$;

-- ---------------------------------------------------------------------------
-- 3) 防除記録の削除（明細・使用履歴を含む／在庫復元／監査ログ）
-- ---------------------------------------------------------------------------
create or replace function public.delete_spray_record_admin(
  p_id uuid, p_password text, p_ip text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_no      text;
  v_usage   integer := 0;
  v_details integer := 0;
  v_recs    integer := 0;
  v_targets jsonb := '[]'::jsonb;
  v_rest    jsonb := '[]'::jsonb;
  v_log_id  bigint;
  v_ip      text;
  v_email   text;
  v_after   numeric(12,3);
  e         jsonb;
begin
  if not public.is_admin() then
    raise exception '削除はシステム管理者のみ実行できます。';
  end if;
  if not public.verify_admin_password(p_password) then
    raise exception '管理者パスワードが正しくありません';
  end if;

  select record_no into v_no from public.spray_record where id = p_id for update;
  if v_no is null then
    raise exception '削除対象の防除記録が見つかりません。';
  end if;

  select count(*) into v_usage   from public.pesticide_usage   where spray_record_id = p_id;
  select count(*) into v_details from public.spray_record_details where spray_record_id = p_id;

  -- 復元対象（削除前の在庫）を控える
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'product_name', m.product_name, 'lot_id', m.lot_id,
           'unit', coalesce(nullif(m.source_unit, ''), nullif(m.container_unit, ''), ''),
           'before', coalesce(m.current_weight, 0), 'used', u.used)), '[]'::jsonb)
    into v_targets
    from (select pesticide_id, sum(used_weight) as used
            from public.pesticide_usage where spray_record_id = p_id group by 1) u
    join public.pesticide_master m on m.id = u.pesticide_id;

  -- ① 使用履歴
  delete from public.pesticide_usage where spray_record_id = p_id;
  -- ② 明細
  delete from public.spray_record_details where spray_record_id = p_id;
  -- ③ 防除記録（他の明細が残っていない場合のみ）
  delete from public.spray_record s
   where s.id = p_id
     and not exists (select 1 from public.spray_record_details d where d.spray_record_id = s.id);
  get diagnostics v_recs = row_count;

  -- ④ 在庫復元（使用履歴からの再集計＝削除した使用量が戻る）
  for e in select * from jsonb_array_elements(v_targets) loop
    perform public.recalc_pesticide_state((e ->> 'id')::uuid);
    select current_weight into v_after from public.pesticide_master where id = (e ->> 'id')::uuid;
    v_rest := v_rest || jsonb_build_object(
      'product_name', e ->> 'product_name',
      'lot_id',       e ->> 'lot_id',
      'unit',         coalesce(e ->> 'unit', ''),
      'used',         round((e ->> 'used')::numeric, 3),
      'before',       round((e ->> 'before')::numeric, 3),
      'after',        round(coalesce(v_after, 0), 3),
      'restored',     round(coalesce(v_after, 0) - (e ->> 'before')::numeric, 3));
  end loop;

  v_ip := coalesce(nullif(btrim(coalesce(p_ip, '')), ''), nullif(inet_client_addr()::text, ''), '不明');
  v_email := public.actor_email();

  -- ⑤ 監査ログ
  insert into public.usage_delete_log
    (kind, target_id, record_no, deleted_usage, deleted_details, restored, detail,
     performed_by, performed_email, performed_ip)
  values ('spray_record', p_id, v_no, v_usage, v_details, v_rest,
          jsonb_build_object('note', '防除記録の削除（明細・使用履歴を含む）'),
          public.actor_uid(), v_email, v_ip)
  returning id into v_log_id;

  return jsonb_build_object(
    'kind', 'spray_record', 'record_no', v_no,
    'deleted_records', v_recs,
    'deleted_usage', v_usage,
    'deleted_details', v_details,
    'restored', v_rest,
    'recalc_rows', jsonb_array_length(v_rest),
    'audit_log_id', v_log_id,
    'ip', v_ip);
end $$;

-- ---------------------------------------------------------------------------
-- 4) 使用履歴1件の削除（フロントエンド呼び出し名：delete_usage_admin）
-- ---------------------------------------------------------------------------
create or replace function public.delete_usage_admin(
  p_id uuid, p_password text, p_ip text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rec    record;
  v_before numeric(12,3);
  v_after  numeric(12,3);
  v_rest   jsonb := '[]'::jsonb;
  v_log_id bigint;
  v_ip     text;
  v_det    integer := 0;
  v_recs   integer := 0;
begin
  if not public.is_admin() then
    raise exception '削除はシステム管理者のみ実行できます。';
  end if;
  if not public.verify_admin_password(p_password) then
    raise exception '管理者パスワードが正しくありません';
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

  -- ① 使用履歴
  delete from public.pesticide_usage where id = p_id;

  if v_rec.spray_record_id is not null then
    -- ② 明細（同じ薬剤の使用履歴が残っていない場合のみ）
    if not exists (select 1 from public.pesticide_usage
                    where spray_record_id = v_rec.spray_record_id
                      and pesticide_id = v_rec.pesticide_id) then
      delete from public.spray_record_details
       where spray_record_id = v_rec.spray_record_id
         and pesticide_id = v_rec.pesticide_id;
      get diagnostics v_det = row_count;
    end if;

    -- ③ 防除記録（明細も使用履歴も残っていない場合のみ）
    delete from public.spray_record s
     where s.id = v_rec.spray_record_id
       and not exists (select 1 from public.spray_record_details d where d.spray_record_id = s.id)
       and not exists (select 1 from public.pesticide_usage u2 where u2.spray_record_id = s.id);
    get diagnostics v_recs = row_count;
  end if;

  -- ④ 在庫復元
  perform public.recalc_pesticide_state(v_rec.pesticide_id);
  select current_weight into v_after from public.pesticide_master where id = v_rec.pesticide_id;

  v_rest := jsonb_build_array(jsonb_build_object(
    'product_name', coalesce(v_rec.m_name, v_rec.product_name),
    'lot_id',       coalesce(v_rec.m_lot, v_rec.lot_id),
    'unit',         v_rec.unit,
    'used',         round(coalesce(v_rec.used_weight, 0), 3),
    'before',       round(v_before, 3),
    'after',        round(coalesce(v_after, 0), 3),
    'restored',     round(coalesce(v_after, 0) - v_before, 3)));

  v_ip := coalesce(nullif(btrim(coalesce(p_ip, '')), ''), nullif(inet_client_addr()::text, ''), '不明');

  -- ⑤ 監査ログ
  insert into public.usage_delete_log
    (kind, target_id, record_no, product_name, lot_id, deleted_usage, deleted_details,
     restored, detail, performed_by, performed_email, performed_ip)
  values ('usage', p_id, coalesce(v_rec.record_no, ''),
          coalesce(v_rec.m_name, v_rec.product_name), coalesce(v_rec.m_lot, v_rec.lot_id),
          1, v_det, v_rest,
          jsonb_build_object('used_weight', v_rec.used_weight,
                             'usage_date', v_rec.usage_date,
                             'source', v_rec.source,
                             'deleted_records', v_recs),
          public.actor_uid(), public.actor_email(), v_ip)
  returning id into v_log_id;

  return jsonb_build_object(
    'kind', 'usage',
    'record_no', coalesce(v_rec.record_no, ''),
    'deleted_records', v_recs,
    'deleted_usage', 1,
    'deleted_details', v_det,
    'restored', v_rest,
    'recalc_rows', 1,
    'audit_log_id', v_log_id,
    'ip', v_ip);
end $$;

-- ---------------------------------------------------------------------------
-- 5) 監査ログ取得（画面表示用）
-- ---------------------------------------------------------------------------
create or replace function public.fetch_delete_log(p_limit integer default 20)
returns jsonb
language sql
security invoker
set search_path = public
as $$
  select coalesce(jsonb_agg(t order by t.performed_at desc), '[]'::jsonb)
    from (select id, kind, target_id, record_no, product_name, lot_id,
                 deleted_usage, deleted_details, restored,
                 performed_email, performed_ip, performed_at
            from public.usage_delete_log
           order by performed_at desc
           limit greatest(1, least(coalesce(p_limit, 20), 200))) t;
$$;

-- ---------------------------------------------------------------------------
-- 6) 権限
-- ---------------------------------------------------------------------------
grant execute on function public.actor_email() to authenticated;
grant execute on function public.actor_uid() to authenticated;
grant execute on function public.ensure_admin_password() to authenticated;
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
revoke execute on function public.ensure_admin_password() from anon;

commit;

-- PostgREST のスキーマキャッシュを更新（「Could not find the function ... in the schema cache」対策）
notify pgrst, 'reload schema';

-- ============================================================================
-- 7) 確認
-- ============================================================================
select public.admin_password_status() as admin_password;
select 'spray_record' as table_name, count(*) as rows from public.spray_record
union all select 'spray_record_details', count(*) from public.spray_record_details
union all select 'pesticide_usage', count(*) from public.pesticide_usage
union all select 'usage_delete_log', count(*) from public.usage_delete_log;

select p.proname as function_name
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('ensure_admin_password', 'admin_password_status', 'verify_admin_password',
                     'set_admin_password', 'delete_spray_record_admin', 'delete_usage_admin',
                     'fetch_delete_log')
 order by 1;
