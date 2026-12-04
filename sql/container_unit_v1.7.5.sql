-- =====================================================================
-- v1.7.5 容器の単位（g / mL）を既存データへ反映
--   ・農薬リストの「容器記載重量/容量」の右隣の単位を、農薬名で突き合わせて設定
--   ・DROP TABLE / TRUNCATE / DELETE なし（UPDATE のみ）
--   ・単位が未設定（空）の行だけ更新。何度実行しても同じ結果（冪等）
-- =====================================================================

-- 0) 実行前の分布
select coalesce(nullif(btrim(container_unit), ''), '(空欄)') as container_unit, count(*)
  from public.pesticide_master group by 1 order by 2 desc;

-- g（30品名）
update public.pesticide_master m
   set container_unit = 'g'
 where coalesce(btrim(m.container_unit), '') = ''
   and regexp_replace(btrim(m.product_name), '[\s\u3000]', '', 'g')
       in ('ICボルドー66D',
    'アドマイヤー顆粒水和剤',
    'アントラコール顆粒水和剤',
    'ウララDF',
    'エスマルクDF',
    'カリグリーン',
    'カンタスドライフロアブル',
    'ゲッター水和剤',
    'コルト顆粒水和剤',
    'コロマイト水和剤',
    'シグナムWDG',
    'ジャックポット顆粒水和剤',
    'ジーファイン水和剤',
    'スコア顆粒水和剤',
    'スピノエース顆粒水和剤',
    'ゼンターリ顆粒水和剤',
    'チェス顆粒水和剤',
    'トップジンM水和剤',
    'トリフミン水和剤',
    'ニマイバー水和剤',
    'ハーモメイト水溶剤',
    'パンチョTFジェット',
    'パンチョTF顆粒水和剤',
    'ファンタジスタ顆粒水和剤',
    'フーモン',
    'ベストガード水溶剤',
    'ベルクート水和剤',
    'ホライズンドライフロアブル',
    'ポリオキシンAL水溶剤「科研」',
    'モスピラン顆粒水溶剤');

-- mL（42品名）
update public.pesticide_master m
   set container_unit = 'mL'
 where coalesce(btrim(m.container_unit), '') = ''
   and regexp_replace(btrim(m.product_name), '[\s\u3000]', '', 'g')
       in ('アニキ乳剤',
    'アファーム乳剤',
    'アフェットフロアブル',
    'アベンジャーフロアブル',
    'アミスター20フロアブル',
    'キング９５マシン',
    'グレーシア乳剤',
    'コテツフロアブル',
    'コロマイト乳剤',
    'サフオイル乳剤',
    'サンクリスタル乳剤',
    'サンマイトフロアブル',
    'サンヨール乳剤',
    'ショウチノスケフロアブル',
    'ジュリボフロアブル',
    'スカッシュ',
    'スクレアフロアブル',
    'スターマイトフロアブル',
    'セイビアーフロアブル20',
    'ダコニール1000',
    'ダニオーテフロアブル',
    'ディアナSC',
    'トマトーンスプレー',
    'トランスフォームフロアブル',
    'ドライバー',
    'ノーモルト乳剤',
    'パレード20フロアブル',
    'ピタイチ',
    'フルピカフロアブル',
    'プレオフロアブル',
    'プレバソンフロアブル5',
    'ベネビアOD',
    'ベリマークSC',
    'ベルクートフロアブル',
    'ペンコゼブフロアブル',
    'ボタニガードES',
    'マイトコーネフロアブル',
    'マッチ乳剤',
    'モベントフロアブル',
    'ライメイフロアブル',
    'ラリー乳剤',
    'ランマンフロアブル');

-- L（3品名）
update public.pesticide_master m
   set container_unit = 'L'
 where coalesce(btrim(m.container_unit), '') = ''
   and regexp_replace(btrim(m.product_name), '[\s\u3000]', '', 'g')
       in ('サフオイル乳剤',
    'ムシラップ',
    '粘着くん液剤');

-- kg（1品名）
update public.pesticide_master m
   set container_unit = 'kg'
 where coalesce(btrim(m.container_unit), '') = ''
   and regexp_replace(btrim(m.product_name), '[\s\u3000]', '', 'g')
       in ('モスピラン粒剤');

-- 1) 検証：単位ごとの件数
select coalesce(nullif(btrim(container_unit), ''), '(空欄)') as container_unit, count(*)
  from public.pesticide_master group by 1 order by 2 desc;

-- 2) 単位が空のままのロット（必要なら個別に設定）
select product_name, lot_id, container_volume, container_unit
  from public.pesticide_master
 where coalesce(btrim(container_unit), '') = ''
 order by product_name;
