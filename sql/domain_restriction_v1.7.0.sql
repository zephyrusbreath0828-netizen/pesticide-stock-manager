-- =====================================================================
-- v1.7.0 アクセス制限：@setolas.co.jp ドメインのみ許可
--   ・DROP TABLE / TRUNCATE / DELETE なし
--   ・新規登録（auth.users への INSERT）をトリガーで拒否
--   ・既存アカウントは削除しない（一覧表示のみ。停止したい場合の任意クエリを末尾に用意）
--   ・何度実行しても同じ結果（冪等）
-- =====================================================================

-- 1) 許可ドメイン表 ---------------------------------------------------
create table if not exists public.app_allowed_domains (
  domain      text primary key,
  note        text,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

insert into public.app_allowed_domains (domain, note, active)
values ('setolas.co.jp', '社内ドメイン', true)
on conflict (domain) do update set active = true, note = excluded.note;

grant select on public.app_allowed_domains to authenticated;

-- 2) 判定関数 ---------------------------------------------------------
create or replace function public.email_domain_allowed(p_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.app_allowed_domains d
     where d.active
       and lower(split_part(coalesce(p_email, ''), '@', 2)) = lower(d.domain)
  )
$$;

grant execute on function public.email_domain_allowed(text) to authenticated, anon;

-- 3) 新規登録の強制ブロック（auth.users の INSERT / メール変更時） -----
create or replace function public.enforce_email_domain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.email_domain_allowed(new.email) then
    raise exception 'このシステムは @% のアカウントのみ利用できます（入力: %）',
      (select string_agg(domain, ' / ') from public.app_allowed_domains where active),
      coalesce(new.email, '')
      using errcode = '42501';
  end if;
  return new;
end;
$$;

do $$
begin
  if to_regclass('auth.users') is not null then
    execute 'drop trigger if exists trg_enforce_email_domain on auth.users';
    execute 'create trigger trg_enforce_email_domain
               before insert or update of email on auth.users
               for each row execute function public.enforce_email_domain()';
    raise notice 'auth.users にドメイン制限トリガーを設定しました';
  else
    raise notice 'auth.users が見つかりません（Supabase 本番では自動作成されます）';
  end if;
end $$;

-- 4) 既存アカウントの確認（削除はしません） ---------------------------
do $$
begin
  if to_regclass('auth.users') is not null then
    execute 'select u.id, u.email, lower(split_part(u.email, ''@'', 2)) as domain,
                    public.email_domain_allowed(u.email) as allowed, u.created_at
               from auth.users u order by allowed, u.created_at';
    execute 'select count(*) filter (where public.email_domain_allowed(email)) as allowed_users,
                    count(*) filter (where not public.email_domain_allowed(email)) as other_domain_users
               from auth.users';
  end if;
end $$;

-- 4-1) 任意：許可外アカウントを「停止」したい場合のみ実行してください（削除ではありません）
-- update auth.users set banned_until = 'infinity'
--  where not public.email_domain_allowed(email);
-- ※ auth.users がある環境（Supabase）でのみ実行してください。

-- 5) アプリ側の確認用 -------------------------------------------------
select public.email_domain_allowed('user@setolas.co.jp') as should_be_true,
       public.email_domain_allowed('user@gmail.com')      as should_be_false;
