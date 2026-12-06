-- =====================================================================
-- v1.9.1  農薬マスター項目拡張（購入者 / CAS No / SDS入手 / 毒劇物区分 / 消防法 / リスクアセスメント）
--   ・列の追加のみ。DROP TABLE / TRUNCATE / 全件DELETE は行わない。
--   ・既存の防除記録・使用履歴・在庫履歴には触れない（pesticide_master の列追加だけ）。
--   ・何度実行しても同じ結果になる（IF NOT EXISTS / NOT NULL 条件付き UPDATE）。
-- =====================================================================
begin;

-- 1) 列を追加（未作成のものだけ）
alter table public.pesticide_master add column if not exists purchaser        text;  -- 購入者
alter table public.pesticide_master add column if not exists cas_no           text;  -- CAS No（改行区切りで複数可）
alter table public.pesticide_master add column if not exists poison_category  text;  -- 毒劇物区分（毒物/劇物/普通物/非該当）
alter table public.pesticide_master add column if not exists fire_service_act text;  -- 消防法（非該当 / 4-3-Ⅲ水 等）
alter table public.pesticide_master add column if not exists risk_assessment  text;  -- リスクアセスメント（該当/非該当）

-- 2) sds_available は v1.6.1 で text として作成済み（'○' / 空欄）。
--    v_inventory など複数のビューが参照しているため型変更はしない。
--    代わりに「真偽値」を生成列で持つ（既存データから自動計算・書き込み不要）。
alter table public.pesticide_master
  add column if not exists sds_available_bool boolean
  generated always as (
    coalesce(lower(btrim(sds_available)), '') in ('○', '〇', 'true', 't', '1', 'yes', '有')
  ) stored;

-- 3) 既存データの補完（空のときだけ。既存値を壊さない）
update public.pesticide_master
   set poison_category = poison_class
 where (poison_category is null or btrim(poison_category) = '')
   and poison_class is not null and btrim(poison_class) <> '';

update public.pesticide_master
   set sds_available = '○'
 where lower(btrim(coalesce(sds_available, ''))) in ('〇', 'true', 't', '1', 'yes', '有');

comment on column public.pesticide_master.purchaser        is '購入者（v1.9.1）';
comment on column public.pesticide_master.cas_no           is 'CAS No（改行区切りで複数可・v1.9.1）';
comment on column public.pesticide_master.sds_available    is 'SDS入手（○ / 空欄・v1.6.1）';
comment on column public.pesticide_master.sds_available_bool is 'SDS入手の真偽値（生成列・v1.9.1）';
comment on column public.pesticide_master.poison_category  is '毒劇物区分（毒物/劇物/普通物/非該当・v1.9.1）';
comment on column public.pesticide_master.fire_service_act is '消防法（非該当 / 第4類 等・v1.9.1）';
comment on column public.pesticide_master.risk_assessment  is 'リスクアセスメント（該当/非該当・v1.9.1）';

commit;

-- PostgREST のスキーマキャッシュを更新（列追加を即座に認識させる）
notify pgrst, 'reload schema';

-- 4) 確認
select count(*) as master_rows from public.pesticide_master;
select column_name, data_type
  from information_schema.columns
 where table_schema = 'public' and table_name = 'pesticide_master'
   and column_name in ('purchaser','cas_no','sds_available','sds_available_bool',
                       'poison_category','fire_service_act','risk_assessment')
 order by column_name;
select count(*) as filled
  from public.pesticide_master
 where purchaser is not null or cas_no is not null or poison_category is not null;
