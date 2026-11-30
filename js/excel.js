/**
 * Excel 一括取込（.xlsx / .xls）
 *
 * 役割は「読む・検証する・ロットIDを組み立てる」まで。
 * 保存（Supabase への INSERT）は db.js / app.js が担当する。
 *
 * シート構成（既定）
 *   1〜3行目 : タイトル・説明（自由）
 *   4行目    : 見出し
 *   5行目〜  : データ
 *
 * 依存: assets/vendor/xlsx.full.min.js（SheetJS CE 0.20.3 / Apache-2.0）
 */

export const SHEET_NAME = '農薬リスト';
export const HEADER_ROW = 4;
export const DATA_START_ROW = 5;

const VENDOR_PATH = './assets/vendor/xlsx.full.min.js';

/** 列の対応表。aliases は NFKC 正規化後の文字列で比較する。 */
export const FIELDS = [
  { key: 'product_name',   label: '農薬名',     aliases: ['農薬名', '品名', '商品名', '製品名'], required: true },
  { key: 'ingredient',     label: '有効成分',   aliases: ['有効成分', '成分', '有効成分名'] },
  { key: 'loc1',           label: '所在①',      aliases: ['所在1', '所在'] },
  { key: 'loc2',           label: '所在②',      aliases: ['所在2'] },
  { key: 'loc3',           label: '所在③',      aliases: ['所在3'] },
  { key: 'container_type', label: '単位',       aliases: ['単位', '容器', '保管容器', '単位容器'] },
  { key: 'arrival_date',   label: '購入年月日', aliases: ['購入年月日', '入荷年月日', '購入日', '入荷日'], required: true },
  { key: 'expiry_date',    label: '有効期限',   aliases: ['有効期限', '期限', '有効期限日'], required: true },
  { key: 'initial_weight', label: '購入時重量', aliases: ['購入時重量', '入荷重量', '初期重量', '購入重量'], required: true },
  { key: 'current_weight', label: '棚卸時重量', aliases: ['棚卸時重量', '現在重量', '在庫重量', '棚卸重量'] },
];

const LABEL = Object.fromEntries(FIELDS.map((f) => [f.key, f.label]));

/* ------------------------------------------------------------------ 読み込み */
let xlsxPromise = null;

/** SheetJS を遅延読み込みする（取込画面を開いたときだけ）。 */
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
      'Excel エンジン（assets/vendor/xlsx.full.min.js）を読み込めませんでした。ファイルが配置されているか確認してください。'));
    document.head.appendChild(script);
  });
  return xlsxPromise;
}

