-- =====================================================================
-- 農薬在庫管理システム v1.1.0
-- database_schema.sql
--
-- Supabase → SQL Editor にこのファイル全体を貼り付けて実行してください。
-- 何度実行しても同じ結果になるよう、create ... if not exists /
-- create or replace / drop ... if exists で統一しています。
--
-- 収録
--   1. 共通（拡張・列挙型・関数）
--   2. テーブル（農薬マスター／希釈倍率マスター／防除記録／明細／使用履歴／監査ログ）
--   3. 自動処理（ロットID採番・防除記録番号・投入薬量計算・在庫再計算・監査）
--   4. ビュー（一覧・ダッシュボード・アラート・使用台帳）
--   5. RLS（authenticated のみ／監査ログは参照のみ）
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 共通
-- ---------------------------------------------------------------------
create extension if not exists pgcrypto;

do $$
begin
  if not exists (select 1 from pg_type where typname = 'pesticide_status') then
    create type public.pesticide_status as enum ('未使用', '使用中', '使用済', '期限切れ', '廃棄');
  end if;
end $$;

-- 日本時間（Asia/Tokyo）の今日。UTC ずれを避けるため全計算でこれを使う。
create or replace function public.today_jst()
returns date
language sql
stable
as $$ select (now() at time zone 'Asia/Tokyo')::date $$;

comment on function public.today_jst() is '日本時間（Asia/Tokyo）での今日の日付';



-- 列の差し替えに備えて、旧ビューを先に落とす（create or replace では列構成を変えられないため）
drop view if exists public.v_ledger cascade;
drop view if exists public.v_spray_detail cascade;
drop view if exists public.v_spray_record cascade;
drop view if exists public.v_alerts cascade;
drop view if exists public.v_dashboard cascade;
drop view if exists public.v_usage cascade;
drop view if exists public.v_inventory cascade;

-- ---------------------------------------------------------------------
-- 1-B. 既存データベース（v1.0 系）との互換
--      v1.0 のテーブルが残っている場合に、必要な列とテーブルを追加する。
--      新規のデータベースでは何もしない（すべて if not exists）。
-- ---------------------------------------------------------------------
do $$
begin
  -- 監査ログ: table_name 列（v1.0 には無い）
  if to_regclass('public.pesticide_audit_log') is not null then
    alter table public.pesticide_audit_log add column if not exists table_name text not null default '';
  end if;

  -- 農薬マスター: 監査用の列
  if to_regclass('public.pesticide_master') is not null then
    alter table public.pesticide_master add column if not exists created_by uuid;
    alter table public.pesticide_master add column if not exists updated_by uuid;
    alter table public.pesticide_master add column if not exists updated_at timestamptz not null default now();
  end if;

  -- 使用履歴: v1.0 の「生成列 used_weight」を通常列に置き換え、v1.1 の列を追加
  if to_regclass('public.pesticide_usage') is not null then
    if exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'pesticide_usage'
         and column_name = 'used_weight' and is_generated <> 'NEVER'
    ) then
      alter table public.pesticide_usage drop column used_weight cascade;
    end if;

    alter table public.pesticide_usage add column if not exists used_weight numeric(12,3) not null default 0;
    alter table public.pesticide_usage add column if not exists spray_record_id uuid;
    alter table public.pesticide_usage add column if not exists field_name text not null default '';
    alter table public.pesticide_usage add column if not exists lot_id text not null default '';
    alter table public.pesticide_usage add column if not exists product_name text not null default '';
    alter table public.pesticide_usage add column if not exists chemical_type text not null default '';
    alter table public.pesticide_usage add column if not exists standard_dilution numeric(10,2);
    alter table public.pesticide_usage add column if not exists actual_dilution numeric(10,2);
    alter table public.pesticide_usage add column if not exists spray_volume_l numeric(12,2);
    alter table public.pesticide_usage add column if not exists stock_before numeric(12,3) not null default 0;
    alter table public.pesticide_usage add column if not exists stock_after numeric(12,3) not null default 0;
    alter table public.pesticide_usage add column if not exists usage_count integer not null default 1;
    alter table public.pesticide_usage add column if not exists source text not null default 'manual';
    alter table public.pesticide_usage add column if not exists remarks text not null default '';

    -- v1.0 の計量列は任意項目にする（新方式は使用量を直接持つ）
    if exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'pesticide_usage' and column_name = 'weight_before') then
      alter table public.pesticide_usage alter column weight_before drop not null;
      alter table public.pesticide_usage alter column weight_before drop default;
    end if;
    if exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'pesticide_usage' and column_name = 'weight_after') then
      alter table public.pesticide_usage alter column weight_after drop not null;
      alter table public.pesticide_usage alter column weight_after drop default;
    end if;

    -- 既存行の補完（品名・ロットID・使用量）
    update public.pesticide_usage u
       set product_name = coalesce(nullif(u.product_name, ''), m.product_name),
           lot_id       = coalesce(nullif(u.lot_id, ''), m.lot_id)
      from public.pesticide_master m
     where m.id = u.pesticide_id
       and (u.product_name = '' or u.lot_id = '');

    if exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'pesticide_usage' and column_name = 'weight_before') then
      execute 'update public.pesticide_usage
                  set used_weight = round(greatest(coalesce(weight_before, 0) - coalesce(weight_after, 0), 0), 3)
                where used_weight = 0';
    end if;
  end if;
