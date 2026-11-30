-- =====================================================================
-- 農薬在庫管理システム v1.0.0
-- PostgreSQL / Supabase スキーマ定義
--
-- 実行順序: このファイル → seed_data.sql
-- Supabase の「SQL Editor」に貼り付けて実行してください。
-- 何度実行しても安全（IF NOT EXISTS / CREATE OR REPLACE）ですが、
-- テーブルは作り直されません。既存データは保持されます。
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- 列挙型: 状態
-- ---------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_type where typname = 'pesticide_status') then
    create type public.pesticide_status as enum ('未使用', '使用中', '使用済', '期限切れ', '廃棄');
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 監査ログ（農薬取締法対応・履歴の追跡）
-- アプリからは書き込めない。トリガー（SECURITY DEFINER）だけが記録する。
-- ---------------------------------------------------------------------
create table if not exists public.pesticide_audit_log (
  id          bigserial primary key,
  table_name  text        not null,
  record_id   uuid        not null,
  action      text        not null check (action in ('INSERT', 'UPDATE', 'DELETE')),
  changed_by  uuid        null,
  changed_at  timestamptz not null default now(),
  before_data jsonb       null,
  after_data  jsonb       null
);

create index if not exists idx_audit_record on public.pesticide_audit_log (record_id);
create index if not exists idx_audit_at     on public.pesticide_audit_log (changed_at desc);

-- ---------------------------------------------------------------------
-- 農薬マスター（1容器 = 1レコード）
-- ---------------------------------------------------------------------
create table if not exists public.pesticide_master (
  id               uuid primary key default gen_random_uuid(),
  product_name     text        not null,
  ingredient       text        not null default '',
  storage_location text        not null default '',
  container_type   text        not null default '',
  arrival_date     date        not null,
  arrival_seq      integer     not null default 0,
  lot_id           text        not null unique,
  expiry_date      date        not null,
  initial_weight   numeric(12,3) not null,
  current_weight   numeric(12,3) not null,
  status           public.pesticide_status not null default '未使用',
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid        null,
  updated_by       uuid        null,

  constraint chk_product_name    check (length(btrim(product_name)) between 1 and 120),
  constraint chk_initial_weight  check (initial_weight > 0),
  constraint chk_current_weight  check (current_weight >= 0),
  constraint chk_expiry_order    check (expiry_date >= arrival_date),
  constraint chk_lot_id_format   check (lot_id ~ '^[0-9]{8}-[0-9]{3}$' or lot_id ~ '^LOT-[0-9]{8}-[0-9]{4}$'),
  constraint chk_arrival_seq     check (arrival_seq between 1 and 9999)
);

comment on table  public.pesticide_master is '農薬在庫マスター（容器単位）';
comment on column public.pesticide_master.lot_id is 'ロットID = YYYYMMDD-001（登録画面）／LOT-YYYYMMDD-0001（Excel取込）';
comment on column public.pesticide_master.arrival_seq is '枝番（同一入荷年月日の中での連番）';
comment on column public.pesticide_master.current_weight is '現在重量（使用履歴の最新 weight_after で自動更新）';

create index if not exists idx_master_arrival    on public.pesticide_master (arrival_date desc);
create index if not exists idx_master_expiry     on public.pesticide_master (expiry_date);
create index if not exists idx_master_name       on public.pesticide_master (product_name);
create index if not exists idx_master_status     on public.pesticide_master (status);
create index if not exists idx_master_location   on public.pesticide_master (storage_location);

-- ---------------------------------------------------------------------
-- 使用履歴
-- used_weight は「生成列（GENERATED ALWAYS ... STORED）」なので、
-- 登録・更新のどちらでも DB が自動計算する（手入力・改ざん不可）。
-- ---------------------------------------------------------------------
create table if not exists public.pesticide_usage (
  id            uuid primary key default gen_random_uuid(),
  pesticide_id  uuid        not null references public.pesticide_master (id) on delete cascade,
  usage_date    date        not null,
  worker        text        not null,
  checker       text        not null default '',
  weight_before numeric(12,3) not null,
  weight_after  numeric(12,3) not null,
  used_weight   numeric(12,3) generated always as (round(weight_before - weight_after, 3)) stored,
  remarks       text        not null default '',
  created_at    timestamptz not null default now(),
  created_by    uuid        null,

  constraint chk_worker        check (length(btrim(worker)) between 1 and 60),
  constraint chk_weight_before check (weight_before > 0),
  constraint chk_weight_after  check (weight_after >= 0),
  constraint chk_weight_order  check (weight_after <= weight_before)
);

comment on table  public.pesticide_usage is '使用履歴';
comment on column public.pesticide_usage.used_weight is '使用量 = weight_before - weight_after（自動計算）';

