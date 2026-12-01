/**
 * データアクセス層（Supabase）
 *
 * 画面側（app.js）はこのモジュールだけを呼ぶ。
 * 在庫の再計算・使用履歴の自動生成は DB 側のトリガーと関数が担うので、
 * ここでは「取る・入れる・関数を呼ぶ」に徹する。
 */
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './env.js';
import { LOW_STOCK_RATIO } from './config.js';

export const isConfigured = !!SUPABASE_URL && !!SUPABASE_ANON_KEY;

export const supabase = isConfigured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    })
  : null;

export const LOW_RATIO = LOW_STOCK_RATIO;

/* ------------------------------------------------------------------ エラー */
const MESSAGES = [
  [/Invalid login credentials/i, 'メールアドレスまたはパスワードが違います。'],
  [/Email not confirmed/i, 'メールアドレスが確認されていません。確認メールのリンクを開いてください。'],
  [/User already registered/i, 'このメールアドレスは既に登録されています。'],
  [/Password should be at least/i, 'パスワードが短すぎます。6文字以上にしてください。'],
  [/rate limit|too many requests/i, '試行回数が多すぎます。少し待ってから再度お試しください。'],
  [/JWT expired|invalid_grant/i, 'ログインの有効期限が切れました。再度ログインしてください。'],
  [/column .* does not exist|42703/i, 'データベースの列が不足しています。v1.2.1 の sql/upgrade_v1.2.1.sql を実行してください。'],
  [/Could not find the (table|relation)|PGRST205|schema cache/i, 'データベースのテーブルが不足しています。v1.2.1 の sql/upgrade_v1.2.1.sql を実行してください。'],
  [/does not exist/i, 'データベースの更新が必要です。v1.2.1 の sql/upgrade_v1.2.1.sql を実行してください。'],
  [/permission denied for view/i, 'この画面を表示する権限がありません（RLS）。管理者に確認してください。'],
  [/row-level security|permission denied/i, 'この操作を行う権限がありません（RLS）。'],
  [/在庫量が不足しています/i, '在庫量が不足しています。棚卸重量か投入薬量を確認してください。'],
  [/散布日に未来の日付/i, '散布日に未来の日付は指定できません。'],
  [/使用年月日に未来の日付/i, '使用年月日に未来の日付は指定できません。'],
  [/入荷年月日より前/i, '使用年月日が入荷年月日より前です。'],
  [/薬剤は3種類まで/i, '薬剤は3種類までです。'],
  [/duplicate key value.*lot_id/i, 'ロットIDが重複しました。もう一度保存してください。'],
  [/duplicate key value.*record_no/i, '記録番号が重複しました。もう一度保存してください。'],
  [/chk_usage_after|chk_usage_used/i, '使用量が在庫量を超えています。'],
  [/Failed to fetch|NetworkError|fetch failed|Load failed|NetworkError when attempting/i, 'データベースへ接続できません。'],
];

export function toMessage(error) {
  if (!error) return '不明なエラーが発生しました。';
  const raw = error.message || String(error);
  for (const [pattern, message] of MESSAGES) {
    if (pattern.test(raw)) return message;
  }
  return raw;
}

function unwrap({ data, error }) {
  if (error) throw new Error(toMessage(error));
  return data;
}

const rows = (res) => unwrap(res) || [];

/* ------------------------------------------------------------------ 接続確認 */
/**
 * データベースに到達できるか確認する。
 * 認証前でも叩ける GoTrue の health エンドポイントを使う（RLS の影響を受けない）。
 */