end $$;


-- ---------------------------------------------------------------------
-- 2. テーブル
-- ---------------------------------------------------------------------

-- 2-1) 農薬マスター（1容器 = 1レコード）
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
  -- 登録画面は YYYYMMDD-001、Excel取込は LOT-YYYYMMDD-0001（旧形式）も受け付ける
  constraint chk_lot_id_format   check (lot_id ~ '^[0-9]{8}-[0-9]{3}$' or lot_id ~ '^LOT-[0-9]{8}-[0-9]{4}$'),
  constraint chk_arrival_seq     check (arrival_seq between 1 and 9999)
);

comment on table  public.pesticide_master is '農薬在庫マスター（容器単位）';
comment on column public.pesticide_master.lot_id is 'ロットID = YYYYMMDD-001（入荷年月日＋同一日連番）';
comment on column public.pesticide_master.arrival_seq is '枝番（同一入荷年月日の中での連番）';
comment on column public.pesticide_master.initial_weight is '入荷重量（拠点で統一した kg または L）';
comment on column public.pesticide_master.current_weight is '現在在庫量（初期重量 − 使用量の累計で自動計算）';

create index if not exists idx_master_expiry  on public.pesticide_master (expiry_date);
create index if not exists idx_master_status  on public.pesticide_master (status);
create index if not exists idx_master_product on public.pesticide_master (product_name);

-- 2-2) 希釈倍率マスター（薬剤ごとの指定倍率・薬剤種類の既定値）
create table if not exists public.dilution_master (
  id                    uuid primary key default gen_random_uuid(),
  product_name          text        not null unique,
  standard_dilution_min numeric(10,2) null,
  standard_dilution_max numeric(10,2) null,
  chemical_type         text        not null default '',
  usage_timing          text        not null default '',
  notes                 text        not null default '',
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),

  constraint chk_dilution_min check (standard_dilution_min is null or standard_dilution_min > 0),
  constraint chk_dilution_max check (standard_dilution_max is null or standard_dilution_max > 0),
  constraint chk_dilution_order check (
    standard_dilution_min is null or standard_dilution_max is null
    or standard_dilution_max >= standard_dilution_min)
);

comment on table public.dilution_master is '希釈倍率マスター。防除記録の指定倍率・薬剤種類の初期値に使う';