create index if not exists idx_usage_pesticide on public.pesticide_usage (pesticide_id);
create index if not exists idx_usage_date      on public.pesticide_usage (usage_date desc);
create index if not exists idx_usage_worker    on public.pesticide_usage (worker);

-- =====================================================================
-- トリガー関数
-- =====================================================================

-- 0) 業務上の「今日」（日本時間）
--    DB は UTC で動くため、public.today_jst() をそのまま使うと
--    日本時間 0:00〜9:00 の間に日付が1日ずれる。画面と判定を揃える。
create or replace function public.today_jst()
returns date
language sql
stable
as $$ select (now() at time zone 'Asia/Tokyo')::date $$;

comment on function public.today_jst() is '日本時間（Asia/Tokyo）での今日の日付';


-- 1) ロットIDの自動採番 ------------------------------------------------
create or replace function public.assign_lot_id()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_seq integer;
begin
  if new.arrival_date is null then
    raise exception '入荷年月日は必須です。' using errcode = '23502';
  end if;

  -- 同一入荷日の採番をトランザクション単位で直列化する。
  -- 同時に登録されても枝番が重複しない。
  perform pg_advisory_xact_lock(
    hashtext('pesticide_lot_seq_' || to_char(new.arrival_date, 'YYYYMMDD'))
  );

  if new.lot_id is not null and new.lot_id ~ '^(LOT-)?[0-9]{8}-[0-9]{3,4}$' then
    -- Excel取込などで明示指定されたロットIDはそのまま使う
    if new.arrival_seq is null or new.arrival_seq <= 0 then
      new.arrival_seq := coalesce(nullif(regexp_replace(new.lot_id, '^.*-', ''), '')::integer, 1);
    end if;
  else
    if new.arrival_seq is null or new.arrival_seq <= 0 then
      select coalesce(max(arrival_seq), 0) + 1
        into v_seq
        from public.pesticide_master
       where arrival_date = new.arrival_date;
      new.arrival_seq := v_seq;
    end if;

    if new.arrival_seq > 999 then
      raise exception '同一日の登録が999件を超えました。入荷年月日を確認してください。';
    end if;

    new.lot_id := to_char(new.arrival_date, 'YYYYMMDD') || '-' || lpad(new.arrival_seq::text, 3, '0');
  end if;

  -- 初期値の補完
  if new.current_weight is null then
    new.current_weight := new.initial_weight;
  end if;
  if new.status is null then
    new.status := case when new.expiry_date < public.today_jst() then '期限切れ'::public.pesticide_status
                       else '未使用'::public.pesticide_status end;
  end if;
  if new.created_by is null then
    new.created_by := auth.uid();
  end if;
  if new.updated_by is null then
    new.updated_by := auth.uid();
  end if;

  return new;
end $$;

drop trigger if exists trg_master_assign_lot on public.pesticide_master;
create trigger trg_master_assign_lot
  before insert on public.pesticide_master
  for each row execute function public.assign_lot_id();

-- 2) updated_at の自動更新 --------------------------------------------
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  new.updated_by := coalesce(auth.uid(), new.updated_by);
  return new;
end $$;

drop trigger if exists trg_master_touch on public.pesticide_master;
create trigger trg_master_touch
  before update on public.pesticide_master
  for each row execute function public.touch_updated_at();

-- 3) 使用履歴の入力チェック --------------------------------------------
create or replace function public.validate_usage()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_arrival date;
  v_expiry  date;
begin
  if new.weight_after > new.weight_before then
    raise exception '作業後重量（%）が作業前重量（%）を上回っています。', new.weight_after, new.weight_before
      using errcode = '22003';
  end if;

  if new.usage_date > public.today_jst() then
    raise exception '使用年月日に未来の日付は指定できません。' using errcode = '22007';
  end if;

  select arrival_date, expiry_date into v_arrival, v_expiry
    from public.pesticide_master where id = new.pesticide_id;

  if v_arrival is null then
    raise exception '指定された農薬（ロット）が存在しません。' using errcode = '23503';
  end if;

  if new.usage_date < v_arrival then
    raise exception '使用年月日（%）が入荷年月日（%）より前です。', new.usage_date, v_arrival
      using errcode = '22007';
  end if;

  if new.created_by is null then
    new.created_by := auth.uid();
  end if;

  return new;
end $$;

drop trigger if exists trg_usage_validate on public.pesticide_usage;
create trigger trg_usage_validate
  before insert or update on public.pesticide_usage
  for each row execute function public.validate_usage();

-- 4) 現在重量・状態の再計算 --------------------------------------------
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
  v_last    numeric(12,3);
  v_has     boolean;
