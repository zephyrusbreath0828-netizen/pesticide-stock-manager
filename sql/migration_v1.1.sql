-- =====================================================================
-- 農薬在庫管理システム v1.1 — Excel一括取込のためのスキーマ更新
--
-- 対象: v1.0.0 で作成済みのデータベース
--       Supabase → SQL Editor にこのファイル全体を貼り付けて実行する。
--       新規構築の場合は database_schema.sql（v1.1）だけで足りるので、
--       このファイルは実行しなくてよい。
--
-- 内容:
--   1) ロットIDの書式に LOT-YYYYMMDD-0001 を追加（既存の YYYYMMDD-001 も有効）
--   2) 枝番の上限を 999 → 9999 に拡大
--   3) 明示指定されたロットIDを assign_lot_id() が保持するように変更
--
-- 何度実行しても同じ結果になる（drop ... if exists / create or replace）。
-- =====================================================================

begin;

-- 1) ロットIDの書式 ------------------------------------------------
alter table public.pesticide_master drop constraint if exists chk_lot_id_format;
alter table public.pesticide_master
  add constraint chk_lot_id_format
  check (lot_id ~ '^[0-9]{8}-[0-9]{3}$' or lot_id ~ '^LOT-[0-9]{8}-[0-9]{4}$');

comment on column public.pesticide_master.lot_id is
  'ロットID = YYYYMMDD-001（登録画面）／LOT-YYYYMMDD-0001（Excel取込）';

-- 2) 枝番の上限 ----------------------------------------------------
alter table public.pesticide_master drop constraint if exists chk_arrival_seq;
alter table public.pesticide_master
  add constraint chk_arrival_seq check (arrival_seq between 1 and 9999);

-- 3) 採番トリガー（明示指定を尊重）--------------------------------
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

commit;

-- 確認（任意）
-- select lot_id, arrival_seq, product_name, status
--   from public.pesticide_master
--  order by created_at desc
--  limit 5;