-- 2-3) 防除記録（1回の散布 = 1レコード）
create table if not exists public.spray_record (
  id                   uuid primary key default gen_random_uuid(),
  record_no            text        not null unique,
  spray_date           date        not null,
  field_name           text        not null default '',
  house_name           text        not null default '',
  worker               text        not null default '',
  checker              text        not null default '',
  total_spray_volume_l numeric(12,2) not null,
  remarks              text        not null default '',
  created_at           timestamptz not null default now(),
  created_by           uuid        null,
  updated_at           timestamptz not null default now(),
  updated_by           uuid        null,

  constraint chk_spray_volume check (total_spray_volume_l > 0),
  constraint chk_record_no    check (record_no ~ '^SR-[0-9]{8}-[0-9]{3}$')
);

comment on table public.spray_record is '防除記録（防除用薬剤希釈倍率計算記録書のヘッダ）';
comment on column public.spray_record.record_no is '記録番号 = SR-YYYYMMDD-001（散布日＋同一日連番）';

create index if not exists idx_spray_date on public.spray_record (spray_date desc);

-- 2-4) 防除記録の明細（薬剤は最大3種類）
create table if not exists public.spray_record_details (
  id                 uuid primary key default gen_random_uuid(),
  spray_record_id    uuid not null references public.spray_record (id) on delete cascade,
  pesticide_id       uuid not null references public.pesticide_master (id) on delete restrict,
  lot_id             text not null default '',
  product_name       text not null default '',
  standard_dilution  numeric(10,2) null,
  actual_dilution    numeric(10,2) null,
  usage_count        integer not null default 1,
  chemical_type      text not null default '',
  used_weight        numeric(12,3) not null,
  dose_ml            numeric(12,2) not null default 0,
  sort_order         integer not null default 1,
  created_at         timestamptz not null default now(),

  constraint chk_detail_dilution check (actual_dilution is null or actual_dilution > 0),
  constraint chk_detail_std      check (standard_dilution is null or standard_dilution > 0),
  constraint chk_detail_count    check (usage_count between 1 and 99),
  constraint chk_detail_used     check (used_weight >= 0),
  constraint chk_detail_order    check (sort_order between 1 and 3)
);

comment on table public.spray_record_details is '防除記録の明細（1薬剤 = 1行、最大3行）';
comment on column public.spray_record_details.used_weight is '投入薬量（農薬マスターと同じ重量単位 kg/L）';
comment on column public.spray_record_details.dose_ml is '投入薬量の表示用（mL または g）';

create index if not exists idx_detail_record on public.spray_record_details (spray_record_id);
create index if not exists idx_detail_pesticide on public.spray_record_details (pesticide_id);

-- 2-5) 使用履歴（防除記録から自動生成／手動入力の両方）
create table if not exists public.pesticide_usage (
  id                uuid primary key default gen_random_uuid(),
  spray_record_id   uuid        null references public.spray_record (id) on delete cascade,
  pesticide_id      uuid        not null references public.pesticide_master (id) on delete restrict,
  usage_date        date        not null,
  field_name        text        not null default '',
  worker            text        not null default '',
  checker           text        not null default '',
  lot_id            text        not null default '',
  product_name      text        not null default '',
  chemical_type     text        not null default '',
  standard_dilution numeric(10,2) null,
  actual_dilution   numeric(10,2) null,
  spray_volume_l    numeric(12,2) null,
  used_weight       numeric(12,3) not null,
  stock_before      numeric(12,3) not null default 0,
  stock_after       numeric(12,3) not null default 0,
  usage_count       integer     not null default 1,
  remarks           text        not null default '',
  source            text        not null default 'manual' check (source in ('manual', 'spray')),
  created_at        timestamptz not null default now(),
  created_by        uuid        null,

  constraint chk_usage_used  check (used_weight >= 0),
  constraint chk_usage_after check (stock_after >= 0),
  constraint chk_usage_count check (usage_count between 1 and 99)
);

