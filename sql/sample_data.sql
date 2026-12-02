-- =====================================================================
-- 農薬在庫管理システム v1.1.0
-- sample_data.sql（サンプルデータ）
--
-- database_schema.sql を実行したあと、SQL Editor にこのファイルを貼り付けて
-- 実行してください。農薬7件・防除記録3件・使用履歴11件が入ります。
--
-- 既にデータが入っている場合は何もしません（二重投入を防ぐ）。
-- サンプルを入れ直したいときは、先に
--   delete from public.spray_record;         -- 明細・使用履歴も cascade
--   delete from public.pesticide_usage;
--   delete from public.pesticide_master;
-- を実行してからこのファイルを流してください。
-- =====================================================================

do $$
declare
  v_count integer;
  v_daco uuid; v_sumi uuid; v_coro uuid; v_affe uuid; v_ben uuid; v_zima uuid; v_mala uuid;
  v_sr1 uuid; v_sr2 uuid; v_sr3 uuid;
begin
  select count(*) into v_count from public.pesticide_master;
  if v_count > 0 then
    raise notice 'サンプルデータは投入済みです（農薬マスター % 件）。', v_count;
    return;
  end if;

  -- ---------------------------------------------------------------- 希釈倍率マスター
  insert into public.dilution_master
    (product_name, standard_dilution_min, standard_dilution_max, chemical_type, usage_timing, notes)
  values
    ('ダコニール1000',        600,  1000, '殺菌剤',   '発病前〜発生初期', '水和剤。展着剤を加用すると効果的'),
    ('スミチオン乳剤',       1000,  2000, '殺虫剤',   '発生初期',         '有機リン系。ミツバチへの影響に注意'),
    ('コロマイト乳剤',       1000,  2000, '殺ダニ剤', '発生初期',         '気門封鎖型。卵に対する効果は低い'),
    ('アフェットフロアブル', 2000,  4000, '殺虫剤',   '発生初期',         'ハスモンヨトウ・コナガに有効'),
    ('ベンレート水和剤',     1000,  2000, '殺菌剤',   '発病前',           '耐性菌が出やすいので年2回まで'),
    ('ジマンダイセン水和剤',  600,  1000, '殺菌剤',   '発病前〜発生初期', '保護殺菌剤。散布ムラに注意'),
    ('マラソン乳剤',         1000,  2000, '殺虫剤',   '発生初期',         'アブラムシ類に有効');

  -- ---------------------------------------------------------------- 農薬マスター（7件）
  insert into public.pesticide_master
    (product_name, ingredient, storage_location, container_type, arrival_date,
     expiry_date, initial_weight, current_weight, status)
  values
    ('ダコニール1000', 'TPN（ジクロフルアニド）40%', '第1倉庫 B-2棚', '1L ポリ容器',
     date '2026-04-01', date '2028-03-31', 1.000, 1.000, '未使用')
  returning id into v_daco;

  insert into public.pesticide_master
    (product_name, ingredient, storage_location, container_type, arrival_date,
     expiry_date, initial_weight, current_weight, status)
  values
    ('スミチオン乳剤', 'MEP（マラソン）50%', '第2倉庫 冷暗所', '1L 瓶',
     date '2026-04-01', date '2027-09-30', 1.000, 1.000, '未使用')
  returning id into v_sumi;

  insert into public.pesticide_master
    (product_name, ingredient, storage_location, container_type, arrival_date,
     expiry_date, initial_weight, current_weight, status)
  values
    ('コロマイト乳剤', 'ミルベメクチン 2%', '第1倉庫 A-1棚', '500mL 瓶',
     date '2026-05-10', date '2027-05-09', 0.500, 0.500, '未使用')
  returning id into v_coro;

  insert into public.pesticide_master
    (product_name, ingredient, storage_location, container_type, arrival_date,
     expiry_date, initial_weight, current_weight, status)
  values
    ('アフェットフロアブル', 'フルベンジアミド 10%', '第1倉庫 A-2棚', '250mL 瓶',
     date '2026-05-10', date '2028-05-09', 0.250, 0.250, '未使用')
  returning id into v_affe;

  insert into public.pesticide_master
    (product_name, ingredient, storage_location, container_type, arrival_date,
     expiry_date, initial_weight, current_weight, status)
  values
    ('ベンレート水和剤', 'ベノミル 50%', '第2倉庫 薬品棚', '500g 袋',
     date '2026-06-15', date '2026-12-20', 0.500, 0.500, '未使用')
  returning id into v_ben;

  insert into public.pesticide_master
    (product_name, ingredient, storage_location, container_type, arrival_date,
     expiry_date, initial_weight, current_weight, status)
  values
    ('ジマンダイセン水和剤', 'マンゼブ 75%', '第3倉庫 棚上', '1kg 袋',
     date '2026-09-01', date '2027-08-31', 2.000, 2.000, '未使用')
  returning id into v_zima;

  insert into public.pesticide_master
    (product_name, ingredient, storage_location, container_type, arrival_date,
     expiry_date, initial_weight, current_weight, status)
  values
    ('マラソン乳剤', 'マラソン 50%', '第1倉庫 A-3棚', '300mL 瓶',
     date '2026-10-20', date '2027-10-19', 0.300, 0.300, '未使用')
  returning id into v_mala;

  -- ---------------------------------------------------------------- 手動入力の使用履歴（4件）
  insert into public.pesticide_usage
    (pesticide_id, usage_date, field_name, worker, checker, chemical_type,
     standard_dilution, actual_dilution, used_weight, usage_count, remarks, source)
  values
    (v_daco, date '2026-09-20', '第1ほ場 ハウスA', '佐藤 健一', '鈴木 美咲', '殺菌剤',
     1000, 1000, 0.100, 1, '定植後の予防散布', 'manual'),
    (v_sumi, date '2026-10-05', '第2ほ場 ハウスB', '田中 一郎', '高橋 由紀', '殺虫剤',
     1000, 1500, 0.250, 1, 'アブラムシ防除', 'manual'),
    (v_coro, date '2026-10-28', '第1ほ場 ハウスA', '佐藤 健一', '鈴木 美咲', '殺ダニ剤',
     2000, 2000, 0.200, 2, 'ハダニ密度上昇のため', 'manual'),
    (v_mala, date '2026-11-02', '第3ほ場 露地', '山本 大輔', '中村 彩', '殺虫剤',
     1000, 1000, 0.050, 1, 'アブラムシスポット散布', 'manual');

  -- ---------------------------------------------------------------- 防除記録（3件）
  -- 保存関数を使うことで、投入薬量計算・使用履歴生成・在庫減算が実際の画面と同じ経路で走る
  insert into public.spray_record (spray_date, field_name, house_name, worker, checker, total_spray_volume_l, remarks)
  values (date '2026-11-05', '第1ほ場', 'ハウスA', '佐藤 健一', '鈴木 美咲', 300, 'うどんこ病・ハダニ同時防除')
  returning id into v_sr1;

  insert into public.spray_record (spray_date, field_name, house_name, worker, checker, total_spray_volume_l, remarks)
  values (date '2026-11-15', '第2ほ場', 'ハウスB', '田中 一郎', '高橋 由紀', 200, '灰色かび病予防')
  returning id into v_sr2;

  insert into public.spray_record (spray_date, field_name, house_name, worker, checker, total_spray_volume_l, remarks)
  values (date '2026-11-25', '第3ほ場', '露地', '山本 大輔', '中村 彩', 500, 'べと病予防（収穫前）')
  returning id into v_sr3;

  -- 明細と使用履歴は本番と同じ save_spray_record() で作る
  -- （id を渡すと「更新」として明細・使用履歴を作り直し、在庫を再計算する）
  perform public.save_spray_record(
    jsonb_build_object('id', v_sr1, 'spray_date', '2026-11-05', 'field_name', '第1ほ場',
      'house_name', 'ハウスA', 'worker', '佐藤 健一', 'checker', '鈴木 美咲',
      'total_spray_volume_l', 300, 'remarks', 'うどんこ病・ハダニ同時防除'),
    jsonb_build_array(
      jsonb_build_object('pesticide_id', v_coro, 'standard_dilution', 2000, 'actual_dilution', 2000,
                         'usage_count', 2, 'chemical_type', '殺ダニ剤'),
      jsonb_build_object('pesticide_id', v_affe, 'standard_dilution', 2000, 'actual_dilution', 2000,
                         'usage_count', 2, 'chemical_type', '殺虫剤')));

  perform public.save_spray_record(
    jsonb_build_object('id', v_sr2, 'spray_date', '2026-11-15', 'field_name', '第2ほ場',
      'house_name', 'ハウスB', 'worker', '田中 一郎', 'checker', '高橋 由紀',
      'total_spray_volume_l', 200, 'remarks', '灰色かび病予防'),
    jsonb_build_array(
      jsonb_build_object('pesticide_id', v_daco, 'standard_dilution', 600, 'actual_dilution', 600,
                         'usage_count', 3, 'chemical_type', '殺菌剤'),
      jsonb_build_object('pesticide_id', v_sumi, 'standard_dilution', 1000, 'actual_dilution', 1000,
                         'usage_count', 2, 'chemical_type', '殺虫剤'),
      jsonb_build_object('pesticide_id', v_ben, 'standard_dilution', 1000, 'actual_dilution', 1000,
                         'usage_count', 2, 'chemical_type', '殺菌剤')));

  perform public.save_spray_record(
    jsonb_build_object('id', v_sr3, 'spray_date', '2026-11-25', 'field_name', '第3ほ場',
      'house_name', '露地', 'worker', '山本 大輔', 'checker', '中村 彩',
      'total_spray_volume_l', 500, 'remarks', 'べと病予防（収穫前）'),
    jsonb_build_array(
      jsonb_build_object('pesticide_id', v_zima, 'standard_dilution', 600, 'actual_dilution', 600,
                         'usage_count', 3, 'chemical_type', '殺菌剤'),
      jsonb_build_object('pesticide_id', v_daco, 'standard_dilution', 1000, 'actual_dilution', 1000,
                         'usage_count', 2, 'chemical_type', '殺菌剤')));

  raise notice 'サンプルデータを投入しました（農薬7件・防除記録3件・使用履歴11件）。';
end $$;

-- =====================================================================
-- 補足: サンプル投入後のおおよその在庫
--   ダコニール1000      1.000 → 0.067（在庫不足）
--   スミチオン乳剤      1.000 → 0.550
--   コロマイト乳剤      0.500 → 0.150
--   アフェットフロアブル 0.250 → 0.100
--   ベンレート水和剤    0.500 → 0.300（期限 2026-12-20／赤）
--   ジマンダイセン水和剤 2.000 → 1.167
--   マラソン乳剤        0.300 → 0.250
-- =====================================================================


-- =====================================================================
-- v1.3.0：サンプルの防除記録は在庫減算済みの「作業完了」として扱う
-- =====================================================================
do $$
declare
  r record;
begin
  for r in
    select s.id
      from public.spray_record s
     where s.status <> '作業完了'
       and not exists (select 1 from public.pesticide_usage u where u.spray_record_id = s.id)
  loop
    perform public.apply_spray_completion(r.id);
    update public.spray_record
       set status = '作業完了', status_updated_at = now(),
           completed_at = coalesce(completed_at, now())
     where id = r.id;
  end loop;
  raise notice 'サンプル防除記録を作業完了にしました';
end $$;
