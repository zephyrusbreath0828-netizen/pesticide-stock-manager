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
      -- 生成列の「式」だけを外して通常列に変換する（既存の値は保持される）
      alter table public.pesticide_usage alter column used_weight drop expression;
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
-- v1.2.0 自動バックアップ・復旧（sql/backup_v1.2.sql と同一内容）
-- =====================================================================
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


-- =====================================================================
-- 完了
-- 続けて sample_data.sql を実行するとサンプルデータが入ります。
-- =====================================================================


-- =====================================================================
-- v1.3.0 防除記録の状態管理・帳票（sql/spray_v1.3.sql と同一内容）
-- =====================================================================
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


-- =====================================================================


-- =====================================================================
-- v1.5.0 薬剤種類の正式追加（sql/chemical_type_v1.5.sql と同一内容）
-- =====================================================================
-- =====================================================================
-- 農薬在庫管理システム v1.5.0
-- 農薬マスターへ「薬剤種類（chemical_type）」を正式追加
--
--   ・ALTER TABLE のみ。DROP TABLE / TRUNCATE / DELETE は行わない
--   ・既存データは 1 件も削除しない（69件すべて保持）
--   ・既存行の chemical_type は「未分類」で補完
--   ・冪等（何度実行しても同じ結果）
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 列の追加（ALTER TABLE のみ）
-- ---------------------------------------------------------------------
alter table public.pesticide_master
  add column if not exists chemical_type text;

-- ---------------------------------------------------------------------
-- 2. 既存データの移行（NULL / 空文字 → 未分類）
-- ---------------------------------------------------------------------
update public.pesticide_master
   set chemical_type = '未分類'
 where chemical_type is null
    or btrim(chemical_type) = '';

-- ---------------------------------------------------------------------
-- 3. 既定値と制約（追加のみ・既存値は変更しない）
-- ---------------------------------------------------------------------
alter table public.pesticide_master alter column chemical_type set default '未分類';
alter table public.pesticide_master alter column chemical_type set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'chk_chemical_type'
       and conrelid = 'public.pesticide_master'::regclass
  ) then
    alter table public.pesticide_master
      add constraint chk_chemical_type
      check (chemical_type in ('殺虫剤', '殺菌剤', '殺ダニ剤', '除草剤', '展着剤',
                               '植物成長調整剤', '混用資材', 'その他', '未分類'));
  end if;
end $$;

create index if not exists idx_master_chemical on public.pesticide_master (chemical_type);

comment on column public.pesticide_master.chemical_type is
  '薬剤種類：殺虫剤/殺菌剤/殺ダニ剤/除草剤/展着剤/植物成長調整剤/混用資材/その他/未分類（既存データは未分類）';

-- ---------------------------------------------------------------------
-- 4. ビューへ chemical_type を追加（列の追加のみ・既存列は維持）
-- ---------------------------------------------------------------------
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
  m.updated_at,
  m.chemical_type   -- v1.5.0 追加（既存の列順を変えないため末尾に追加）
from public.pesticide_master m;

comment on view public.v_inventory is
  '農薬一覧。chemical_type＝薬剤種類、days_left＝残日数、alert_level＝色区分、is_low_stock＝在庫不足';

grant select on public.v_inventory to authenticated;

-- ---------------------------------------------------------------------
-- 5. 検証（実行結果を確認してください）
-- ---------------------------------------------------------------------
-- 5-1) 件数（69件以上であること）
select count(*) as pesticide_master_rows from public.pesticide_master;

-- 5-2) 薬剤種類の内訳
select chemical_type, count(*) as rows
  from public.pesticide_master
 group by chemical_type
 order by chemical_type;

-- 5-3) 未分類の残り（0 件が正常）
select count(*) as still_null
  from public.pesticide_master
 where chemical_type is null or btrim(chemical_type) = '';

-- 5-4) ビューから薬剤種類が取れること
select chemical_type, count(*) from public.v_inventory group by chemical_type order by 1;