comment on table public.pesticide_usage is '使用履歴。防除記録の保存時に薬剤ごとに1レコード自動生成される';
comment on column public.pesticide_usage.used_weight is '使用量（= 投入薬量。農薬マスターと同じ重量単位）';
comment on column public.pesticide_usage.stock_before is '使用前の在庫量（自動計算）';
comment on column public.pesticide_usage.stock_after is '使用後の在庫量（自動計算）';
comment on column public.pesticide_usage.source is 'spray=防除記録から自動生成 / manual=手動入力';

create index if not exists idx_usage_pesticide on public.pesticide_usage (pesticide_id);
create index if not exists idx_usage_date      on public.pesticide_usage (usage_date desc);
create index if not exists idx_usage_spray     on public.pesticide_usage (spray_record_id);
create index if not exists idx_usage_worker    on public.pesticide_usage (worker);
create index if not exists idx_usage_field     on public.pesticide_usage (field_name);

-- 2-6) 監査ログ（アプリからは書き込めない）
create table if not exists public.pesticide_audit_log (
  id          bigint generated always as identity primary key,
  table_name  text        not null default '',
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
-- 3. 自動処理
-- ---------------------------------------------------------------------

-- 3-1) 監査ログ（全テーブル共通）
create or replace function public.write_audit_log()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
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

-- 3-2) ロットIDの自動採番 --------------------------------------------
-- 既定は YYYYMMDD-001（同一入荷日の連番）。
-- 明示指定（Excel取込の LOT-YYYYMMDD-0001 など）はそのまま尊重する。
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

  -- 同一入荷日の採番をトランザクション単位で直列化（同時登録でも重複しない）
  perform pg_advisory_xact_lock(
    hashtext('pesticide_lot_seq_' || to_char(new.arrival_date, 'YYYYMMDD'))
  );

  if new.lot_id is not null and new.lot_id ~ '^LOT-[0-9]{8}-[0-9]{4}$' then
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

  if new.current_weight is null then
    new.current_weight := new.initial_weight;
  end if;
  if new.status is null then
    new.status := case when new.expiry_date < public.today_jst() then '期限切れ'::public.pesticide_status
                       else '未使用'::public.pesticide_status end;
  end if;
  if new.created_by is null then new.created_by := auth.uid(); end if;
  if new.updated_by is null then new.updated_by := auth.uid(); end if;

  return new;
end $$;

drop trigger if exists trg_master_assign_lot on public.pesticide_master;
create trigger trg_master_assign_lot
  before insert on public.pesticide_master
  for each row execute function public.assign_lot_id();

-- 3-3) updated_at の自動更新
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  if to_jsonb(new) ? 'updated_by' then
    new.updated_by := coalesce(auth.uid(), new.updated_by);
  end if;
  return new;
end $$;

drop trigger if exists trg_master_touch on public.pesticide_master;
create trigger trg_master_touch
  before update on public.pesticide_master
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_spray_touch on public.spray_record;
create trigger trg_spray_touch
  before update on public.spray_record
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_dilution_touch on public.dilution_master;
create trigger trg_dilution_touch
  before update on public.dilution_master
  for each row execute function public.touch_updated_at();

-- 3-4) 防除記録番号 SR-YYYYMMDD-001
create or replace function public.assign_record_no()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_seq integer;
begin
  if new.record_no is not null and new.record_no ~ '^SR-[0-9]{8}-[0-9]{3}$' then
    return new;
  end if;

  perform pg_advisory_xact_lock(
    hashtext('spray_record_no_' || to_char(new.spray_date, 'YYYYMMDD'))
  );

  select coalesce(max(substring(record_no from 12)::integer), 0) + 1
    into v_seq
    from public.spray_record
   where record_no like 'SR-' || to_char(new.spray_date, 'YYYYMMDD') || '-%';

  if v_seq > 999 then
    raise exception '同一日の防除記録が999件を超えました。';
  end if;

  new.record_no := 'SR-' || to_char(new.spray_date, 'YYYYMMDD') || '-' || lpad(v_seq::text, 3, '0');
  if new.created_by is null then new.created_by := auth.uid(); end if;
  return new;
