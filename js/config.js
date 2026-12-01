/**
 * アプリの設定値（接続情報は js/env.js に同梱しています）
 */

/** アプリのバージョン（画面表示用） */
export const APP_VERSION = '1.2.0';

/** 在庫不足と判定する割合（初期重量に対する現在重量）。DB 側の 0.2 と揃える。 */
export const LOW_STOCK_RATIO = 0.2;

/**
 * 重量の単位。拠点で kg / L のどちらかに統一してください。
 * 農薬マスターの入荷重量・現在在庫量・使用量はすべてこの単位で扱います。
 */
export const WEIGHT_UNIT = 'kg（=L）';

/** 投入薬量の表示単位に換算する係数（kg/L → mL/g は ×1000）。 */
export const DOSE_FACTOR = 1000;

/** 防除記録で指定できる薬剤の最大数 */
export const MAX_SPRAY_ITEMS = 3;

/** 薬剤種類の選択肢 */
export const CHEMICAL_TYPES = ['殺虫剤', '殺菌剤', '殺ダニ剤', '殺虫殺菌剤', '除草剤', 'その他'];
