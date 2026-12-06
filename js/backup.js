/**
 * 自動バックアップ・復旧（v1.7.6）
 *
 * 第一保存先: Supabase（backup_history テーブル／DB関数で生成）
 * 第二保存先: ブラウザのローカルストレージ
 * 第三保存先: 利用者がダウンロードする JSON / Excel
 */
import { supabase } from './db.js';
import { downloadExcel, stamp } from './exporters.js';

const LS_INDEX = 'psm.backups.index';
const LS_ITEM = 'psm.backups.item.';
const LS_KEEP = 5;

const rpc = async (fn, args = {}) => {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(error.message || String(error));
  return data;
};

/* ------------------------------------------------------------ ローカル */
function readIndex() {
  try { return JSON.parse(localStorage.getItem(LS_INDEX) || '[]'); } catch (_) { return []; }
}

function writeIndex(list) {
  try { localStorage.setItem(LS_INDEX, JSON.stringify(list.slice(0, LS_KEEP))); } catch (_) { /* 容量不足は無視 */ }
}

/** ローカルストレージへ控えを保存（新しい順に5世代。容量不足時は1世代に縮退） */
export function saveLocal(record) {
  const index = readIndex();
  const meta = {
    name: record.backup_name || record.name,
    created_at: record.created_at || new Date().toISOString(),
    counts: record.counts || {},
    size_bytes: record.size_bytes || 0,
    kind: record.kind || 'auto',
  };
  try {
    localStorage.setItem(LS_ITEM + meta.name, JSON.stringify(record.payload || null));
  } catch (_) {
    // 容量超過：古い控えを捨てて再挑戦、それでも駄目なら諦める（DB側に本体がある）
    writeIndex(index.slice(0, 1));
    return false;
  }
  writeIndex([meta, ...index.filter((m) => m.name !== meta.name)]);
  return true;
}

export function localBackups() {
  return readIndex();
}

export function localBackupPayload(name) {
  try { return JSON.parse(localStorage.getItem(LS_ITEM + name) || 'null'); } catch (_) { return null; }
}

export function clearLocal() {
  for (const meta of readIndex()) localStorage.removeItem(LS_ITEM + meta.name);
  localStorage.removeItem(LS_INDEX);
}

/* ------------------------------------------------------------ 作成 */
/**
 * バックアップを1件作成する。
 * @param {string} trigger login/logout/register/update/usage/spray/delete_before/manual/pre_update
 * @param {string} kind    auto/daily/monthly/manual/pre_update
 */
export async function create(trigger = 'manual', kind = 'auto', note = '') {
  const result = await rpc('create_backup', { p_trigger: trigger, p_kind: kind, p_note: note });
  const payload = await fetchPayload(result.id);
  if (payload) saveLocal({ ...result, payload, backup_name: result.name, created_at: result.created_at });
  return result;
}

async function fetchPayload(id) {
  const { data, error } = await supabase.from('backup_history').select('payload, counts').eq('id', id).single();
  if (error) return null;
  return data.payload;
}

/** 失敗しても画面操作を止めない自動バックアップ */
export function auto(trigger, kind = 'auto') {
  return create(trigger, kind, `自動（${trigger}）`).catch(() => null);
}

/** 日次・月次の取りこぼしを埋める（ログイン時とダッシュボード表示時に呼ぶ） */
export function ensurePeriodic() {
  return rpc('ensure_periodic_backup').catch(() => null);
}

/* ------------------------------------------------------------ 一覧・取得 */
export async function status() {
  const { data, error } = await supabase.from('v_backup_status').select('*').single();
  if (error) throw new Error(error.message);
  return data;
}