end $$;

drop trigger if exists trg_spray_assign_no on public.spray_record;
create trigger trg_spray_assign_no
  before insert on public.spray_record
  for each row execute function public.assign_record_no();

-- 3-5) 使用履歴の入力チェック
create or replace function public.validate_usage()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_arrival date;
  v_product text;
  v_lot     text;
begin
  if new.usage_date > public.today_jst() then
    raise exception '使用年月日に未来の日付は指定できません。' using errcode = '22007';
  end if;

  select arrival_date, product_name, lot_id
    into v_arrival, v_product, v_lot
    from public.pesticide_master where id = new.pesticide_id;

  if v_arrival is null then
    raise exception '指定された農薬（ロット）が存在しません。' using errcode = '23503';
  end if;

  if new.usage_date < v_arrival then
    raise exception '使用年月日（%）が入荷年月日（%）より前です。', new.usage_date, v_arrival
      using errcode = '22007';
  end if;

  -- 品名・ロットIDはマスターから補完（改ざん防止）
  new.product_name := coalesce(nullif(new.product_name, ''), v_product);
  new.lot_id := coalesce(nullif(new.lot_id, ''), v_lot);

  if new.created_by is null then new.created_by := auth.uid(); end if;
  return new;
end $$;

drop trigger if exists trg_usage_validate on public.pesticide_usage;
create trigger trg_usage_validate
  before insert or update on public.pesticide_usage
  for each row execute function public.validate_usage();

-- 3-6) 在庫量・状態の再計算 -------------------------------------------
-- 使用履歴を使用日順に並べ、初期重量から使用量を差し引いて
-- stock_before / stock_after / current_weight を毎回作り直す。
-- 追加・修正・削除のどれでも同じ結果になる（差分計算をしない）。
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
  r         record;
begin
  select initial_weight, expiry_date, status, product_name
    into v_initial, v_expiry, v_status, v_product
    from public.pesticide_master
   where id = p_id;

  if not found then
    return;  -- 削除済み
  end if;

  -- 在庫を超える使用は先に弾く（マイナスの在庫を作らない）
  if v_initial - (select coalesce(sum(used_weight), 0)
                    from public.pesticide_usage where pesticide_id = p_id) < -0.0005 then
    raise exception '在庫量が不足しています。% の残量（%）に対して使用量が超過しています。棚卸重量か投入薬量を確認してください。',
      v_product, round(v_initial - (select coalesce(sum(used_weight), 0)
                                      from public.pesticide_usage where pesticide_id = p_id), 3)
      using errcode = '23514';
  end if;

  v_balance := v_initial;
  v_has := false;

  for r in
    select id, used_weight
      from public.pesticide_usage
     where pesticide_id = p_id
     order by usage_date, created_at, id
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
  '使用履歴から在庫量・状態を作り直す。stock_before/stock_after も更新する';

-- 使用履歴の変更 → 在庫再計算（再帰防止のためトリガー深度1のみ）
create or replace function public.trg_recalc_after_usage()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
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

drop trigger if exists trg_usage_recalc on public.pesticide_usage;
create trigger trg_usage_recalc
  after insert or update or delete on public.pesticide_usage
  for each row execute function public.trg_recalc_after_usage();

-- マスターの有効期限・入荷重量を変えたときも在庫と状態を見直す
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
  after update of expiry_date, initial_weight on public.pesticide_master
  for each row execute function public.trg_recalc_after_master();

