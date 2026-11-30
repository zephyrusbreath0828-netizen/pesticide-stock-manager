/**
 * データアクセス層（Supabase）
 *
 * 画面側（app.js）はこのモジュールだけを呼ぶ。
 * DB のビュー・トリガーが計算を担うので、ここでは「取る・入れる」に徹する。
 */
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY, LOW_STOCK_RATIO } from './config.js';

export const isConfigured =
  !!SUPABASE_URL && !!SUPABASE_ANON_KEY &&
  !SUPABASE_URL.includes('YOUR-PROJECT') && !SUPABASE_ANON_KEY.includes('YOUR-ANON');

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
  [/row-level security|permission denied/i, 'この操作を行う権限がありません（RLS）。'],
  [/duplicate key value.*lot_id/i, 'ロットIDが重複しました。もう一度保存してください。'],
  [/chk_weight_order|weight.*上回/i, '作業後重量が作業前重量を上回っています。'],
  [/未来の日付/i, '使用年月日に未来の日付は指定できません。'],
  [/入荷年月日より前/i, '使用年月日が入荷年月日より前です。'],
  [/Failed to fetch|NetworkError|fetch failed/i, '通信に失敗しました。ネットワーク接続と Supabase の URL を確認してください。'],
  [/chk_lot_id_format|chk_arrival_seq/i, 'データベースの更新が必要です。sql/migration_v1.1.sql を実行してから、もう一度お試しください。'],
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

/* ------------------------------------------------------------------ 読み取り */
export async function fetchDashboard() {
  const [metrics, alerts, recent] = await Promise.all([
    supabase.from('v_dashboard').select('*').single().then(unwrap),
    supabase.from('v_alerts').select('*').order('expiry_date', { ascending: true }).then(unwrap),
    supabase.from('v_usage')
      .select('id, usage_date, lot_id, product_name, worker, used_weight, stock_weight')
      .order('usage_date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(6).then(unwrap),
  ]);
  return { metrics, alerts: alerts || [], recent: recent || [] };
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
  return unwrap(await query);
}

export async function fetchLot(id) {
  const lot = unwrap(await supabase.from('v_inventory').select('*').eq('id', id).single());
  const usages = unwrap(await supabase.from('v_usage')
    .select('*').eq('pesticide_id', id)
    .order('usage_date', { ascending: false })
    .order('created_at', { ascending: false }));
  return { lot, usages: usages || [] };
}

export async function fetchLotsForUsage() {
  return unwrap(await supabase.from('v_inventory')
    .select('id, lot_id, product_name, current_weight, initial_weight, expiry_date, days_left, status')
    .neq('status', '廃棄')
    .order('expiry_date', { ascending: true }));
}

export async function fetchUsage({ from = '', to = '', worker = '', product = '' } = {}) {
  let query = supabase.from('v_usage').select('*')
    .order('usage_date', { ascending: false })
    .order('created_at', { ascending: false });
  if (from) query = query.gte('usage_date', from);
  if (to) query = query.lte('usage_date', to);
  if (worker) query = query.ilike('worker', `%${worker}%`);
  if (product) query = query.ilike('product_name', `%${product}%`);
  return unwrap(await query);
}

export async function fetchAllForExport() {
  const [master, usage] = await Promise.all([
    supabase.from('v_inventory').select('*').order('expiry_date', { ascending: true }).then(unwrap),
    supabase.from('v_usage').select('*').order('usage_date', { ascending: false }).then(unwrap),
  ]);
  return { master: master || [], usage: usage || [] };
}

/* ------------------------------------------------------------------ 書き込み */
export async function createPesticide(payload) {
  return unwrap(await supabase.from('pesticide_master').insert(payload)
    .select('id, lot_id, product_name, current_weight, status').single());
}

export async function createUsage(payload) {
  return unwrap(await supabase.from('pesticide_usage').insert(payload)
    .select('id, used_weight, weight_after').single());
}

export async function updateUsage(id, payload) {
  return unwrap(await supabase.from('pesticide_usage').update(payload).eq('id', id)
    .select('id, used_weight, weight_after').single());
}

export async function setLotStatus(id, status) {
  return unwrap(await supabase.from('pesticide_master').update({ status }).eq('id', id)
    .select('id, status').single());
}


/* ------------------------------------------------------------ Excel一括取込 */
/** 入荷日ごとの既存ロット連番（LOT-YYYYMMDD-####）の最大値。 */
export async function fetchLotSeqMap(dates) {
  const map = {};
  await Promise.all(dates.map(async (date) => {
    const prefix = `LOT-${date.replace(/-/g, '')}-`;
    const rows = unwrap(await supabase
      .from('pesticide_master')
      .select('arrival_seq')
      .like('lot_id', `${prefix}%`));
    map[date] = (rows || []).reduce((max, row) => Math.max(max, Number(row.arrival_seq) || 0), 0);
  }));
  return map;
}

/**
 * まとめて登録する。塊単位で失敗した場合は1件ずつ切り分け、
 * 受け付けられなかった行だけを failed として返す（エラー行はスキップ）。
 */
export async function createPesticidesBulk(rows) {
  const done = [];
  const failed = [];
  const CHUNK = 40;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const { data, error } = await supabase
      .from('pesticide_master')
      .insert(chunk)
      .select('id, lot_id, product_name');
    if (!error) {
      done.push(...(data || []));
      continue;
    }
    for (const row of chunk) {
      const single = await supabase
        .from('pesticide_master')
        .insert(row)
        .select('id, lot_id, product_name')
        .single();
      if (single.error) failed.push({ row, message: toMessage(single.error) });
      else done.push(single.data);
    }
  }
  return { done, failed };
}
