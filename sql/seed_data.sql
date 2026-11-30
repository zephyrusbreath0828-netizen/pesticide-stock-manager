-- =====================================================================
-- 農薬在庫管理システム v1.0.0 — 初期データ（サンプル）
--
-- database_schema.sql の実行後に流してください。
-- 農薬マスター 5件 / 使用履歴 10件
--
-- 日付は実行日（public.today_jst()）を基準に相対で作るため、いつ実行しても
-- 「期限切れ・30日以内・90日以内・180日以内・在庫不足」が再現します。
--
-- 既存データは削除してから投入します（本番では実行しないでください）。
-- =====================================================================

begin;

delete from public.pesticide_usage;
delete from public.pesticide_master;

-- 採番結果を受け取るための一時テーブル
create temp table if not exists seed_lots (
  product_name text,
  id uuid
) on commit drop;

truncate seed_lots;

-- ---------------------------------------------------------------------
-- 農薬マスター（5件）
--   ※ 同一入荷日を2組入れてあるので、枝番 001 / 002 の動作も確認できる
-- ---------------------------------------------------------------------
with ins as (
  insert into public.pesticide_master
    (product_name, ingredient, storage_location, container_type,
     arrival_date, expiry_date, initial_weight, current_weight)
  values
    ('ラウンドアップ マックスロード', 'グリホサートカリウム塩 48%',
     '第1倉庫 A-1棚', '1L ポリ容器',
     public.today_jst() - 25, public.today_jst() + 420, 1.000, 1.000),

    ('ダコニール1000', 'TPN（ジクロフルアニド）40%',
     '第1倉庫 B-2棚', '1L ポリ容器',
     public.today_jst() - 12, public.today_jst() + 150, 2.000, 2.000),

    ('スミチオン乳剤', 'MEP（マラソン）50%',
     '第2倉庫 C-1棚', '1L ポリ容器',
     public.today_jst() - 12, public.today_jst() + 72, 1.000, 1.000),

    ('トレボン乳剤', 'エトフェンプロックス 10%',
     '第2倉庫 C-2棚', '500mL ポリ容器',
     public.today_jst() - 25, public.today_jst() + 21, 0.500, 0.500),

    ('モスピラン水溶剤', 'ジノテフラン 20%',
     '第1倉庫 A-2棚', '500g 袋',
     public.today_jst() - 60, public.today_jst() - 18, 1.000, 1.000)
  returning id, product_name
)
insert into seed_lots (product_name, id)
select product_name, id from ins;

-- ---------------------------------------------------------------------
-- 使用履歴（10件）
--   使用量 = 作業前重量 - 作業後重量 （DB が自動計算）
--   現在重量 = 最新の作業後重量    （DB が自動反映）
-- ---------------------------------------------------------------------
insert into public.pesticide_usage
  (pesticide_id, usage_date, worker, checker, weight_before, weight_after, remarks)
select
  l.id, v.usage_date, v.worker, v.checker, v.before, v.after, v.remarks
from (values
  -- ラウンドアップ（1.000 L）
  ('ラウンドアップ マックスロード', public.today_jst() - 20, '佐藤 健一', '山田 正', 1.000, 0.800, 'トマト圃場 畦畔除草'),
  ('ラウンドアップ マックスロード', public.today_jst() - 6,  '佐藤 健一', '山田 正', 0.800, 0.500, '第2圃場 畦畔除草'),

  -- ダコニール1000（2.000 L）
  ('ダコニール1000', public.today_jst() - 10, '鈴木 美咲', '山田 正', 2.000, 1.500, '施設トマト 灰色かび病'),
  ('ダコニール1000', public.today_jst() - 5,  '鈴木 美咲', '山田 正', 1.500, 1.200, '施設トマト 追加防除'),
  ('ダコニール1000', public.today_jst() - 2,  '高橋 亮',   '山田 正', 1.200, 1.000, '育苗ハウス'),

  -- スミチオン乳剤（1.000 L）→ 在庫不足のデモ
  ('スミチオン乳剤', public.today_jst() - 8, '田中 浩', '山田 正', 1.000, 0.200, '水稲 カメムシ防除'),
  ('スミチオン乳剤', public.today_jst() - 3, '田中 浩', '山田 正', 0.200, 0.150, '水稲 追加防除'),

  -- トレボン乳剤（0.500 L）
  ('トレボン乳剤', public.today_jst() - 4, '高橋 亮', '山田 正', 0.500, 0.450, 'キャベツ アオムシ防除'),
  ('トレボン乳剤', public.today_jst() - 1, '高橋 亮', '山田 正', 0.450, 0.400, 'キャベツ 追加防除'),

  -- モスピラン水溶剤（1.000 kg / 期限切れのデモ）
  ('モスピラン水溶剤', public.today_jst() - 30, '佐藤 健一', '山田 正', 1.000, 0.700, 'きゅうり アブラムシ防除')
) as v (product_name, usage_date, worker, checker, before, after, remarks)
join seed_lots l on l.product_name = v.product_name;

-- ---------------------------------------------------------------------
-- 投入結果の確認（SQL Editor の「Results」に表示されます）
-- ---------------------------------------------------------------------
select
  (select count(*) from public.pesticide_master) as master_rows,
  (select count(*) from public.pesticide_usage)  as usage_rows,
  (select count(*) from public.pesticide_audit_log) as audit_rows;

select lot_id, product_name, initial_weight, current_weight, status, expiry_date
from public.v_inventory
order by expiry_date;

commit;