-- 3-7) 防除記録の保存（①投入薬量計算 → ②使用履歴生成 → ③在庫減算 → ④監査ログ）
-- 1トランザクションで実行するので、途中で失敗すれば何も残らない。
create or replace function public.save_spray_record(p_header jsonb, p_details jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_id        uuid;
  v_record_no text;
  v_date      date;
  v_total     numeric(12,2);
  v_detail    jsonb;
  v_item      record;
  v_count     integer := 0;
  v_used      numeric(12,3);
  v_dose      numeric(12,2);
  v_field     text;
begin
  if p_header is null then
    raise exception '防除記録の内容がありません。';
  end if;

  v_date  := nullif(p_header ->> 'spray_date', '')::date;
  v_total := nullif(p_header ->> 'total_spray_volume_l', '')::numeric;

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
    update public.spray_record
       set spray_date  = v_date,
           field_name  = coalesce(p_header ->> 'field_name', ''),
           house_name  = coalesce(p_header ->> 'house_name', ''),
           worker      = coalesce(p_header ->> 'worker', ''),
           checker     = coalesce(p_header ->> 'checker', ''),
           total_spray_volume_l = v_total,
           remarks     = coalesce(p_header ->> 'remarks', '')
     where id = v_id
     returning record_no into v_record_no;

    if v_record_no is null then
      raise exception '編集対象の防除記録が見つかりません。';
    end if;

    delete from public.spray_record_details where spray_record_id = v_id;
    delete from public.pesticide_usage where spray_record_id = v_id;
  else
    insert into public.spray_record (spray_date, field_name, house_name, worker, checker, total_spray_volume_l, remarks)
    values (v_date,
            coalesce(p_header ->> 'field_name', ''),
            coalesce(p_header ->> 'house_name', ''),
            coalesce(p_header ->> 'worker', ''),
            coalesce(p_header ->> 'checker', ''),
            v_total,
            coalesce(p_header ->> 'remarks', ''))
    returning id, record_no into v_id, v_record_no;
  end if;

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

    -- ① 投入薬量 = 散布液総量 ÷ 実使用倍率（マスターと同じ kg/L 単位）
    v_used := round(v_total / (v_detail ->> 'actual_dilution')::numeric, 3);
    v_dose := round(v_used * 1000, 2);   -- 表示用 mL / g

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

    -- ② 使用履歴を自動生成
    insert into public.pesticide_usage (
      spray_record_id, pesticide_id, usage_date, field_name, worker, checker,
      lot_id, product_name, chemical_type, standard_dilution, actual_dilution,
      spray_volume_l, used_weight, usage_count, remarks, source)
    values (
      v_id, v_item.id, v_date, v_field,
      coalesce(p_header ->> 'worker', ''), coalesce(p_header ->> 'checker', ''),
      v_item.lot_id, v_item.product_name,
      coalesce(v_detail ->> 'chemical_type', ''),
      nullif(v_detail ->> 'standard_dilution', '')::numeric,
      (v_detail ->> 'actual_dilution')::numeric,
      v_total, v_used,
      coalesce(nullif(v_detail ->> 'usage_count', '')::integer, 1),
      coalesce(p_header ->> 'remarks', ''), 'spray');
    -- ③ 在庫減算は trg_usage_recalc → recalc_pesticide_state が行う
  end loop;

  -- ④ 監査ログは trg_spray_audit / trg_usage_audit が記録する

  return jsonb_build_object('id', v_id, 'record_no', v_record_no, 'usage_count', v_count);
end $$;

comment on function public.save_spray_record(jsonb, jsonb) is
  '防除記録の新規保存・更新。明細と使用履歴を作り直し、在庫を再計算する';

-- 3-8) 防除記録の削除（使用履歴も cascade、在庫は再計算）
create or replace function public.delete_spray_record(p_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_no text;
begin
  select record_no into v_no from public.spray_record where id = p_id;
  if v_no is null then
    raise exception '削除対象の防除記録が見つかりません。';
  end if;

  delete from public.spray_record where id = p_id;  -- 明細・使用履歴は cascade
  return jsonb_build_object('record_no', v_no);
end $$;

-- 3-9) 監査トリガー
drop trigger if exists trg_master_audit on public.pesticide_master;
create trigger trg_master_audit
  after insert or update or delete on public.pesticide_master
  for each row execute function public.write_audit_log();