/** ブラウザの File を読み取って解析する。 */
export async function parseFile(file) {
  const XLSX = await loadXlsx();
  const buffer = await file.arrayBuffer();
  const wb = XLSX.read(buffer, { type: 'array', cellDates: true });
  const result = parseSheet(XLSX, wb);
  result.fileName = file.name;
  result.fileSize = file.size;
  return result;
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

function aliasMap(field) {
  return field.aliases.map(norm);
}

/** 4行目の見出しから列位置を決める。 */
export function mapColumns(headerCells) {
  const cols = {};
  const found = {};
  (headerCells || []).forEach((cell, index) => {
    const text = norm(cell);
    if (!text) return;
    for (const field of FIELDS) {
      if (cols[field.key] !== undefined) continue;
      if (aliasMap(field).includes(text)) {
        cols[field.key] = index;
        found[field.key] = String(cell).trim();
      }
    }
  });
  return { cols, found };
}

/* ------------------------------------------------------------------ 値の解釈 */
function pad(n) { return String(n).padStart(2, '0'); }

function ymd(year, month, day) {
  if (!(year >= 1900 && year <= 2999) || !(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** Excel のシリアル値・Date・文字列を YYYY-MM-DD にそろえる。 */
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
  if (/^\d{1,2}\/\d{1,2}$/.test(text)) return null; // 年なしは不可
  return null;
}

/** 「1,000」「１．５ｋｇ」などを数値にする。単位は拠点の重量単位に合わせる前提。 */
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
/**
 * ワークブックを解析し、行ごとの検証結果を返す。
 * @returns {{sheetName:string, sheetNames:string[], found:object, totalRows:number,
 *            records:Array, validCount:number, errorCount:number}}
 */
export function parseSheet(XLSX, workbook) {
  const sheetNames = (workbook.SheetNames || []).slice();
  const target = sheetNames.find((name) => norm(name) === norm(SHEET_NAME))
    || sheetNames.find((name) => norm(name).startsWith(norm(SHEET_NAME)));

  if (!target) {
    throw new Error(
      `シート「${SHEET_NAME}」が見つかりません。${sheetNames.length
        ? `このブックのシートは「${sheetNames.join('」「')}」です。`
        : 'シートが1枚もありません。'}`);
  }

  const sheet = workbook.Sheets[target];
  const matrix = XLSX.utils.sheet_to_json(sheet, {
    header: 1, raw: true, blankrows: true, defval: null,
  });

  const headerCells = matrix[HEADER_ROW - 1] || [];
  const { cols, found } = mapColumns(headerCells);

  const missing = FIELDS.filter((f) => f.required && cols[f.key] === undefined);
  if (missing.length) {
    throw new Error(
      `${HEADER_ROW}行目の見出しに「${missing.map((f) => f.label).join('」「')}」が見つかりません。`
      + `シート「${SHEET_NAME}」の${HEADER_ROW}行目に見出しを入れてください。`);
  }

  const records = [];
  let totalRows = 0;

  for (let i = DATA_START_ROW - 1; i < matrix.length; i += 1) {
    const row = matrix[i] || [];
    const rowNo = i + 1;
    const pick = (key) => (cols[key] === undefined ? null : row[cols[key]]);

    const rawValues = FIELDS.map((f) => pick(f.key));
    if (rawValues.every((v) => v === null || v === undefined || String(v).trim() === '')) continue; // 空行

    totalRows += 1;
    const errors = [];
    const warnings = [];

    const product = pick('product_name');
    const productName = product === null || product === undefined ? '' : String(product).trim();

    const arrival = toISODate(pick('arrival_date'), XLSX);
    const expiry = toISODate(pick('expiry_date'), XLSX);
    const initial = toNumber(pick('initial_weight'));
    const currentRaw = toNumber(pick('current_weight'));

    const locParts = [pick('loc1'), pick('loc2'), pick('loc3')]
      .map((v) => (v === null || v === undefined ? '' : String(v).trim()))
      .filter(Boolean);
    const location = locParts.join(' ');

    const container = (() => {
      const v = pick('container_type');
      return v === null || v === undefined ? '' : String(v).trim();
    })();

    const ingredient = (() => {
      const v = pick('ingredient');
      return v === null || v === undefined ? '' : String(v).trim();
    })();

    /* --- 検証 --- */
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
      rowNo,
      errors,
      warnings,
      valid: errors.length === 0,
      seq: null,
      lot_id: '',
      status: weightOk && round3(current) <= 0 ? '使用済' : '未使用',
      data: {
        product_name: productName,
        ingredient,
        storage_location: location,
        container_type: container,
        arrival_date: arrival || '',
        expiry_date: expiry || '',
        initial_weight: weightOk ? round3(initial) : null,
        current_weight: weightOk ? round3(current) : null,
      },
    });
  }

  const validCount = records.filter((r) => r.valid).length;

  return {
    sheetName: target,
    sheetNames,
    found,
    totalRows,
    records,
    validCount,
    errorCount: records.length - validCount,
  };
}

/* ------------------------------------------------------------------ ロットID */
/**
 * 入荷日ごとの連番でロットIDを振る。LOT-YYYYMMDD-0001 形式。
 * @param {Array} records parseSheet の records
 * @param {Record<string, number>} startSeq 入荷日ごとの「既存の最大枝番」
 */
export function applyLotIds(records, startSeq = {}) {
  const counters = { ...startSeq };
  const byDate = {};
  for (const record of records) {
    if (!record.valid) continue;
    const date = record.data.arrival_date;
    const next = (counters[date] || 0) + 1;
    counters[date] = next;
    record.seq = next;
    record.lot_id = `LOT-${date.replace(/-/g, '')}-${String(next).padStart(4, '0')}`;
    byDate[date] = next;
  }
  return byDate;
}

/** 取込対象の入荷日一覧。 */
export function arrivalDates(records) {
  return Array.from(new Set(records.filter((r) => r.valid).map((r) => r.data.arrival_date)));
}

/** INSERT 用のレコードに変換する。 */
export function toPayload(records) {
  return records.filter((r) => r.valid).map((r) => ({
    lot_id: r.lot_id,
    arrival_seq: r.seq,
    status: r.status,
    product_name: r.data.product_name,
    ingredient: r.data.ingredient,
    storage_location: r.data.storage_location,
    container_type: r.data.container_type,
    arrival_date: r.data.arrival_date,
    expiry_date: r.data.expiry_date,
    initial_weight: r.data.initial_weight,
    current_weight: r.data.current_weight,
  }));
}

/* ------------------------------------------------------------------ テンプレート */
/** 取込用テンプレート（シート「農薬リスト」＋記入例）を生成する。 */
export function buildTemplate(XLSX) {
  const header = ['農薬名', '有効成分', '所在①', '所在②', '所在③', '単位', '購入年月日', '有効期限', '購入時重量', '棚卸時重量'];
  const rows = [
    ['農薬リスト'],
    ['農薬在庫管理システム｜一括取込テンプレート（v1.1）'],
    ['4行目は見出しです。5行目以降にデータを入力してください。日付は 2026/4/1 の形式、重量は拠点で統一した単位（kg または L）で入力します。'],
    header,
  ];
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [{ wch: 22 }, { wch: 26 }, { wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 12 }];
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 9 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: 9 } },
    { s: { r: 2, c: 0 }, e: { r: 2, c: 9 } },
  ];

  const example = XLSX.utils.aoa_to_sheet([
    ['農薬名', '有効成分', '所在①', '所在②', '所在③', '単位', '購入年月日', '有効期限', '購入時重量', '棚卸時重量'],
    ['ダコニール1000', 'TPN 40%', '第1倉庫', 'B-2棚', '', '1L ポリ容器', '2026/4/1', '2028/3/31', 1, 0.8],
    ['スミチオン乳剤', 'MEP 50%', '第2倉庫', '冷暗所', '棚上', '500ml 瓶', '2026/5/10', '2027/5/9', 0.5, 0],
  ]);
  example['!cols'] = ws['!cols'];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, SHEET_NAME);
  XLSX.utils.book_append_sheet(wb, example, '記入例');

  return XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
}

export const LABELS = LABEL;