export async function ping(timeout = 8000) {
  if (!isConfigured || !supabase) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/health`, {
      method: 'GET',
      headers: { apikey: SUPABASE_ANON_KEY, accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    return res.ok;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ 認証 */
export async function getSession() {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  return data.session;
}

export function onAuthChange(handler) {
  if (!supabase) return () => {};
  const { data } = supabase.auth.onAuthStateChange((_event, session) => handler(session));
  return () => data.subscription.unsubscribe();
}

export async function signIn(email, password) {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw new Error(toMessage(error));
  return data.session;
}

export async function signUp(email, password) {
  const { data, error } = await supabase.auth.signUp({ email, password });
  if (error) throw new Error(toMessage(error));
  return data;
}

export async function signOut() {
  if (!supabase) return;
  await supabase.auth.signOut();
}

/* ------------------------------------------------------------------ 参照 */
export async function fetchDashboard() {
  const [metrics, alerts, sprays, recent] = await Promise.all([
    supabase.from('v_dashboard').select('*').single().then(unwrap),
    supabase.from('v_alerts').select('*').order('days_left', { ascending: true }).then(rows),
    supabase.from('v_spray_record')
      .select('id, record_no, spray_date, field_name, house_name, worker, checker, total_spray_volume_l, product_names, detail_count')
      .order('spray_date', { ascending: false }).limit(5).then(rows),
    supabase.from('v_usage')
      .select('id, usage_date, lot_id, product_name, worker, field_name, used_weight, stock_after')
      .order('usage_date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(5).then(rows),
  ]);
  return { metrics, alerts, sprays, recent };
}

export async function fetchInventory({ product = '', lot = '', location = '', status = '', level = '' } = {}) {
  let query = supabase.from('v_inventory').select('*').order('expiry_date', { ascending: true });
  if (product) query = query.ilike('product_name', `%${product}%`);
  if (lot) query = query.ilike('lot_id', `%${lot}%`);
  if (location) query = query.ilike('storage_location', `%${location}%`);
  if (status) query = query.eq('status', status);
  if (level === 'expired') query = query.lt('days_left', 0);
  if (level === 'd30') query = query.gte('days_left', 0).lte('days_left', 30);
  if (level === 'd90') query = query.gte('days_left', 0).lte('days_left', 90);
  if (level === 'd180') query = query.gte('days_left', 0).lte('days_left', 180);
  if (level === 'ok') query = query.gt('days_left', 180);
  if (level === 'low') query = query.eq('is_low_stock', true);
  return rows(query);
}

export async function fetchLot(id) {
  const lot = unwrap(await supabase.from('v_inventory').select('*').eq('id', id).single());
  const usages = await fetchUsage({ lot: id });
  return { lot, usages };
}

export async function fetchLotsForUsage() {
  return rows(supabase.from('v_inventory')
    .select('id, lot_id, product_name, current_weight, initial_weight, expiry_date, days_left, status, chemical_type:ingredient')
    .neq('status', '廃棄')
    .order('expiry_date', { ascending: true }));
}

export async function fetchDilutions() {
  return rows(supabase.from('dilution_master').select('*').order('product_name'));
}

export async function fetchSprayRecords({ from = '', to = '', worker = '', field = '' } = {}) {
  let query = supabase.from('v_spray_record').select('*').order('spray_date', { ascending: false }).order('record_no', { ascending: false });
  if (from) query = query.gte('spray_date', from);
  if (to) query = query.lte('spray_date', to);
  if (worker) query = query.ilike('worker', `%${worker}%`);
  if (field) query = query.ilike('field_name', `%${field}%`);
  return rows(query);
}

export async function fetchSprayRecord(id) {
  const record = unwrap(await supabase.from('v_spray_record').select('*').eq('id', id).single());
  const details = rows(supabase.from('v_spray_detail').select('*').eq('spray_record_id', id).order('sort_order'));
  return { record, details };
}

export async function fetchUsage({ from = '', to = '', worker = '', product = '', field = '', lot = '' } = {}) {
  let query = supabase.from('v_usage').select('*')
    .order('usage_date', { ascending: false })
    .order('created_at', { ascending: false });
  if (from) query = query.gte('usage_date', from);
  if (to) query = query.lte('usage_date', to);
  if (worker) query = query.ilike('worker', `%${worker}%`);
  if (product) query = query.ilike('product_name', `%${product}%`);
  if (field) query = query.ilike('field_name', `%${field}%`);
  if (lot) query = query.eq('pesticide_id', lot);
  return rows(query);
}

export async function fetchLedger({ from = '', to = '', product = '', worker = '', field = '' } = {}) {
  let query = supabase.from('v_ledger').select('*').order('usage_date', { ascending: true }).order('created_at', { ascending: true });
  if (from) query = query.gte('usage_date', from);
  if (to) query = query.lte('usage_date', to);
  if (product) query = query.ilike('product_name', `%${product}%`);
  if (worker) query = query.ilike('worker', `%${worker}%`);
  if (field) query = query.ilike('field_name', `%${field}%`);
  return rows(query);
}

export async function fetchAudit(limit = 20) {
  return rows(supabase.from('pesticide_audit_log')
    .select('id, table_name, record_id, action, changed_at')
    .order('changed_at', { ascending: false }).limit(limit));
}

/* ------------------------------------------------------------------ 書き込み */
export async function createPesticide(payload) {
  return unwrap(await supabase.from('pesticide_master').insert(payload)
    .select('id, lot_id, product_name, current_weight, status').single());
}

export async function setLotStatus(id, status) {
  return unwrap(await supabase.from('pesticide_master').update({ status }).eq('id', id)
    .select('id, status').single());
}

export async function createUsage(payload) {
  return unwrap(await supabase.from('pesticide_usage').insert({ ...payload, source: 'manual' })
    .select('id, used_weight, stock_after, lot_id').single());
}

export async function updateUsage(id, payload) {
  return unwrap(await supabase.from('pesticide_usage').update(payload).eq('id', id)
    .select('id, used_weight, stock_after').single());
}

export async function deleteUsage(id) {
  const { error } = await supabase.from('pesticide_usage').delete().eq('id', id);
  if (error) throw new Error(toMessage(error));
}

/* 防除記録（DB 関数で ①投入薬量 → ②使用履歴 → ③在庫 → ④監査 を1トランザクションで実行） */
export async function saveSprayRecord(header, details) {
  const { data, error } = await supabase.rpc('save_spray_record', {
    p_header: header,
    p_details: details,
  });
  if (error) throw new Error(toMessage(error));
  return data;
}

export async function deleteSprayRecord(id) {
  const { data, error } = await supabase.rpc('delete_spray_record', { p_id: id });
  if (error) throw new Error(toMessage(error));
  return data;
}

/* ------------------------------------------------------------ Excel一括取込 */
/** 入荷日ごとの既存ロット連番（YYYYMMDD-###）の最大値。 */
export async function fetchLotSeqMap(dates) {
  const map = {};
  await Promise.all(dates.map(async (date) => {
    const prefix = `${date.replace(/-/g, '')}-`;
    if (/^LOT-/.test(prefix)) return;
    const list = await rows(supabase.from('pesticide_master')
      .select('arrival_seq')
      .gte('lot_id', `${prefix}000`)
      .lte('lot_id', `${prefix}999`));
    map[date] = list.reduce((max, row) => Math.max(max, Number(row.arrival_seq) || 0), 0);
  }));
  return map;
}

/**
 * まとめて登録する。塊単位で失敗した場合は1件ずつ切り分け、
 * 受け付けられなかった行だけを failed として返す（エラー行はスキップ）。
 */
export async function createPesticidesBulk(list) {
  const done = [];
  const failed = [];
  const CHUNK = 40;
  for (let i = 0; i < list.length; i += CHUNK) {
    const chunk = list.slice(i, i + CHUNK);
    const { data, error } = await supabase.from('pesticide_master').insert(chunk)
      .select('id, lot_id, product_name');
    if (!error) {
      done.push(...(data || []));
      continue;
    }
    for (const row of chunk) {
      const single = await supabase.from('pesticide_master').insert(row)
        .select('id, lot_id, product_name').single();
      if (single.error) failed.push({ row, message: toMessage(single.error) });
      else done.push(single.data);
    }
  }
  return { done, failed };
}