begin
  select initial_weight, expiry_date, status
    into v_initial, v_expiry, v_status
    from public.pesticide_master
   where id = p_id;

  if not found then
    return;  -- 削除済み
  end if;

  select weight_after into v_last
    from public.pesticide_usage
   where pesticide_id = p_id
   order by usage_date desc, created_at desc, id desc
   limit 1;

  v_has := found;

  if not v_has then
    v_last := v_initial;
  end if;

  if v_status <> '廃棄' then
    if v_last <= 0 then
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
     set current_weight = v_last,
         status         = v_status,
         updated_at     = now()
   where id = p_id
     and (current_weight is distinct from v_last or status is distinct from v_status);
end $$;

create or replace function public.trg_recalc_after_usage()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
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

drop trigger if exists trg_usage_recalc on public.pesticide_usage;
create trigger trg_usage_recalc
  after insert or update or delete on public.pesticide_usage
  for each row execute function public.trg_recalc_after_usage();

-- マスターの有効期限・入荷重量を変更したときも在庫と状態を見直す
create or replace function public.trg_recalc_after_master()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.expiry_date is distinct from old.expiry_date
     or new.initial_weight is distinct from old.initial_weight then
    perform public.recalc_pesticide_state(new.id);
  end if;
  return new;
end $$;

drop trigger if exists trg_master_recalc on public.pesticide_master;
create trigger trg_master_recalc
  after update on public.pesticide_master
  for each row execute function public.trg_recalc_after_master();

-- 5) 監査ログ ---------------------------------------------------------
create or replace function public.write_audit_log()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_before jsonb;
  v_after  jsonb;
  v_id     uuid;
begin
  if tg_op = 'INSERT' then
    v_after := to_jsonb(new);
    v_id := new.id;
  elsif tg_op = 'UPDATE' then
    v_before := to_jsonb(old);
    v_after  := to_jsonb(new);
    v_id := new.id;
    -- 何も変わっていない更新は記録しない（updated_at のみの変化を除く）
    if (v_before - 'updated_at' - 'updated_by') = (v_after - 'updated_at' - 'updated_by') then
      return new;
    end if;
  else
    v_before := to_jsonb(old);
    v_id := old.id;
  end if;

  insert into public.pesticide_audit_log (table_name, record_id, action, changed_by, before_data, after_data)
  values (tg_table_name, v_id, tg_op, auth.uid(), v_before, v_after);

  return coalesce(new, old);
end $$;

drop trigger if exists trg_master_audit on public.pesticide_master;
create trigger trg_master_audit
  after insert or update or delete on public.pesticide_master
  for each row execute function public.write_audit_log();

drop trigger if exists trg_usage_audit on public.pesticide_usage;
create trigger trg_usage_audit
  after insert or update or delete on public.pesticide_usage
  for each row execute function public.write_audit_log();

-- =====================================================================
-- ビュー（画面・CSV出力がそのまま使う）
-- security_invoker = on により、参照するユーザーの権限と RLS が適用される
-- =====================================================================

-- 農薬一覧（残日数・アラート区分つき）
create or replace view public.v_inventory
with (security_invoker = on) as
select
  m.id,
  m.lot_id,
  m.product_name,
  m.ingredient,
  m.storage_location,
  m.container_type,
  m.arrival_date,
  m.arrival_seq,
  m.expiry_date,
  m.initial_weight,
  m.current_weight,
  m.status,
  (m.expiry_date - public.today_jst()) as days_left,
  case
    when m.expiry_date < public.today_jst() then 'red'      -- 期限切れ
    when m.expiry_date - public.today_jst() < 30 then 'red'      -- 赤：30日未満
    when m.expiry_date - public.today_jst() < 90 then 'orange'   -- 橙：90日未満
    when m.expiry_date - public.today_jst() < 180 then 'yellow'  -- 黄：180日未満
    else 'green'                                            -- 緑：180日以上
  end as alert_level,
  (m.expiry_date < public.today_jst()) as is_expired,
  case
    when m.status in ('廃棄', '使用済') then false
    when m.current_weight <= 0 then false
    when m.current_weight <= round(m.initial_weight * 0.2, 3) then true
    else false
  end as is_low_stock,
  m.created_at,
  m.updated_at
from public.pesticide_master m;

comment on view public.v_inventory is '農薬一覧。days_left＝残日数、alert_level＝色区分、is_low_stock＝在庫不足';

-- 使用履歴一覧（品名・ロットIDを結合）
create or replace view public.v_usage
with (security_invoker = on) as
select
  u.id,
  u.pesticide_id,
  u.usage_date,
  u.worker,
  u.checker,
  u.weight_before,
  u.weight_after,
  u.used_weight,
  u.weight_after as stock_weight,
  u.remarks,
  u.created_at,
  m.lot_id,
  m.product_name,
  m.initial_weight,
  m.expiry_date