export async function history(limit = 100) {
  const { data, error } = await supabase.from('v_backup_history').select('*').order('created_at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return data || [];
}

export async function auditLog(limit = 30) {
  const { data, error } = await supabase.from('backup_audit_log')
    .select('id, action, backup_name, counts, detail, performed_email, performed_ip, at')
    .order('at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return data || [];
}

export async function counts() {
  return rpc('data_counts');
}

export async function getPayload(id) {
  return fetchPayload(id);
}

/* ------------------------------------------------------------ ダウンロード */
export function downloadJson(payload, name) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name || `backup_${stamp()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function downloadBackupJson(id) {
  const payload = await getPayload(id);
  if (!payload) throw new Error('バックアップを取得できませんでした。');
  const { data } = await supabase.from('backup_history').select('backup_name').eq('id', id).single();
  downloadJson(payload, data?.backup_name || `backup_${stamp()}.json`);
  return payload;
}

/** バックアップ同時取得の Excel（4シート） */
export async function downloadBackupExcel(payload, name) {
  const tables = payload?.tables || {};
  const num = (v) => (v === null || v === undefined || v === '' ? '' : Number(v));
  const date = (v) => (v ? String(v).slice(0, 10).replace(/-/g, '/') : '');

  const master = (tables.pesticide_master || []).map((r) => ({
    ...r, arrival_date: date(r.arrival_date), expiry_date: date(r.expiry_date),
  }));
  const usage = (tables.pesticide_usage || []).map((r) => ({ ...r, usage_date: date(r.usage_date) }));
  const spray = (tables.spray_record || []).map((r) => ({ ...r, spray_date: date(r.spray_date) }));
  const ledger = usage.map((r) => ({
    usage_date: r.usage_date, product_name: r.product_name, lot_id: r.lot_id,
    used_weight: r.used_weight, actual_dilution: r.actual_dilution,
    field_name: r.field_name, worker: r.worker, checker: r.checker, chemical_type: r.chemical_type,
  }));

  await downloadExcel(name || `backup_${stamp()}.xlsx`, [
    { name: '農薬マスター', columns: [
      { label: '品名', value: 'product_name' }, { label: 'ロットID', value: 'lot_id' },
      { label: '成分／濃度', value: 'ingredient' }, { label: '保管場所', value: 'storage_location' },
      { label: '保管容器', value: 'container_type' }, { label: '入荷年月日', value: 'arrival_date' },
      { label: '有効期限', value: 'expiry_date' },
      { label: '入荷重量', value: (r) => num(r.initial_weight), type: 'number' },
      { label: '現在在庫量', value: (r) => num(r.current_weight), type: 'number' },
      { label: '状態', value: 'status' },
    ], rows: master },
    { name: '使用履歴', columns: [
      { label: '使用年月日', value: 'usage_date' }, { label: 'ロットID', value: 'lot_id' },
      { label: '品名', value: 'product_name' }, { label: '散布場所', value: 'field_name' },
      { label: '作業者', value: 'worker' }, { label: '確認者', value: 'checker' },
      { label: '薬剤種類', value: 'chemical_type' },
      { label: '実使用倍率', value: (r) => num(r.actual_dilution), type: 'number' },
      { label: '投入薬量', value: (r) => num(r.used_weight), type: 'number' },
      { label: '使用前在庫', value: (r) => num(r.stock_before), type: 'number' },
      { label: '使用後在庫', value: (r) => num(r.stock_after), type: 'number' },
    ], rows: usage },
    { name: '防除記録', columns: [
      { label: '記録番号', value: 'record_no' }, { label: '散布日', value: 'spray_date' },
      { label: '散布場所', value: 'field_name' }, { label: '対象作物', value: (r) => r.target_crop || r.house_name || '' },
      { label: '作業者', value: 'worker' }, { label: '確認者', value: 'checker' },
      { label: '散布液総量(L)', value: (r) => num(r.total_spray_volume_l), type: 'number' },
      { label: '備考', value: 'remarks' },
    ], rows: spray },
    { name: '使用台帳', columns: [
      { label: '使用日', value: 'usage_date' }, { label: '薬剤名', value: 'product_name' },
      { label: 'ロットID', value: 'lot_id' },
      { label: '使用量', value: (r) => num(r.used_weight), type: 'number' },
      { label: '倍率', value: (r) => num(r.actual_dilution), type: 'number' },
      { label: '散布場所', value: 'field_name' }, { label: '作業者', value: 'worker' },
      { label: '確認者', value: 'checker' }, { label: '薬剤種類', value: 'chemical_type' },
    ], rows: ledger },
  ]);
}

/* ------------------------------------------------------------ 復元 */
/** 件数比較（復元前の確認用） */
export async function compare(payload) {
  const current = await counts();
  const target = payload?.counts || {};
  const keys = ['pesticide_master', 'pesticide_usage', 'spray_record', 'spray_record_details', 'dilution_master'];
  return {
    current,
    target,
    rows: keys.map((key) => ({
      key,
      current: Number(current[key] || 0),
      target: Number(target[key] || 0),
    })),
  };
}

export async function restoreFromId(id) {
  return rpc('restore_backup', { p_backup_id: id });
}

export async function restoreFromPayload(payload, source = 'json') {
  return rpc('restore_backup_payload', { p_payload: payload, p_source: source, p_note: '画面から復元' });
}

export async function restorePreviousDay() {
  return rpc('restore_previous_day');
}

/* ------------------------------------------------------------ 更新保護 */
export async function beginUpdate(version, note) {
  return rpc('begin_system_update', { p_version: version, p_note: note });
}

export async function verifyUpdate(backupId) {
  return rpc('verify_after_update', { p_backup_id: backupId });
}
