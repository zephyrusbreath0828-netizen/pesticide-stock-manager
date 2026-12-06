/**
 * Excel 取込・テンプレート（.xlsx / .xls）
 *
 * シート「農薬リスト」の4行目を見出し、5行目からデータとして読む。
 * ロットIDは YYYYMMDD-001 形式（入荷日ごとの連番）で採番する。
 *
 * 依存: assets/vendor/xlsx.full.min.js（SheetJS CE 0.20.3 / Apache-2.0）
 */

import { normalizeUnit } from './config.js';

export const SHEET_NAME = '農薬リスト';
export const HEADER_ROW = 4;
export const DATA_START_ROW = 5;

const VENDOR_PATH = './assets/vendor/xlsx.full.min.js';
let xlsxPromise = null;

/** SheetJS を遅延読み込みする（取込・Excel出力を初めて使うときだけ）。 */
export function loadXlsx() {
  if (typeof window !== 'undefined' && window.XLSX) return Promise.resolve(window.XLSX);
  if (xlsxPromise) return xlsxPromise;
  xlsxPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = VENDOR_PATH;
    script.async = true;
    script.onload = () => (window.XLSX
      ? resolve(window.XLSX)
      : reject(new Error('Excel エンジンを初期化できませんでした。')));
    script.onerror = () => reject(new Error(
      'Excel エンジン（assets/vendor/xlsx.full.min.js）を読み込めませんでした。ファイルの配置を確認してください。'));
    document.head.appendChild(script);
  });
  return xlsxPromise;
}

export const FIELDS = [
  { key: 'product_name',   label: '農薬名',     aliases: ['農薬名', '品名', '商品名', '製品名'], required: true },
  { key: 'ingredient',     label: '有効成分',   aliases: ['有効成分', '成分', '有効成分名'] },
  { key: 'chemical_type',  label: '薬剤種類',   aliases: ['薬剤種類', '農薬種類', '種類', '分類', '剤型分類'] },
  { key: 'hazard_type',    label: '法規区分',   aliases: ['法規区分', '危険物区分', '劇物区分', '毒物区分', '区分'] },
  { key: 'business_office', label: '所在事業所', aliases: ['所在事業所', '事業所'] },
  { key: 'container_volume', label: '容器記載容量', aliases: ['容器記載重量容量', '容器記載重量', '容器記載容量'] },
  { key: 'inventory_date', label: '棚卸年月日', aliases: ['棚卸年月日', '棚卸日'] },
  { key: 'purchaser', label: '購入者', aliases: ['購入者', '購入担当'] },
  { key: 'registration_no', label: '登録番号', aliases: ['農薬登録番号等', '農薬登録番号', '登録番号'] },
  { key: 'cas_no', label: 'CAS No', aliases: ['CASNo', 'CAS'] },
  { key: 'sds_available', label: 'SDS入手', aliases: ['SDS入手', 'SDS'] },
  { key: 'poison_category', label: '毒劇物', aliases: ['毒劇物', '毒物劇物', '毒劇物区分'] },
  { key: 'poison_appendix2', label: '劇物別表第2', aliases: ['劇物別表第2'] },
  { key: 'poison_appendix2_94', label: '劇物別表第2-94', aliases: ['劇物別表第2-94'] },
  { key: 'prtr_type', label: 'PRTR種別', aliases: ['PRTR種別'] },
  { key: 'prtr_law_no', label: 'PRTR政令番号', aliases: ['PRTR政令番号'] },
  { key: 'prtr_mgmt_no', label: 'PRTR管理番号', aliases: ['PRTR管理番号'] },
  { key: 'fire_service_act', label: '消防法', aliases: ['消防法'] },
  { key: 'special_rule', label: '特化則', aliases: ['特化則'] },
  { key: 'organic_rule', label: '有機則', aliases: ['有機則'] },
  { key: 'risk_assessment', label: 'リスクアセスメント', aliases: ['リスクアセスメント'] },
  { key: 'jisui', label: '事推', aliases: ['事推'] },
  { key: 'ghs_flame', label: 'GHS炎', aliases: ['炎'] },
  { key: 'ghs_flame_over', label: 'GHS炎上の炎', aliases: ['炎上の炎'] },
  { key: 'ghs_explosion', label: 'GHS爆弾', aliases: ['爆弾の爆発'] },
  { key: 'ghs_corrosive', label: 'GHS腐食性', aliases: ['腐食性'] },
  { key: 'ghs_gas_cyl', label: 'GHSガス', aliases: ['ガスボンベ'] },
  { key: 'ghs_skull', label: 'GHSどくろ', aliases: ['どくろ'] },
  { key: 'ghs_exclamation', label: 'GHS感嘆符', aliases: ['感嘆符'] },
  { key: 'ghs_environment', label: 'GHS環境', aliases: ['環境'] },
  { key: 'ghs_health', label: 'GHS健康有害性', aliases: ['健康有害性'] },

  { key: 'loc1',           label: '所在①',      aliases: ['所在1', '所在'] },
  { key: 'loc2',           label: '所在②',      aliases: ['所在2'] },
  { key: 'loc3',           label: '所在③',      aliases: ['所在3'] },
  { key: 'container_type', label: '単位',       aliases: ['単位', '容器', '保管容器', '単位容器'] },
  { key: 'arrival_date',   label: '購入年月日', aliases: ['購入年月日', '入荷年月日', '購入日', '入荷日'], required: true },
  { key: 'expiry_date',    label: '有効期限',   aliases: ['有効期限', '期限', '有効期限日'], required: true },
  { key: 'initial_weight', label: '購入時重量', aliases: ['購入時重量', '入荷重量', '初期重量', '購入重量'], required: true },
  { key: 'current_weight', label: '棚卸時重量', aliases: ['棚卸時重量', '現在重量', '在庫重量', '棚卸重量'] },
];

