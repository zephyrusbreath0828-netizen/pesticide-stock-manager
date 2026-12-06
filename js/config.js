/**
 * アプリの設定値（接続情報は js/env.js に同梱しています）
 */

/** 保管場所の選択肢（v1.7.6） */
/** 散布場所の選択肢（v1.7.6） */
export const SPRAY_FIELDS = ['木沢', '神山'];

/**
 * 散布場所の表記ゆれを吸収する（v1.9.0）。
 * 「神 山」「神山　」「神山ハウス」はすべて「神山」として扱う。
 * 空白（半角・全角）を除去し、末尾の「ハウス」を落とした形が既知の場所と一致すればそれに寄せる。
 */
export function normalizeFieldName(name, known = []) {
  const n = String(name ?? '').replace(/[\s\u3000]+/g, '');
  if (!n) return '';
  const base = n.replace(/ハウス$/, '');
  if (known.includes(n)) return n;
  if (base && known.includes(base)) return base;
  return n;
}

/** 対象作物の選択肢（v1.7.6） */
export const TARGET_CROPS = ['アッケシソウ', 'いちご', 'きのこ', 'トマト'];

export const STORAGE_LOCATIONS = ['神山', '木沢'];

/** アクセスを許可するメールドメイン（このドメイン以外は登録・ログイン不可） */
export const ALLOWED_EMAIL_DOMAIN = 'setolas.co.jp';

/** アプリのバージョン（画面表示用） */
export const APP_VERSION = '1.9.1';
export const APP_BUILD = '1.7.6';

/** 在庫不足と判定する割合（購入時重量に対する現在在庫）。DB 側の 0.3 と揃える。 */
export const LOW_STOCK_RATIO = 0.3;
/** 在庫不足を知らせるしきい値（%） */
export const LOW_STOCK_PERCENT = Math.round(LOW_STOCK_RATIO * 100);

/**
 * 表示単位（v1.8.4）。農薬の在庫・使用量は g / mL に統一する。
 * kg / L での表示は行わない（値は toBaseUnit() で ×1000 して表示）。
 */
export const WEIGHT_UNIT = 'g / mL';

/** 正式単位（この2つ以外は表示しない） */
export const BASE_UNITS = ['g', 'mL'];

/** 単位を g / mL に寄せる（t → g） */
export function baseUnitOf(unit) {
  const u = normalizeUnit(unit);
  if (u === 'kg' || u === 't' || u === 'g') return 'g';
  if (u === 'L' || u === 'mL') return 'mL';
  return u || 'g';
}

/**
 * kg → g、L → mL に換算する（値も ×1000）。
 * DB は元Excelの数値をそのまま保持しているため、表示・取込の両方でここを通す。
 */
export function toBaseUnit(value, unit) {
  const n = Number(value);
  const v = Number.isFinite(n) ? n : 0;
  const u = normalizeUnit(unit);
  if (u === 'kg') return { value: v * 1000, unit: 'g' };
  if (u === 'L') return { value: v * 1000, unit: 'mL' };
  if (u === 't') return { value: v * 1000000, unit: 'g' };
  if (u === 'mL') return { value: v, unit: 'mL' };
  return { value: v, unit: 'g' };
}

/** 投入薬量の表示単位に換算する係数（kg/L → mL/g は ×1000）。 */
export const DOSE_FACTOR = 1000;

/** 単位の正規化（Excel の ml / ｍｌ / ℓ / ｇ 等を吸収） */
export function normalizeUnit(raw) {
  const t = String(raw === null || raw === undefined ? '' : raw).normalize('NFKC')
    .replace(/[\s.．]/g, '').toLowerCase();
  if (!t) return '';
  if (t === 'ml' || t === '㎖' || t === 'cc') return 'mL';
  if (t === 'l' || t === 'ℓ' || t === 'liter' || t === 'litre') return 'L';
  if (t === 'kg') return 'kg';
  if (t === 'g' || t === 'gram' || t === 'gr') return 'g';
  if (t === 't') return 't';
  return String(raw).trim().normalize('NFKC');
}

/**
 * 表示単位の決定（v1.7.6）
 *   1) Excel の「容器記載重量/容量」の単位を最優先
 *   2) 無ければ剤型（乳剤・フロアブル等＝液剤）から推定
 * 表示単位は g / mL / kg / L のいずれか。
 */
export function stockUnitOf(containerUnit, productName = '') {
  const u = baseUnitOf(containerUnit);
  if (u === 'mL' || u === 'g') return u;
  return /乳剤|フロアブル|液剤|ゾル|エアゾール|エマルジョン|油剤|サスペンション/.test(String(productName || ''))
    ? 'mL' : 'g';
}

/**
 * 農薬マスターの単位（v1.8.8）。実在する列の値を使う。
 * unit → source_unit → container_unit の順。空なら品名から g / mL を判定する。
 */
export function unitOfMaster(row) {
  if (!row) return 'g';
  const raw = row.unit ?? row.source_unit ?? row.container_unit ?? '';
  return stockUnitOf(raw, row.product_name || '');
}