drop trigger if exists trg_usage_audit on public.pesticide_usage;
create trigger trg_usage_audit
  after insert or update or delete on public.pesticide_usage
  for each row execute function public.write_audit_log();

drop trigger if exists trg_spray_audit on public.spray_record;
create trigger trg_spray_audit
  after insert or update or delete on public.spray_record
  for each row execute function public.write_audit_log();

drop trigger if exists trg_detail_audit on public.spray_record_details;
create trigger trg_detail_audit
  after insert or update or delete on public.spray_record_details
  for each row execute function public.write_audit_log();

drop trigger if exists trg_dilution_audit on public.dilution_master;
create trigger trg_dilution_audit
  after insert or update or delete on public.dilution_master
  for each row execute function public.write_audit_log();


-- ---------------------------------------------------------------------
-- 4. ビュー（画面・CSV/Excel/PDF 出力がそのまま使う）
--    security_invoker = on により、参照ユーザーの権限と RLS が適用される
-- ---------------------------------------------------------------------

-- 4-1) 農薬一覧（残日数・アラート区分つき）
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
    when m.expiry_date < public.today_jst() then 'red'
    when m.expiry_date - public.today_jst() < 30 then 'red'
    when m.expiry_date - public.today_jst() < 90 then 'orange'
    when m.expiry_date - public.today_jst() < 180 then 'yellow'
    else 'green'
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

-- 4-2) 使用履歴一覧
create or replace view public.v_usage
with (security_invoker = on) as
select
  u.id,
  u.spray_record_id,
  u.pesticide_id,
  u.usage_date,
  u.field_name,
  u.worker,
  u.checker,
  u.lot_id,
  u.product_name,
  u.chemical_type,
  u.standard_dilution,
  u.actual_dilution,
  u.spray_volume_l,
  u.used_weight,
  u.stock_before,
  u.stock_after,
  u.usage_count,
  u.remarks,
  u.source,
  u.created_at,
  m.initial_weight,
  m.expiry_date,
  m.storage_location,
  s.record_no,
  s.house_name
from public.pesticide_usage u
join public.pesticide_master m on m.id = u.pesticide_id
left join public.spray_record s on s.id = u.spray_record_id;

comment on view public.v_usage is '使用履歴一覧。防除記録番号・ハウス名も結合';

-- 4-3) ダッシュボード指標（1行）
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
  (select count(*) from public.pesticide_master m
    where m.status not in ('廃棄', '使用済')
      and m.current_weight > 0
      and m.current_weight <= round(m.initial_weight * 0.2, 3)) as low_stock_count,
  (select count(*) from public.pesticide_master where status = '期限切れ') as expired_count,
  (select coalesce(sum(current_weight), 0) from public.pesticide_master
    where status not in ('廃棄', '使用済')) as total_remaining,
  (select count(*) from public.spray_record) as spray_count,
  (select count(*) from public.spray_record
    where spray_date >= date_trunc('month', public.today_jst())::date) as spray_this_month;

comment on view public.v_dashboard is 'ダッシュボードの6指標＋期限切れ・残量合計・防除記録数';

-- 4-4) アラート（期限180日以内・在庫不足）
create or replace view public.v_alerts
with (security_invoker = on) as
select
  m.id, m.lot_id, m.product_name, m.storage_location, m.expiry_date,
  m.current_weight, m.initial_weight, m.status,
  (m.expiry_date - public.today_jst()) as days_left,
  case
    when m.expiry_date < public.today_jst() then 'red'
    when m.expiry_date - public.today_jst() < 30 then 'red'
    when m.expiry_date - public.today_jst() < 90 then 'orange'
    else 'yellow'
  end as alert_level,
  (m.current_weight <= round(m.initial_weight * 0.2, 3)) as is_low_stock
from public.pesticide_master m
where m.status not in ('廃棄', '使用済')
  and (m.expiry_date - public.today_jst() <= 180
       or m.current_weight <= round(m.initial_weight * 0.2, 3));