export const LABELS = Object.fromEntries(FIELDS.map((f) => [f.key, f.label]));

/* ------------------------------------------------------------------ 薬剤種類 */
/** 選択値に無い表記ゆれを吸収する。空欄・不明は「未分類」（取込エラーにしない） */
export const CHEMICAL_TYPE_VALUES = ['殺虫剤', '殺菌剤', '殺ダニ剤', '殺虫殺菌剤', '除草剤', '展着剤',
  '植物成長調整剤', '土壌消毒剤', 'その他', '未分類'];

/** 法規区分の選択肢 */
export const HAZARD_VALUES = ['普通物', '危険物', '劇物', '毒物', '未分類'];

export function normalizeChemicalType(value) {
  const t = norm(value);
  if (!t) return '未分類';
  if (CHEMICAL_TYPE_VALUES.includes(t)) return t;
  if (/殺虫殺菌|殺菌殺虫/.test(t)) return '殺虫殺菌剤';
  if (/殺ダニ|ダニ/.test(t)) return '殺ダニ剤';
  if (/殺虫/.test(t)) return '殺虫剤';
  if (/殺菌|抗菌|ボルドー/.test(t)) return '殺菌剤';
  if (/除草/.test(t)) return '除草剤';
  if (/展着|展延|浸透/.test(t)) return '展着剤';
  if (/植調|成長調整|植物ホルモン|調整剤/.test(t)) return '植物成長調整剤';
  if (/土壌|くん蒸|燻蒸/.test(t)) return '土壌消毒剤';
  if (/混用|資材/.test(t)) return '混用資材';
  if (/その他|他/.test(t)) return 'その他';
  return '未分類';
}


/* ------------------------------------------ v1.7.6 照合キー（正規化） */
/**
 * 農薬名の照合キー。
 * 前後空白除去 → 全角/半角統一(NFKC) → 全空白(全角含む)・改行・タブ除去 →
 * 括弧とその中身除去 → 記号除去 → 英字大小統一 → 容量/単位の末尾除去
 */
export function nameKey(value) {
  if (value === null || value === undefined) return '';
  let t = String(value).normalize('NFKC');
  t = t.replace(/[\r\n\t]/g, ' ');
  t = t.replace(/[\s\u3000]+/g, '');
  t = t.replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '');
  t = t.replace(/[、,，.．。・:：;；'"“”‘’!！?？#＃*※\-ー‐–—_/／\\|｜]/g, '');
  t = t.toLowerCase();
  t = t.replace(/(\d+(?:\.\d+)?)(?:ml|l|kg|g|cc|ℓ|㍑|㌘|㌔)$/i, '');
  return t.trim();
}

/** ロットIDの照合キー（全角/半角統一・空白除去・大小統一） */
export function lotKey(value) {
  if (value === null || value === undefined) return '';
  return String(value).normalize('NFKC').replace(/[\s\u3000]+/g, '').toUpperCase();
}

/** 2文字グラムの一致率（0〜1）。表記ゆれ候補の提示に使う。 */
export function similarity(a, b) {
  const x = nameKey(a); const y = nameKey(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) {
    return Math.min(x.length, y.length) / Math.max(x.length, y.length) * 0.95 + 0.05;
  }
  const gram = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i += 1) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  };
  const ga = gram(x); const gb = gram(y);
  let inter = 0; let total = 0;
  ga.forEach((n, g) => { total += n; inter += Math.min(n, gb.get(g) || 0); });
  gb.forEach((n) => { total += n; });
  return total ? (2 * inter) / total : 0;
}