from public.pesticide_usage u
join public.pesticide_master m on m.id = u.pesticide_id;

comment on view public.v_usage is '使用履歴一覧。stock_weight＝その時点の在庫量（＝作業後重量）';

-- ダッシュボード指標（1行）
create or replace view public.v_dashboard
with (security_invoker = on) as
select
  (select count(*) from public.pesticide_master) as total_count,
  (select count(*) from public.pesticide_master where status = '使用中') as in_use_count,
  (select count(*) from public.pesticide_master
    where status not in ('廃棄', '使用済')
      and expiry_date >= public.today_jst()
      and expiry_date - public.today_jst() <= 180) as expiring_180,
  (select count(*) from public.pesticide_master
    where status not in ('廃棄', '使用済')
      and expiry_date >= public.today_jst()
      and expiry_date - public.today_jst() <= 90) as expiring_90,
  (select count(*) from public.pesticide_master
    where status not in ('廃棄', '使用済')
      and expiry_date >= public.today_jst()
      and expiry_date - public.today_jst() <= 30) as expiring_30,
  (select count(*) from public.pesticide_master
    where status not in ('廃棄', '使用済')
      and current_weight > 0
      and current_weight <= round(initial_weight * 0.2, 3)) as low_stock_count,
  (select count(*) from public.pesticide_master where status = '期限切れ') as expired_count,
  (select count(*) from public.pesticide_master where status = '使用中') as active_lots,
  (select coalesce(sum(current_weight), 0) from public.pesticide_master
    where status not in ('廃棄', '使用済')) as total_remaining;

comment on view public.v_dashboard is 'ダッシュボードの6指標（＋期限切れ・残量合計）';

-- 期限アラート一覧（未使用・使用中・期限切れのみ）
create or replace view public.v_alerts
with (security_invoker = on) as
select *
from public.v_inventory
where status <> '廃棄'
  and (expiry_date - public.today_jst()) <= 180
order by expiry_date asc;

-- =====================================================================
-- Row Level Security
--   ログイン済み（authenticated）のユーザーは全データを共有する。
--   未ログイン（anon）は一切読み書きできない。
-- =====================================================================
alter table public.pesticide_master    enable row level security;
alter table public.pesticide_usage     enable row level security;
alter table public.pesticide_audit_log enable row level security;

drop policy if exists master_select on public.pesticide_master;
drop policy if exists master_insert on public.pesticide_master;
drop policy if exists master_update on public.pesticide_master;
drop policy if exists master_delete on public.pesticide_master;

create policy master_select on public.pesticide_master
  for select to authenticated using (true);
create policy master_insert on public.pesticide_master
  for insert to authenticated with check (true);
create policy master_update on public.pesticide_master
  for update to authenticated using (true) with check (true);
create policy master_delete on public.pesticide_master
  for delete to authenticated using (true);

drop policy if exists usage_select on public.pesticide_usage;
drop policy if exists usage_insert on public.pesticide_usage;
drop policy if exists usage_update on public.pesticide_usage;
drop policy if exists usage_delete on public.pesticide_usage;

create policy usage_select on public.pesticide_usage
  for select to authenticated using (true);
create policy usage_insert on public.pesticide_usage
  for insert to authenticated with check (true);
create policy usage_update on public.pesticide_usage
  for update to authenticated using (true) with check (true);
create policy usage_delete on public.pesticide_usage
  for delete to authenticated using (true);

drop policy if exists audit_select on public.pesticide_audit_log;
create policy audit_select on public.pesticide_audit_log
  for select to authenticated using (true);
-- 監査ログの INSERT/UPDATE/DELETE ポリシーは作らない
-- （トリガーは SECURITY DEFINER なので書き込める。アプリからは改ざん不可）

-- 権限（Supabase の既定権限に加えて明示的に付与）
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.pesticide_master to authenticated;
grant select, insert, update, delete on public.pesticide_usage  to authenticated;
grant select on public.pesticide_audit_log to authenticated;
grant select on public.v_inventory, public.v_usage, public.v_dashboard, public.v_alerts to authenticated;
grant usage, select on all sequences in schema public to authenticated;
revoke all on public.pesticide_master    from anon;
revoke all on public.pesticide_usage     from anon;
revoke all on public.pesticide_audit_log from anon;

-- =====================================================================
-- 完了メッセージ
-- =====================================================================
do $$
begin
  raise notice 'スキーマを作成しました。続けて seed_data.sql を実行してください。';
end $$;