-- 4-5) 防除記録一覧
create or replace view public.v_spray_record
with (security_invoker = on) as
select
  s.id, s.record_no, s.spray_date, s.field_name, s.house_name,
  s.worker, s.checker, s.total_spray_volume_l, s.remarks, s.created_at,
  (select count(*) from public.spray_record_details d where d.spray_record_id = s.id) as detail_count,
  (select coalesce(sum(d.used_weight), 0) from public.spray_record_details d
    where d.spray_record_id = s.id) as total_used_weight,
  (select string_agg(d.product_name, ' / ' order by d.sort_order)
     from public.spray_record_details d where d.spray_record_id = s.id) as product_names
from public.spray_record s;

-- 4-6) 防除記録の明細（記録書の表示用）
create or replace view public.v_spray_detail
with (security_invoker = on) as
select
  d.id, d.spray_record_id, d.pesticide_id, d.lot_id, d.product_name,
  d.standard_dilution, d.actual_dilution, d.usage_count, d.chemical_type,
  d.used_weight, d.dose_ml, d.sort_order,
  m.ingredient, m.expiry_date, m.current_weight
from public.spray_record_details d
join public.pesticide_master m on m.id = d.pesticide_id;

-- 4-7) 農薬使用台帳（期間集計用）
create or replace view public.v_ledger
with (security_invoker = on) as
select
  u.id,
  u.usage_date,
  u.product_name,
  u.lot_id,
  u.chemical_type,
  u.used_weight,
  u.actual_dilution,
  u.standard_dilution,
  u.spray_volume_l,
  u.field_name,
  u.worker,
  u.checker,
  u.usage_count,
  u.source,
  u.remarks,
  s.record_no,
  s.house_name
from public.pesticide_usage u
left join public.spray_record s on s.id = u.spray_record_id;

comment on view public.v_ledger is '農薬使用台帳。期間を指定して使用量・倍率・散布場所を集計する';


-- ---------------------------------------------------------------------
-- 5. RLS（行レベルセキュリティ）
--    ログイン済み（authenticated）のみ読み書き可。anon は全て拒否。
--    監査ログは参照のみ（アプリから書き込めない）。
-- ---------------------------------------------------------------------
alter table public.pesticide_master      enable row level security;
alter table public.pesticide_usage       enable row level security;
alter table public.spray_record          enable row level security;
alter table public.spray_record_details  enable row level security;
alter table public.dilution_master       enable row level security;
alter table public.pesticide_audit_log   enable row level security;

do $$
declare
  t text;
begin
  foreach t in array array['pesticide_master', 'pesticide_usage', 'spray_record', 'spray_record_details', 'dilution_master']
  loop
    execute format('drop policy if exists %I on public.%I', t || '_authenticated_all', t);
    execute format(
      'create policy %I on public.%I for all to authenticated using (true) with check (true)',
      t || '_authenticated_all', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;

  drop policy if exists audit_read on public.pesticide_audit_log;
  create policy audit_read on public.pesticide_audit_log for select to authenticated using (true);
  revoke all on public.pesticide_audit_log from anon;
  revoke insert, update, delete on public.pesticide_audit_log from authenticated;
  grant select on public.pesticide_audit_log to authenticated;

  -- 連番（identity）の使用権限
  grant usage, select on all sequences in schema public to authenticated;

  -- ビュー
  execute 'grant select on public.v_inventory, public.v_usage, public.v_dashboard, public.v_alerts,
                  public.v_spray_record, public.v_spray_detail, public.v_ledger to authenticated';
end $$;

grant execute on function public.save_spray_record(jsonb, jsonb) to authenticated;
grant execute on function public.delete_spray_record(uuid) to authenticated;
revoke execute on function public.save_spray_record(jsonb, jsonb) from anon;
revoke execute on function public.delete_spray_record(uuid) from anon;

-- =====================================================================
-- 完了
-- 続けて sample_data.sql を実行するとサンプルデータが入ります。
-- =====================================================================