/** 法規区分の表記ゆれを吸収する（空欄・不明は「未分類」） */
export function normalizeHazardType(value) {
  const t = norm(value);
  if (!t) return '未分類';
  if (HAZARD_VALUES.includes(t)) return t;
  if (/普通|普通物/.test(t)) return '普通物';
  if (/危険/.test(t)) return '危険物';
  if (/劇物|劇/.test(t)) return '劇物';
  if (/毒物|毒/.test(t)) return '毒物';
  return '未分類';
}

/* ------------------------------------------------------------------ 正規化 */
export function norm(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .normalize('NFKC')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[：:*※]+$/g, '')
    .trim();
}

function aliasesOf(field) { return field.aliases.map(norm); }

export function mapColumns(headerCells) {
  const cols = {};
  const found = {};
  (headerCells || []).forEach((cell, index) => {
    const text = norm(cell);
    if (!text) return;
    for (const field of FIELDS) {
      if (cols[field.key] !== undefined) continue;
      if (aliasesOf(field).includes(text)) {
        cols[field.key] = index;
        found[field.key] = String(cell).trim();
      }
    }
  });
  return { cols, found };
}

/* ------------------------------------------------------------------ 値 */
const pad = (n) => String(n).padStart(2, '0');
const round6 = (n) => Math.round(Number(n) * 1e6) / 1e6;