/**
 * 表示値（v1.7.6）。DBは元Excelの数値をそのまま保持しているため換算しない。
 * （以前は kg 前提で ×1000 していたため 468.3 → 468300 になっていた）
 */
export function stockValue(value) {
  return Number(value || 0);
}

/** 表示用の数値（最大3桁・末尾0は落とす。Excel値と完全一致させる） */
export function fmtWeight(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return String(Number(n.toFixed(3)));
}

/* ---------------- 品名の並び順（v1.7.6） ----------------
 * あ→ん（五十音）→ 漢字など → アルファベット・数字
 * カタカナはひらがなに寄せて五十音順に並べる。
 */
const GOJUON = 'ぁあぃいぅうぇえぉおかがきぎくぐけげこごさざしじすずせぜそぞただちぢっつづてでとど'
  + 'なにぬねのはばぱひびぴふぶぷへべぺほぼぽまみむめもゃやゅゆょよらりるれろゎわゐゑをん';

function toHiragana(str) {
  return String(str || '').replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

/** 品名の並び替えキー { bucket, key } */
export function productSortKey(name) {
  const raw = String(name || '').normalize('NFKC').trim();
  const first = raw.charAt(0);
  let bucket = 1;                                  // 1=漢字など
  if (/[A-Za-z0-9]/.test(first)) bucket = 2;        // 2=英数字（日本語名の後）
  else if (/[ぁ-んァ-ヶー]/.test(first)) bucket = 0; // 0=かな
  const hira = toHiragana(raw);
  let key = '';
  for (const ch of hira) {
    const i = GOJUON.indexOf(ch);
    key += i >= 0 ? String(i).padStart(3, '0') : '999';
  }
  return { bucket, key };
}

/** 品名の比較（五十音 → 漢字 → 英数字、同順は ja ロケール） */
export function compareProductName(a, b) {
  const ka = productSortKey(a);
  const kb = productSortKey(b);
  if (ka.bucket !== kb.bucket) return ka.bucket - kb.bucket;
  if (ka.key !== kb.key) return ka.key < kb.key ? -1 : 1;
  return String(a || '').localeCompare(String(b || ''), 'ja');
}

/** 防除記録で指定できる薬剤の最大数 */
export const MAX_SPRAY_ITEMS = 3;

/** 薬剤種類（v1.7.6 正式分類） */
export const CHEMICAL_TYPES = ['殺虫剤', '殺菌剤', '殺ダニ剤', '殺虫殺菌剤', '除草剤',
                               '展着剤', '植物成長調整剤', '土壌消毒剤', 'その他'];

/** 旧バージョンで登録された値（表示のみ。新規選択肢には出さない） */
export const CHEMICAL_TYPE_LEGACY = ['植調剤', '混用資材'];

/** 法規区分（v1.7.6 新規） */
export const HAZARD_TYPES = ['普通物', '危険物', '劇物', '毒物'];
export const HAZARD_TYPES_ALL = [...HAZARD_TYPES, '未分類'];

/** 既存データ互換の「未分類」を含む一覧（一覧の絞り込み・表示用） */
export const CHEMICAL_TYPES_ALL = [...CHEMICAL_TYPES, ...CHEMICAL_TYPE_LEGACY, '未分類'];

export const UNCLASSIFIED = '未分類';

/* ---------------- 防除記録の状態（v1.3.0） ---------------- */
export const SPRAY_STATUSES = ['下書き', '承認待ち', '承認済', '作業完了'];

/** 進められる状態（差し戻しを含む） */
export const SPRAY_STATUS_FLOW = {
  '下書き': ['承認待ち'],
  '承認待ち': ['承認済', '下書き'],
  '承認済': ['作業完了', '承認待ち'],
  '作業完了': [],
};

/** 状態ごとに在庫が動くかどうか（画面の注記に使う） */
export const SPRAY_STATUS_NOTE = {
  '下書き': '在庫・使用履歴はまだ更新されません。',
  '承認待ち': '在庫・使用履歴はまだ更新されません。',
  '承認済': '在庫・使用履歴はまだ更新されません。',
  '作業完了': '保存すると在庫を減算し、使用履歴と使用台帳へ反映します。',
};

/* ---------------- 防除記録で選べるロット（v1.3.1） ---------------- */
/** 散布に使える在庫の状態（この2つだけ候補にする） */
export const LOT_SELECTABLE_STATUSES = ['未使用', '使用中'];

/** 候補から外す状態 */
export const LOT_EXCLUDED_STATUSES = ['使用済', '廃棄', '期限切れ'];

/** プルダウンの単位表記（在庫の重量単位に合わせる） */
export const LOT_STOCK_UNIT = 'mL/g';

/* ---------------- 防除記録の候補条件（v1.3.2） ---------------- */
/** 表示用の条件文（画面にそのまま出す） */
export const LOT_FILTER_TEXT = [
  "status in ('未使用', '使用中')",
  'current_weight > 0（在庫がある）',
  '期限切れでない（expiry_date が今日以降）',
];