function ymd(year, month, day) {
  if (!(year >= 1900 && year <= 2999) || !(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${pad(month)}-${pad(day)}`;
}

export function toISODate(value, XLSX) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return ymd(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 1 || value > 2958465) return null;
    const parts = XLSX && XLSX.SSF ? XLSX.SSF.parse_date_code(value) : null;
    if (!parts) {
      const ms = Math.round((value - 25569) * 86400000);
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    }
    return ymd(parts.y, parts.m, parts.d);
  }
  const text = norm(value).replace(/[年月]/g, '/').replace(/日/g, '').replace(/[.\-]/g, '/');
  let m = text.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = text.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  return null;
}

export function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = norm(value)
    .replace(/,/g, '')
    .replace(/(kg|ml|mg|g|l|ℓ|個|本|袋|缶|枚|箱)$/i, '')
    .replace(/[％%]/g, '');
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

const round3 = (n) => Math.round(n * 1000) / 1000;

/* ------------------------------------------------------------------ 解析 */
export async function parseFile(file) {
  const XLSX = await loadXlsx();
  const buffer = await file.arrayBuffer();
  const wb = XLSX.read(buffer, { type: 'array', cellDates: true });
  const result = parseSheet(XLSX, wb);
  result.fileName = file.name;
  result.fileSize = file.size;
  return result;
}

export function parseSheet(XLSX, workbook) {
  const sheetNames = (workbook.SheetNames || []).slice();
  const target = sheetNames.find((n) => norm(n) === norm(SHEET_NAME))
    || sheetNames.find((n) => norm(n).startsWith(norm(SHEET_NAME)));

  if (!target) {
    throw new Error(`シート「${SHEET_NAME}」が見つかりません。${sheetNames.length
      ? `このブックのシートは「${sheetNames.join('」「')}」です。`
      : 'シートが1枚もありません。'}`);
  }

  const matrix = XLSX.utils.sheet_to_json(workbook.Sheets[target], {
    header: 1, raw: true, blankrows: true, defval: null,
  });
  const { cols, found } = mapColumns(matrix[HEADER_ROW - 1] || []);

  const missing = FIELDS.filter((f) => f.required && cols[f.key] === undefined);
  if (missing.length) {
    throw new Error(`${HEADER_ROW}行目の見出しに「${missing.map((f) => f.label).join('」「')}」が見つかりません。`
      + `シート「${SHEET_NAME}」の${HEADER_ROW}行目に見出しを入れてください。`);
  }

  const records = [];
  let totalRows = 0;

  for (let i = DATA_START_ROW - 1; i < matrix.length; i += 1) {
    const row = matrix[i] || [];
    const pick = (key) => (cols[key] === undefined ? null : row[cols[key]]);
    if (FIELDS.every((f) => {
      const v = pick(f.key);
      return v === null || v === undefined || String(v).trim() === '';
    })) continue;

    totalRows += 1;
    const errors = [];
    const warnings = [];

    const name = pick('product_name');
    const productName = name === null || name === undefined ? '' : String(name).trim();
    const arrival = toISODate(pick('arrival_date'), XLSX);
    const expiry = toISODate(pick('expiry_date'), XLSX);
    const initial = toNumber(pick('initial_weight'));
    const currentRaw = toNumber(pick('current_weight'));
    // v1.7.6 重量の単位は「購入時重量」「棚卸時重量」の右隣の列を参照（勝手な換算はしない）
    const wUnitInitial = unitOf('initial_weight') || unitOf('container_volume') || '';
    const wUnitCurrent = unitOf('current_weight') || wUnitInitial;
    const kgScale = (u) => ((u === 'g' || u === 'mL') ? 0.001 : 1);

    const location = [pick('loc1'), pick('loc2'), pick('loc3')]
      .map((v) => (v === null || v === undefined ? '' : String(v).trim()))
      .filter(Boolean).join(' ');
    const text = (key) => {
      const v = pick(key);
      return v === null || v === undefined ? '' : String(v).trim();
    };
    // v1.8.4 取込時に kg → g、L → mL へ換算して保存する（表示も g / mL に統一）
    const baseU = (u) => (u === 'kg' ? 'g' : u === 'L' ? 'mL' : u);
    const baseV = (v, u) => (v === null || v === undefined ? v
      : (u === 'kg' || u === 'L') ? round3(Number(v) * 1000) : v);

    // 容器記載重量/容量の右隣に単位（g / ml / L 等）が入っている
    const unitOf = (key) => {
      if (cols[key] === undefined) return '';
      const u = normalizeUnit(row[cols[key] + 1]);
      return ['mL', 'L', 'g', 'kg', 't'].includes(u) ? u : '';
    };

    if (!productName) errors.push('農薬名が空です');
    else if (productName.length > 120) errors.push('農薬名が120文字を超えています');
    if (!arrival) errors.push('購入年月日を読み取れません（例：2026/4/1）');
    if (!expiry) errors.push('有効期限を読み取れません（例：2027/3/31）');
    else if (arrival && expiry < arrival) errors.push('有効期限が購入年月日より前です');
    if (initial === null) errors.push('購入時重量が数値ではありません');
    else if (initial <= 0) errors.push('購入時重量が0以下です');

    let current = currentRaw;
    if (currentRaw === null) {
      current = initial;
      if (initial !== null && initial > 0) warnings.push('棚卸時重量が空欄のため購入時重量で補完');
    } else if (currentRaw < 0) {
      errors.push('棚卸時重量がマイナスです');
    } else if (initial !== null && initial > 0 && currentRaw > round3(initial)) {
      warnings.push('棚卸時重量が購入時重量を上回っています');
    }

    const weightOk = initial !== null && initial > 0 && current !== null && current >= 0;

    records.push({
      rowNo: i + 1,
      errors,
      warnings,
      valid: errors.length === 0,
      seq: null,
      lot_id: '',
      status: weightOk && round3(current) <= 0 ? '使用済' : '未使用',
      data: {
        product_name: productName,
        ingredient: text('ingredient'),
        chemical_type: normalizeChemicalType(text('chemical_type')),
        hazard_type: normalizeHazardType(text('hazard_type')),
        business_office: text('business_office'),
        container_volume: baseV(toNumber(text('container_volume')), unitOf('container_volume')),
        container_unit: baseU(unitOf('container_volume')),
        inventory_date: toISODate(text('inventory_date'), XLSX) || null,
        purchaser: text('purchaser'),
        registration_no: text('registration_no'),
        cas_no: text('cas_no'),
        sds_available: text('sds_available'),
        poison_category: text('poison_category'),
        poison_appendix2: text('poison_appendix2'),
        poison_appendix2_94: text('poison_appendix2_94'),
        prtr_type: text('prtr_type'),
        prtr_law_no: text('prtr_law_no'),
        prtr_mgmt_no: text('prtr_mgmt_no'),
        fire_service_act: text('fire_service_act'),
        special_rule: text('special_rule'),
        organic_rule: text('organic_rule'),
        risk_assessment: text('risk_assessment'),
        jisui: text('jisui'),
        ghs_flame: text('ghs_flame'),
        ghs_flame_over: text('ghs_flame_over'),
        ghs_explosion: text('ghs_explosion'),
        ghs_corrosive: text('ghs_corrosive'),
        ghs_gas_cyl: text('ghs_gas_cyl'),
        ghs_skull: text('ghs_skull'),
        ghs_exclamation: text('ghs_exclamation'),
        ghs_environment: text('ghs_environment'),
        ghs_health: text('ghs_health'),
        storage_location: location,
        container_type: text('container_type'),
        arrival_date: arrival || '',
        expiry_date: expiry || '',
        initial_weight: baseV(weightOk ? round3(initial) : null, wUnitInitial),
        current_weight: baseV(weightOk ? round3(current) : null, wUnitCurrent),
        // 元Excel値の控え（詳細画面の照合用）
        excel_initial_weight: initial === null ? null : round3(initial),
        excel_current_weight: current === null ? null : round3(current),
        excel_unit: wUnitInitial || '',
        unit: wUnitInitial || '',
      },
    });
  }

  const validCount = records.filter((r) => r.valid).length;
  return {
    sheetName: target, sheetNames, found, totalRows, records,
    validCount, errorCount: records.length - validCount,
  };
}

/* ------------------------------------------------------------------ ロットID */
/** 入荷日ごとの連番で YYYYMMDD-001 形式のロットIDを振る。 */
export function applyLotIds(records, startSeq = {}) {
  const counters = { ...startSeq };
  for (const record of records) {
    if (!record.valid) continue;
    const date = record.data.arrival_date;
    const next = (counters[date] || 0) + 1;
    counters[date] = next;
    record.seq = next;
    record.lot_id = `${date.replace(/-/g, '')}-${String(next).padStart(3, '0')}`;
  }
  return counters;
}

export function arrivalDates(records) {
  return Array.from(new Set(records.filter((r) => r.valid).map((r) => r.data.arrival_date)));
}

export function toPayload(records) {
  return records.filter((r) => r.valid).map((r) => ({
    lot_id: r.lot_id,
    arrival_seq: r.seq,
    status: r.status,
    product_name: r.data.product_name,
    ingredient: r.data.ingredient,
    chemical_type: r.data.chemical_type || '未分類',
    hazard_type: r.data.hazard_type || '未分類',
    business_office: r.data.business_office || '',
    container_volume: r.data.container_volume,
    container_unit: r.data.container_unit || '',
    unit: r.data.unit || r.data.source_unit || '',
    excel_initial_weight: r.data.excel_initial_weight,
    excel_current_weight: r.data.excel_current_weight,
    excel_unit: r.data.excel_unit || '',
    inventory_date: r.data.inventory_date,
    purchaser: r.data.purchaser || '',
    registration_no: r.data.registration_no || '',
    cas_no: r.data.cas_no || '',
    sds_available: r.data.sds_available || '',
    poison_category: r.data.poison_category || '',
    poison_appendix2: r.data.poison_appendix2 || '',
    poison_appendix2_94: r.data.poison_appendix2_94 || '',
    prtr_type: r.data.prtr_type || '',
    prtr_law_no: r.data.prtr_law_no || '',
    prtr_mgmt_no: r.data.prtr_mgmt_no || '',
    fire_service_act: r.data.fire_service_act || '',
    special_rule: r.data.special_rule || '',
    organic_rule: r.data.organic_rule || '',
    risk_assessment: r.data.risk_assessment || '',
    jisui: r.data.jisui || '',
    ghs_flame: r.data.ghs_flame || '',
    ghs_flame_over: r.data.ghs_flame_over || '',
    ghs_explosion: r.data.ghs_explosion || '',
    ghs_corrosive: r.data.ghs_corrosive || '',
    ghs_gas_cyl: r.data.ghs_gas_cyl || '',
    ghs_skull: r.data.ghs_skull || '',
    ghs_exclamation: r.data.ghs_exclamation || '',
    ghs_environment: r.data.ghs_environment || '',
    ghs_health: r.data.ghs_health || '',
    storage_location: r.data.storage_location,
    container_type: r.data.container_type,
    arrival_date: r.data.arrival_date,
    expiry_date: r.data.expiry_date,
    initial_weight: r.data.initial_weight,
    current_weight: r.data.current_weight,
  }));
}

/* ------------------------------------------ v1.7.6 GHSラベル取込 */
export const GHS_FIELDS = [
  { key: 'ghs_flame',       label: '炎',        aliases: ['炎'] },
  { key: 'ghs_flame_over',  label: '炎上の炎',  aliases: ['炎上の炎'] },
  { key: 'ghs_explosion',   label: '爆弾の爆発', aliases: ['爆弾の爆発', '爆発'] },
  { key: 'ghs_corrosive',   label: '腐食性',    aliases: ['腐食性'] },
  { key: 'ghs_gas_cyl',     label: 'ガスボンベ', aliases: ['ガスボンベ'] },
  { key: 'ghs_skull',       label: 'どくろ',    aliases: ['どくろ', 'ドクロ'] },
  { key: 'ghs_exclamation', label: '感嘆符',    aliases: ['感嘆符'] },
  { key: 'ghs_environment', label: '環境',      aliases: ['環境'] },
  { key: 'ghs_health',      label: '健康有害性', aliases: ['健康有害性'] },
];

/** 〇 / ○ / true / 有 を '〇' に、空・ー・× を '' に正規化する */
export function ghsMark(value) {
  const t = String(value === null || value === undefined ? '' : value).normalize('NFKC').trim();
  if (!t) return '';
  if (/^(ー|-|－|×|x|X|いいえ|なし|非該当)$/.test(t)) return '';
  if (/^[〇○◯]$/.test(t) || /^(true|有|あり|該当|yes|○)$/i.test(t)) return '〇';
  return t.slice(0, 10);
}

/**
 * 農薬リスト形式の Excel から GHS ラベルだけを読み取る。
 * 見出し行（4行目）の「炎／炎上の炎／…／健康有害性」を探して列を特定する。
 */
export async function parseGhsFile(file) {
  const XLSX = await loadXlsx();
  const buffer = await file.arrayBuffer();
  const wb = XLSX.read(buffer, { type: 'array', cellDates: true });
  return parseGhsSheet(XLSX, wb, file.name);
}

export function parseGhsSheet(XLSX, workbook, fileName = '') {
  const names = (workbook.SheetNames || []).slice();
  const sheetName = names.find((n) => norm(n) === norm(SHEET_NAME)) || names[0];
  const matrix = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], {
    header: 1, raw: true, blankrows: true, defval: null,
  });

  const ghsCols = {};
  let headerRow = -1;
  const limit = Math.min(12, matrix.length);
  for (let r = 0; r < limit && headerRow < 0; r += 1) {
    const hits = GHS_FIELDS.filter((f) => findColInRow(matrix[r] || [], f.aliases) >= 0);
    if (hits.length >= 3) {
      headerRow = r;
      hits.forEach((f) => { ghsCols[f.key] = findColInRow(matrix[r] || [], f.aliases); });
    }
  }
  if (headerRow < 0) throw new Error('GHSラベルの見出し（炎・炎上の炎・腐食性 など）が見つかりません。');

  const nameCol = findCol(matrix, NAME_HEADERS);
  if (!nameCol) throw new Error('「農薬名」の列が見つかりません。');

  const records = [];
  for (let i = headerRow + 1; i < matrix.length; i += 1) {
    const row = matrix[i] || [];
    const name = row[nameCol.col];
    if (!name || !String(name).trim()) continue;
    const marks = {};
    let on = 0;
    for (const f of GHS_FIELDS) {
      const col = ghsCols[f.key];
      const v = col === undefined ? '' : ghsMark(row[col]);
      marks[f.key] = v;
      if (v) on += 1;
    }
    records.push({ rowNo: i + 1, product_name: String(name).trim(), marks, on });
  }

  return { sheetName, headerRow: headerRow + 1, fileName,
           columns: GHS_FIELDS.filter((f) => ghsCols[f.key] !== undefined).map((f) => ({ key: f.key, label: f.label, letter: colLetter(ghsCols[f.key]) })),
           records, totalRows: records.length };
}

function findColInRow(cells, headers) {
  for (let c = 0; c < cells.length; c += 1) {
    const cell = norm(cells[c]);
    if (cell && headers.some((h) => cell === norm(h))) return c;
  }
  return -1;
}

/* ------------------------------------------------------------------ テンプレート */
export function buildTemplate(XLSX) {
  const header = ['農薬名', '有効成分', '薬剤種類', '所在①', '所在②', '所在③', '単位', '購入年月日', '有効期限', '購入時重量', '棚卸時重量'];
  const ws = XLSX.utils.aoa_to_sheet([
    ['農薬リスト'],
    ['農薬在庫管理システム｜一括取込テンプレート（v1.1.1）'],
    ['4行目は見出しです。5行目以降にデータを入力してください。日付は 2026/4/1 の形式、重量は g / mL で入力します（kg / L は取込時に g / mL へ換算します）。'],
    header,
  ]);
  ws['!cols'] = [{ wch: 22 }, { wch: 26 }, { wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 12 }];
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 10 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: 10 } },
    { s: { r: 2, c: 0 }, e: { r: 2, c: 10 } },
  ];

  const example = XLSX.utils.aoa_to_sheet([
    header,
    ['ダコニール1000', 'TPN 40%', '殺菌剤', '第1倉庫', 'B-2棚', '', '1L ポリ容器', '2026/4/1', '2028/3/31', 1, 0.8],
    ['スミチオン乳剤', 'MEP 50%', '殺虫剤', '第2倉庫', '冷暗所', '棚上', '500ml 瓶', '2026/5/10', '2027/5/9', 0.5, 0],
  ]);
  example['!cols'] = ws['!cols'];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, SHEET_NAME);
  XLSX.utils.book_append_sheet(wb, example, '記入例');
  return XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
}


/* ==================================================================
 * v1.7.6 薬剤種類の一括更新取込（Excel の B列「所在②」→ chemical_type）
 * ================================================================== */
// v1.7.6: 取込元は「所在②」（この Excel では B列）。左記の見出しが無ければ B列固定。
const TYPE_HEADERS = ['所在②', '所在2', '所在（2）', '所在(2)', '所在Ⅱ', '所在B'];
const STORAGE_HEADERS = [];
const LOT_HEADERS = ['ロットID', 'ロット', 'ロット番号', 'LOTID', 'LOT'];
const NAME_HEADERS = ['農薬名', '品名', '商品名', '製品名'];
const OPTIONAL_TYPE_FIELDS = [
  { key: 'ingredient',     headers: ['有効成分', '成分', '有効成分名'] },
  { key: 'loc1',           headers: ['所在①', '所在1'] },
  { key: 'loc2',           headers: STORAGE_HEADERS },
  { key: 'loc3',           headers: ['所在③', '所在3'] },
  { key: 'container_type', headers: ['単位', '容器', '保管容器'] },
  { key: 'arrival_date',   headers: ['購入年月日', '入荷年月日', '購入日', '入荷日'] },
  { key: 'expiry_date',    headers: ['有効期限', '期限', '有効期限日'] },
  { key: 'initial_weight', headers: ['購入時重量', '入荷重量', '初期重量', '購入重量'] },
  { key: 'current_weight', headers: ['棚卸時重量', '現在重量', '在庫重量'] },
];

/**
 * 「所在②」の値を chemical_type に変換する。
 * ・空欄 → 未分類
 * ・8分類／表記ゆれ → 正規の種類名
 * ・判別できない値（「第1倉庫」など）→ そのまま保存（切り詰め40文字）
 */
export function chemicalTypeFor(value) {
  if (value === null || value === undefined) return '未分類';
  const t = String(value).normalize('NFKC').replace(/[\s\u3000]+/g, ' ').trim();
  if (!t) return '未分類';
  const known = CHEMICAL_TYPE_VALUES.filter((v) => v !== '未分類');
  const direct = known.find((v) => norm(v) === norm(t));
  if (direct) return direct;
  const aliased = normalizeChemicalType(t);
  if (aliased !== '未分類') return aliased;
  return t.slice(0, 40);
}

function colLetter(index) {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/**
 * 1〜12行目から「所在②」の見出しを探して列番号を返す。
 * 見つからなければ B列（index 1）を種類列として使う（この Excel では 所在②＝B列）。
 */
function detectTypeHeader(matrix) {
  const limit = Math.min(12, matrix.length);
  for (let r = 0; r < limit; r += 1) {
    const row = matrix[r] || [];
    for (let c = 0; c < row.length; c += 1) {
      if (TYPE_HEADERS.some((h) => norm(row[c]) === norm(h))) {
        return { headerRow: r, col: c, label: `${colLetter(c)}列（${String(row[c]).trim()}）` };
      }
    }
  }
  return { headerRow: -1, col: 1, label: 'B列（「所在②」見出しなし）', fallback: true };
}

function findCol(matrix, headers, maxRow = 12) {
  const limit = Math.min(maxRow, matrix.length);
  for (let r = 0; r < limit; r += 1) {
    const row = matrix[r] || [];
    for (let c = 0; c < row.length; c += 1) {
      const cell = norm(row[c]);
      if (!cell) continue;
      if (headers.some((h) => cell === norm(h))) return { row: r, col: c };
    }
  }
  return null;
}

export async function parseTypeFile(file) {
  const XLSX = await loadXlsx();
  const buffer = await file.arrayBuffer();
  const wb = XLSX.read(buffer, { type: 'array', cellDates: true });
  const result = parseTypeSheet(XLSX, wb);
  result.fileName = file.name;
  result.fileSize = file.size;
  return result;
}

export function parseTypeSheet(XLSX, workbook) {
  const names = (workbook.SheetNames || []).slice();
  if (!names.length) throw new Error('シートが1枚もありません。');
  const sheetName = names.find((n) => norm(n) === norm(SHEET_NAME)) || names[0];
  const matrix = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], {
    header: 1, raw: true, blankrows: true, defval: null,
  });

  const type = detectTypeHeader(matrix);
  const lotCol = findCol(matrix, LOT_HEADERS);
  const nameCol = findCol(matrix, NAME_HEADERS);
  const extras = {};
  for (const f of OPTIONAL_TYPE_FIELDS) {
    const hit = findCol(matrix, f.headers);
    if (hit) extras[f.key] = hit.col;
  }
  const headerRow = type.headerRow >= 0
    ? type.headerRow
    : (lotCol ? lotCol.row : (nameCol ? nameCol.row : -1));
  let start = headerRow + 1;
  const pick = (row, col) => (col === undefined || col === null ? null : row[col]);

  // 取得した列一覧（見出し行の全セル＋先頭データ行のサンプル）
  const headerCells = headerRow >= 0 ? (matrix[headerRow] || []) : [];
  const sampleRow = (() => {
    for (let i = start; i < matrix.length; i += 1) {
      const row = matrix[i] || [];
      if (row.some((v) => v !== null && v !== undefined && String(v).trim() !== '')) return row;
    }
    return [];
  })();
  const columns = headerCells
    .map((h, i) => ({
      letter: colLetter(i),
      index: i,
      header: h === null || h === undefined ? '' : String(h).trim(),
      sample: sampleRow[i] === null || sampleRow[i] === undefined ? '' : String(sampleRow[i]).trim(),
    }))
    .filter((c) => c.header || c.sample);

  const records = [];
  for (let i = start; i < matrix.length; i += 1) {
    const row = matrix[i] || [];
    const lot = pick(row, lotCol && lotCol.col);
    const name = pick(row, nameCol && nameCol.col);
    const rawType = pick(row, type.col);
    const blank = [lot, name, rawType].every((v) => v === null || v === undefined || String(v).trim() === '');
    if (blank) continue;
    if (TYPE_HEADERS.some((h) => norm(rawType) === norm(h))) continue;
    if (LOT_HEADERS.some((h) => norm(rawType) === norm(h))) continue;
    if (['ロットID', '農薬名', '品名', '薬剤種類'].some((h) => norm(lot) === norm(h) || norm(name) === norm(h))) continue;

    records.push({
      rowNo: i + 1,
      lot_id: lot === null || lot === undefined ? '' : String(lot).trim(),
      product_name: name === null || name === undefined ? '' : String(name).trim(),
      raw_type: rawType,
      chemical_type: chemicalTypeFor(rawType),
      ingredient: pick(row, extras.ingredient) == null ? '' : String(pick(row, extras.ingredient)).trim(),
      storage_location: [extras.loc1, extras.loc2, extras.loc3]
        .map((c) => (c === undefined ? '' : String(pick(row, c) == null ? '' : pick(row, c)).trim()))
        .filter(Boolean).join(' '),
      container_type: pick(row, extras.container_type) == null ? '' : String(pick(row, extras.container_type)).trim(),
      arrival_date: extras.arrival_date === undefined ? null : toISODate(pick(row, extras.arrival_date), XLSX),
      expiry_date: extras.expiry_date === undefined ? null : toISODate(pick(row, extras.expiry_date), XLSX),
      initial_weight: extras.initial_weight === undefined ? null : toNumber(pick(row, extras.initial_weight)),
      current_weight: extras.current_weight === undefined ? null : toNumber(pick(row, extras.current_weight)),
    });
  }

  return {
    sheetName,
    headerRow: headerRow + 1,
    typeLabel: type.label,
    typeCol: type.col,
    lotCol: lotCol ? lotCol.col : -1,
    nameCol: nameCol ? nameCol.col : -1,
    typeFallback: !!type.fallback,
    columns,
    storageLabel: '',
    hasLotColumn: !!lotCol,
    hasNameColumn: !!nameCol,
    records,
    totalRows: records.length,
  };
}
