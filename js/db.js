/**
 * データアクセス層（Supabase）
 *
 * 画面側（app.js）はこのモジュールだけを呼ぶ。
 * 在庫の再計算・使用履歴の自動生成は DB 側のトリガーと関数が担うので、
 * ここでは「取る・入れる・関数を呼ぶ」に徹する。
 */
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './env.js';
import { unitOfMaster } from './config.js';
import { LOW_STOCK_RATIO, LOT_SELECTABLE_STATUSES, LOT_EXCLUDED_STATUSES } from './config.js';
import { compareProductName } from './config.js';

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
  [/column .* does not exist|42703/i, (m) => `データベースの列が見つかりません：${m}`],
  [/Could not find the (table|relation)|PGRST205|schema cache/i, (m) => `データベースのテーブルが見つかりません：${m}`],
  [/Could not find the function|PGRST202/i, (m) => `データベースの関数が見つかりません：${m}`],
  [/does not exist/i, (m) => `データベース側に不足があります：${m}`],
  [/permission denied for view/i, 'この画面を表示する権限がありません（RLS）。管理者に確認してください。'],
  [/row-level security|permission denied/i, 'この操作を行う権限がありません（RLS）。'],
  [/在庫量が不足しています/i, '在庫量が不足しています。棚卸重量か投入薬量を確認してください。'],
  [/散布日に未来の日付/i, '散布日に未来の日付は指定できません。'],
  [/使用年月日に未来の日付/i, '使用年月日に未来の日付は指定できません。'],
  [/入荷年月日より前/i, '使用年月日が入荷年月日より前です。'],
  [/薬剤は3種類まで/i, '薬剤は3種類までです。'],
  [/duplicate key value.*lot_id/i, 'ロットIDが重複しました。もう一度保存してください。'],
  [/duplicate key value.*record_no/i, '記録番号の採番が競合しました（自動再採番に失敗）。管理者に連絡してください。'],
  [/chk_usage_after|chk_usage_used/i, '使用量が在庫量を超えています。'],
  [/Failed to fetch|NetworkError|fetch failed|Load failed|NetworkError when attempting/i, 'データベースへ接続できません。'],
];

export function toMessage(error) {
  if (!error) return '不明なエラーが発生しました。';
  const raw = error.message || String(error);
  for (const [pattern, message] of MESSAGES) {
    if (pattern.test(raw)) return typeof message === 'function' ? message(raw) : message;
  }
  return raw;
}

function unwrap({ data, error }) {
  if (error) throw new Error(toMessage(error));
  return data;
}

/**
 * v1.7.9 修正：PostgREST のビルダーは Promise なので、そのまま分割代入すると
 * data/error が undefined になり「常に0件」になっていた。thenable は解決してから読む。
 */
const rows = (res) => {
  if (res && typeof res.then === 'function') return res.then((r) => unwrap(r) || []);
  return unwrap(res) || [];
};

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
  if (error) {
    const raw = error.message || String(error);
    if (/only.*account|setolas|domain/i.test(raw)) throw new Error(raw);
    throw new Error(toMessage(error));
  }
  return data;
}

/** メールアドレスが許可ドメインか（画面側の事前チェック用） */
export function isAllowedEmail(email, domain) {
  const d = String(email || '').split('@')[1] || '';
  return d.toLowerCase() === String(domain || '').toLowerCase();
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

/**
 * 農薬一覧の取得条件を組み立てる。
 * 「空文字は条件にしない」ことをここで保証する（初期表示で 0 件になる事故を防ぐ）。
 */
function inventoryQuery({ product = '', lot = '', location = '', status = '', level = '', chemical = '', hazard = '' } = {}) {
  let query = supabase.from('v_inventory').select('*', { count: 'exact' });
  const p = String(product || '').trim();
  const l = String(lot || '').trim();
  const loc = String(location || '').trim();
  const st = String(status || '').trim();
  const lv = String(level || '').trim();

  if (p) query = query.ilike('product_name', `%${p}%`);
  if (l) query = query.ilike('lot_id', `%${l}%`);
  if (loc) query = query.ilike('storage_location', `%${loc}%`);
  if (st) query = query.eq('status', st);
  const chem = String(chemical || '').trim();
  if (chem) query = query.eq('chemical_type', chem);
  const hz = String(hazard || '').trim();
  if (hz) query = query.eq('hazard_type', hz);
  if (lv === 'expired') query = query.lt('days_left', 0);
  else if (lv === 'd30') query = query.gte('days_left', 0).lte('days_left', 30);
  else if (lv === 'd90') query = query.gte('days_left', 0).lte('days_left', 90);
  else if (lv === 'd180') query = query.gte('days_left', 0).lte('days_left', 180);
  else if (lv === 'ok') query = query.gt('days_left', 180);
  else if (lv === 'low') query = query.eq('is_low_stock', true);

  return query.order('product_name', { ascending: true }).order('lot_id', { ascending: true });
}

/** 条件の要約（デバッグ表示用） */
export function describeInventoryFilters(f) {
  const used = Object.entries(f || {}).filter(([, v]) => String(v || '').trim() !== '');
  return used.length ? used.map(([k, v]) => `${k}=${v}`).join(' / ') : '条件なし（全件）';
}

/**
 * 農薬一覧を「取得件数」と「行」の両方付きで返す。
 * - count: 'exact' でサーバ側の総件数（RLS 適用後）を取得
 * - 1000 件を超える環境でも欠けないよう range でページング
 * - 取得エラーは握りつぶさずに throw（0 件と誤表示しない）
 */
export async function fetchInventoryDetailed(filters = {}) {
  const PAGE = 1000;
  const all = [];
  let total = null;
  let viewWarning = null;
  let effective = filters;

  for (let from = 0; ; from += PAGE) {
    const { data, error, count } = await inventoryQuery(effective).range(from, from + PAGE - 1);
    if (error) {
      const msg = error.message || '';
      const missing = error.code === '42703' || /chemical_type.*does not exist|column .*chemical_type/i.test(msg);
      if (missing && from === 0 && !viewWarning) {
        // v_inventory に chemical_type が無い → 種類フィルタだけ外して一覧は表示する
        viewWarning = {
          missing: true, code: error.code || '', message: msg,
          hint: 'sql/v_inventory_v1.5.4.sql を Supabase SQL Editor で実行してください。',
        };
        console.warn('[inventory] v_inventory.chemical_type がありません', viewWarning);
        all.length = 0; total = null;
        effective = { ...filters, chemical: '' };
        from = -PAGE; // ループ先頭からやり直す
        continue;
      }
      const err = new Error(toMessage(error));
      err.code = error.code || '';
      err.details = error.details || '';
      err.hint = error.hint || '';
      err.viewWarning = viewWarning;
      throw err;
    }
    if (from === 0) total = typeof count === 'number' ? count : null;
    const rowsPage = data || [];
    all.push(...rowsPage);
    if (rowsPage.length < PAGE) break;
  }

  return { rows: all, total: total === null ? all.length : total, viewWarning };
}

export async function fetchInventory(filters = {}) {
  const { rows: list } = await fetchInventoryDetailed(filters);
  return list;
}

/**
 * 一覧に出ない原因を切り分けるための診断。
 * フィルタなしの総件数と、フィルタありの件数を突き合わせる。
 */
export async function diagnoseInventory(filters = {}) {
  const out = { unfiltered: null, filtered: null, error: null, session: false };
  try {
    const { data: sess } = await supabase.auth.getSession();
    out.session = !!sess?.session;
    const a = await supabase.from('v_inventory').select('id', { count: 'exact', head: true });
    if (a.error) throw a.error;
    out.unfiltered = a.count ?? 0;
    const b = await inventoryQuery(filters).select('id', { count: 'exact', head: true });
    if (b.error) throw b.error;
    out.filtered = b.count ?? 0;
  } catch (e) {
    out.error = toMessage(e);
  }
  return out;
}

export async function fetchLot(id) {
  const lot = unwrap(await supabase.from('v_inventory').select('*').eq('id', id).single());
  // v1.9.1 追加項目はマスターから直接読む（v_inventory を作り直さなくても詳細画面に出せる）。
  // 列が未作成でも詳細画面は壊れない（取得できた項目だけ合成する）。
  try {
    const { data: extra, error: extraErr } = await supabase.from('pesticide_master')
      .select('purchaser, cas_no, sds_available, sds_available_bool, poison_category, poison_class, fire_service_act, risk_assessment')
      .eq('id', id).maybeSingle();
    if (!extraErr && extra) {
      Object.entries(extra).forEach(([k, v]) => { if (v !== null && v !== undefined && v !== '') lot[k] = v; });
    }
  } catch (err) { console.warn('[detail] 追加項目の取得をスキップ', err); }
  const usages = await fetchUsage({ lot: id });
  return { lot, usages };
}

/** 抽出条件の説明（画面にそのまま出す） */
export function describeLotCondition() {
  return `status in ('${LOT_SELECTABLE_STATUSES.join("', '")}')`
    + ' かつ current_weight > 0 かつ 期限切れでない'
    + `／除外：${LOT_EXCLUDED_STATUSES.map((s) => `「${s}」`).join('・')}`;
}

/** 画面に出す条件リスト */
export function lotFilterList() {
  return [
    `status in ('${LOT_SELECTABLE_STATUSES.join("', '")}')`,
    'current_weight > 0（在庫がある）',
    '期限切れでない（expiry_date >= 今日）',
    `除外 status：${LOT_EXCLUDED_STATUSES.join(' / ')}`,
  ];
}

/** 今日（日本時間）の YYYY-MM-DD。端末のタイムゾーンに依存しない */
export function todayJst() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

/**
 * 防除記録で選べるロットを返す。
 *
 * v1.3.1 まではサーバ側の .in('status', [...]) で絞っていたが、
 * 環境によって 0 件になる（enum の比較・RLS・ビュー定義の差異）ため、
 * v1.3.2 では v_inventory を select('*') で全件取得し、
 * 画面側で条件を判定する方式に変更した。
 * select('*') は列名に依存しないので、ビューの列が古くても失敗しない。
 */
export async function fetchSprayCandidates(lotParam = '') {
  const out = {
    rows: [], raw: 0, beforeFilter: 0, afterFilter: 0,
    excluded: { status: 0, weight: 0, expired: 0 },
    byStatus: {}, condition: describeLotCondition(),
    filters: lotFilterList(), query: '', lotParam: lotParam || '',
    error: null, errorRaw: null, lotFromUrl: null, lotNote: '',
  };

  out.query = `GET ${SUPABASE_URL}/rest/v1/v_inventory?select=*&limit=all`
    + `\n-- 画面側で判定: status in ('${LOT_SELECTABLE_STATUSES.join("','")}')`
    + ' AND current_weight > 0 AND expiry_date >= 今日';

  let data = [];
  try {
    const res = await supabase.from('v_inventory').select('*').range(0, 4999);
    if (res.error) {
      out.error = toMessage(res.error);
      out.errorRaw = [res.error.code, res.error.message, res.error.details, res.error.hint]
        .filter(Boolean).join(' / ');
      return out;
    }
    data = res.data || [];
  } catch (err) {
    out.error = toMessage(err);
    out.errorRaw = String(err && err.message ? err.message : err);
    return out;
  }

  out.raw = data.length;
  out.beforeFilter = data.length;

  const today = todayJst();
  const isExpired = (row) => {
    if (row.expiry_date) return String(row.expiry_date).slice(0, 10) < today;
    if (row.days_left !== null && row.days_left !== undefined) return Number(row.days_left) < 0;
    return false;
  };

  const passed = [];
  data.forEach((row) => {
    const st = row.status || '';
    out.byStatus[st || '(空)'] = (out.byStatus[st || '(空)'] || 0) + 1;

    if (!LOT_SELECTABLE_STATUSES.includes(st)) { out.excluded.status += 1; return; }
    if (!(Number(row.current_weight) > 0)) { out.excluded.weight += 1; return; }
    if (isExpired(row)) { out.excluded.expired += 1; return; }
    passed.push(row);
  });

  passed.sort((a, b) => compareProductName(a.product_name, b.product_name)
    || String(a.lot_id || '').localeCompare(String(b.lot_id || ''), 'ja'));

  out.rows = passed;
  out.afterFilter = passed.length;

  // URL の ?lot=<uuid> が候補に無い場合でも、その1件だけは表示できるようにする
  const lotId = String(lotParam || '').trim();
  if (lotId) {
    const inList = passed.find((r) => r.id === lotId);
    if (inList) {
      out.lotFromUrl = inList;
      out.lotNote = 'URL指定のロットを自動選択しました。';
    } else {
      try {
        const one = await supabase.from('v_inventory').select('*').eq('id', lotId).maybeSingle();
        if (one.data) {
          const row = one.data;
          out.rows = [row, ...passed];
          out.afterFilter = out.rows.length;
          out.lotFromUrl = row;
          const why = !LOT_SELECTABLE_STATUSES.includes(row.status) ? `状態が「${row.status || '空'}」`
            : !(Number(row.current_weight) > 0) ? '在庫が0'
            : isExpired(row) ? '期限切れ' : '';
          out.lotNote = why
            ? `URL指定のロットは条件外（${why}）ですが、指定どおり候補の先頭に表示しています。`
            : 'URL指定のロットを候補の先頭に表示しました。';
          if (why) out.lotOutOfCondition = true;
        } else {
          out.lotNote = `URL指定のロット（${lotId}）が v_inventory に見つかりません。`;
        }
      } catch (err) {
        out.lotNote = `URL指定のロット取得に失敗：${toMessage(err)}`;
      }
    }
  }

  return out;
}

function lotQuery() {
  return supabase.from('v_inventory').select('*');
}

/** 防除記録・使用履歴で選べるロット（条件は fetchSprayCandidates と同一） */
export async function fetchLotsForUsage() {
  const res = await fetchSprayCandidates('');
  if (res.error) throw new Error(res.error);
  return res.rows;
}

export async function fetchDilutions() {
  return rows(supabase.from('dilution_master').select('*').order('product_name'));
}

export async function fetchSprayRecords({ from = '', to = '', worker = '', field = '', status = '' } = {}) {
  let query = supabase.from('v_spray_record').select('*').order('spray_date', { ascending: false }).order('record_no', { ascending: false });
  if (from) query = query.gte('spray_date', from);
  if (to) query = query.lte('spray_date', to);
  if (worker) query = query.ilike('worker', `%${worker}%`);
  if (field) query = query.ilike('field_name', `%${field}%`);
  if (status) query = query.eq('status', status);
  return rows(query);
}

/**
 * 防除記録を保管場所（神山／木沢）で絞り込む。
 * 防除記録そのものに保管場所は無いため、明細のロット → pesticide_master で判定する。
 */
export async function filterSprayRecordsByLocation(records, location) {
  if (!location) return records;
  const ids = [...new Set((records || []).map((r) => r.id).filter(Boolean))];
  if (!ids.length) return [];
  const hit = new Set();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data, error } = await supabase.from('spray_record_details')
      .select('spray_record_id, pesticide_id').in('spray_record_id', chunk);
    if (error) throw new Error(toMessage(error));
    const pids = [...new Set((data || []).map((d) => d.pesticide_id).filter(Boolean))];
    if (!pids.length) continue;
    const { data: lots, error: e2 } = await supabase.from('pesticide_master')
      .select('id, storage_location').in('id', pids);
    if (e2) throw new Error(toMessage(e2));
    const allowed = new Set((lots || []).filter((l) => l.storage_location === location).map((l) => l.id));
    (data || []).forEach((d) => { if (allowed.has(d.pesticide_id)) hit.add(d.spray_record_id); });
  }
  console.log('[spray] 保管場所フィルタ', location, '→', hit.size, '/', records.length);
  return records.filter((r) => hit.has(r.id));
}

/** 防除記録の状態を変更する（作業完了でのみ在庫が動く） */
export async function setSprayStatus(id, status) {
  return unwrap(await supabase.rpc('set_spray_status', { p_id: id, p_status: status }));
}

/** 返却値が配列でも単一オブジェクトでも配列にそろえる（v1.8.5） */
export function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  if (typeof value === 'object') return [value];
  return [];
}

export async function fetchSprayRecord(id) {
  const record = unwrap(await supabase.from('v_spray_record').select('*').eq('id', id).single());
  let raw = await rows(supabase.from('v_spray_detail').select('*').eq('spray_record_id', id).order('sort_order'));

  console.log('[spray-detail] typeof details:', typeof raw, '／ Array.isArray:', Array.isArray(raw));
  if (!Array.isArray(raw)) {
    // 単一オブジェクトで返る環境（.single 相当）を配列へ変換
    console.warn('[spray-detail] 明細が配列ではありません。配列へ変換します。', raw);
    raw = toArray(raw);
  }
  if (raw.length === 0) {
    // ビューが引けないときはテーブル直読で補完
    const { data } = await supabase.from('spray_record_details')
      .select('*').eq('spray_record_id', id).order('sort_order');
    const fallback = toArray(data);
    if (fallback.length) { console.warn('[spray-detail] spray_record_details から補完しました', fallback.length); raw = fallback; }
  }
  // 単位は農薬マスターを正とする（unit='mL' なら mL、'g' なら g）
  const ids = [...new Set(raw.map((d) => d.pesticide_id).filter(Boolean))];
  if (ids.length) {
    const { data: masters } = await supabase.from('pesticide_master')
      .select('*').in('id', ids);
    const map = new Map((masters || []).map((m) => [m.id, m]));
    const bu = (u) => {
      const t = String(u || '').toLowerCase();
      if (t === 'kg' || t === 't' || t === 'g') return 'g';
      if (t === 'l' || t === 'ml') return 'mL';
      return 'g';
    };
    raw = raw.map((d) => {
      const m = map.get(d.pesticide_id);
      if (!m) return d;
      const u = m.unit || m.source_unit || m.container_unit || '';
      return { ...d, unit_raw: d.unit_raw || u, base_unit: d.base_unit || bu(u) };
    });
  }
  console.log('[spray-detail] 明細件数:', raw.length);
  return { record, details: raw };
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

/**
 * 農薬使用台帳（v1.7.10）
 * 以前は order('created_at') を付けていたが、v_ledger に created_at が無い環境で
 * 「column v_ledger.created_at does not exist」になっていた。
 * → usage_date だけで並べ、ビューが読めない環境は v_usage → pesticide_usage の順に退避する。
 */
export async function fetchLedger({ from = '', to = '', product = '', worker = '', field = '' } = {}) {
  const apply = (query) => {
    let q = query;
    if (from) q = q.gte('usage_date', from);
    if (to) q = q.lte('usage_date', to);
    if (product) q = q.ilike('product_name', `%${product}%`);
    if (worker) q = q.ilike('worker', `%${worker}%`);
    if (field) q = q.ilike('field_name', `%${field}%`);
    return q;
  };

  const attempts = [];
  for (const table of ['v_ledger', 'v_usage', 'pesticide_usage']) {
    try {
      const data = await rows(apply(supabase.from(table).select('*')
        .order('usage_date', { ascending: true })));
      return normalizeLedger(data, table);
    } catch (err) {
      attempts.push(`${table}: ${toMessage(err)}`);
    }
  }
  throw new Error(`農薬使用台帳を取得できませんでした。\n${attempts.join('\n')}`);
}

/** 台帳の表示に必要な項目をそろえる（欠けている列は空文字） */
function normalizeLedger(list, source) {
  return (list || []).map((r) => ({
    id: r.id,
    usage_date: r.usage_date,
    product_name: r.product_name || '',
    lot_id: r.lot_id || '',
    chemical_type: r.chemical_type || '',
    field_name: r.field_name || '',
    worker: r.worker || '',
    used_weight: r.used_weight === null || r.used_weight === undefined ? 0 : Number(r.used_weight),
    actual_dilution: r.actual_dilution,
    standard_dilution: r.standard_dilution,
    usage_count: r.usage_count || 1,
    record_no: r.record_no || '',
    unit: unitOfMaster(r),
    source,
  }));
}

/** 台帳画面に出す取得SQL（実際に投げている条件） */
export function ledgerSqlText(f = {}) {
  const where = [];
  if (f.from) where.push(`usage_date >= '${f.from}'`);
  if (f.to) where.push(`usage_date <= '${f.to}'`);
  if (f.product) where.push(`product_name ILIKE '%${f.product}%'`);
  if (f.worker) where.push(`worker ILIKE '%${f.worker}%'`);
  if (f.field) where.push(`field_name ILIKE '%${f.field}%'`);
  return `select usage_date, product_name, lot_id, chemical_type,\n       field_name, worker, used_weight, record_no\n  from v_ledger${where.length ? `\n where ${where.join('\n   and ')}` : ''}\n order by usage_date asc;`;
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

const DETAIL_FIELDS = ['business_office','container_volume','inventory_date','purchaser','registration_no',
  'cas_no','sds_available','poison_category','poison_class','poison_appendix2','poison_appendix2_94',
  'prtr_type','prtr_law_no','prtr_mgmt_no','fire_service_act','special_rule','organic_rule',
  'risk_assessment','jisui','ghs_flame','ghs_flame_over','ghs_explosion','ghs_corrosive','ghs_gas_cyl',
  'ghs_skull','ghs_exclamation','ghs_environment','ghs_health'];

/** 詳細情報だけを更新する（在庫量・状態・種類には触れない） */
export async function updateLotDetails(id, values) {
  const payload = {};
  for (const k of DETAIL_FIELDS) {
    if (!(k in values)) continue;
    const v = values[k];
    if (v === '' || v === null || v === undefined) payload[k] = null;
    else if (k === 'container_volume') payload[k] = Number(v);
    else payload[k] = v;
  }
  const { data, error } = await supabase.from('pesticide_master').update(payload).eq('id', id)
    .select('id, product_name').single();
  if (error) throw new Error(toMessage(error));
  return data;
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


/**
 * Excel取込の登録・更新（v1.7.6）
 *   新規：これまでどおり insert
 *   既存：農薬名＋入荷日（＋保管場所/所在）で突き合わせ、在庫量・初期数量・単位を上書き
 * 戻り値は 新規/更新/在庫量更新/単位更新/エラー の内訳。
 */
/** v1.9.1 再取込で上書きする詳細項目 */
const DETAIL_SYNC_FIELDS = ['purchaser', 'cas_no', 'sds_available', 'poison_category', 'fire_service_act', 'risk_assessment'];

export async function upsertPesticidesBulk(list) {
  const out = { inserted: [], updated: [], weightUpdated: 0, unitUpdated: 0, detailUpdated: 0, failed: [], unchanged: 0 };
  if (!list || !list.length) return out;

  // 既存ロットを農薬名でまとめて取得
  const byName = new Map();
  const names = [...new Set(list.map((r) => r.product_name).filter(Boolean))];
  for (let i = 0; i < names.length; i += 60) {
    const chunk = names.slice(i, i + 60);
    const { data, error } = await supabase.from('pesticide_master')
      .select('*')
      .in('product_name', chunk);
    if (error) throw new Error(toMessage(error));
    (data || []).forEach((row) => {
      if (!byName.has(row.product_name)) byName.set(row.product_name, []);
      byName.get(row.product_name).push(row);
    });
  }

  const same = (a, b) => String(a || '').slice(0, 10) === String(b || '').slice(0, 10);
  const pickExisting = (row) => {
    const cand = byName.get(row.product_name) || [];
    if (!cand.length) return null;
    const byDate = cand.filter((c) => same(c.arrival_date, row.arrival_date));
    const pool = byDate.length ? byDate : cand;
    const loc = String(row.storage_location || '');
    const byLoc = pool.filter((c) => String(c.storage_location || '') === loc
      || String(c.business_office || '') === loc);
    if (byLoc.length === 1) return byLoc[0];
    if (pool.length === 1) return pool[0];
    return null;
  };

  const patchOf = (row, cur) => {
    const patch = {};
    if (Number(cur.initial_weight) !== Number(row.initial_weight)) patch.initial_weight = row.initial_weight;
    if (Number(cur.current_weight) !== Number(row.current_weight)) patch.current_weight = row.current_weight;
    if (String(cur.container_unit || '') !== String(row.container_unit || '')) patch.container_unit = row.container_unit;
    if (String(cur.unit || '') !== String(row.unit || '')) patch.unit = row.unit;
    patch.excel_initial_weight = row.excel_initial_weight;
    patch.excel_current_weight = row.excel_current_weight;
    patch.excel_unit = row.excel_unit || '';
    // v1.9.1 詳細項目（購入者 / CAS No / SDS入手 / 毒劇物区分 / 消防法 / リスクアセスメント）は
    // 再取込で上書きする。値が変わった項目だけを patch に載せる。
    for (const k of DETAIL_SYNC_FIELDS) {
      if (!(k in row)) continue;
      if (String(cur[k] ?? '') !== String(row[k] ?? '')) patch[k] = row[k] === '' ? null : row[k];
    }
    return patch;
  };

  const inserts = [];
  for (const row of list) {
    const cur = pickExisting(row);
    if (!cur) { inserts.push(row); continue; }
    const patch = patchOf(row, cur);
    const weightChanged = 'initial_weight' in patch || 'current_weight' in patch;
    const unitChanged = 'unit' in patch || 'container_unit' in patch || 'source_unit' in patch;
    const detailChanged = DETAIL_SYNC_FIELDS.some((k) => k in patch);
    if (!weightChanged && !unitChanged && !detailChanged) {
      out.unchanged += 1;
      continue;
    }
    const { error } = await supabase.from('pesticide_master').update(patch).eq('id', cur.id);
    if (error) { out.failed.push({ row, message: toMessage(error) }); continue; }
    out.updated.push({ id: cur.id, lot_id: cur.lot_id, product_name: cur.product_name, patch });
    if (weightChanged) out.weightUpdated += 1;
    if (unitChanged) out.unitUpdated += 1;
    if (detailChanged) out.detailUpdated += 1;
  }

  const CHUNK = 40;
  for (let i = 0; i < inserts.length; i += CHUNK) {
    const chunk = inserts.slice(i, i + CHUNK);
    const { data, error } = await supabase.from('pesticide_master').insert(chunk)
      .select('id, lot_id, product_name');
    if (!error) { out.inserted.push(...(data || [])); continue; }
    for (const row of chunk) {
      const single = await supabase.from('pesticide_master').insert(row).select('id, lot_id, product_name').single();
      if (single.error) out.failed.push({ row, message: toMessage(single.error) });
      else out.inserted.push(single.data);
    }
  }
  return out;
}

/* ------------------------------------------ v1.7.6 v_inventory 診断 */
/**
 * 農薬一覧ビューに chemical_type があるかを確認する（読み取りのみ）。
 * 無い場合は SQL（sql/v_inventory_v1.5.4.sql）の実行が必要。
 */
export async function probeInventoryView() {
  const { error } = await supabase.from('v_inventory').select('chemical_type').limit(1);
  if (!error) return { ok: true };
  const msg = error.message || String(error);
  const missing = error.code === '42703' || /chemical_type.*does not exist|column .*chemical_type/i.test(msg);
  console.warn('[inventory] v_inventory 診断', { ok: false, missing, code: error.code, message: msg });
  return {
    ok: false, missing, code: error.code || '', message: msg,
    hint: missing ? 'sql/v_inventory_v1.5.4.sql を Supabase SQL Editor で実行してください。' : 'DB接続・権限を確認してください。',
  };
}

/* ------------------------------------------ v1.7.6 DBオブジェクト診断 */
/** 薬剤種類更新機能が実際に使う DB オブジェクト（これ以外は使いません）。 */
export const TYPE_IMPORT_OBJECTS = [
  { kind: 'table', name: 'pesticide_master', note: 'SELECT(id,lot_id,product_name,chemical_type) / UPDATE(chemical_type)' },
  { kind: 'rpc',   name: 'backup_before_type_import', note: '取込前バックアップ（任意・無くても更新可）', optional: true },
  { kind: 'table', name: 'pesticide_master_type_backup', note: 'バックアップの保存先（任意）', optional: true },
  { kind: 'table', name: 'app_settings', note: '参考表示のみ（更新可否の判定には使わない）', optional: true },
];

/** アプリ全体で参照している DB オブジェクト（存在確認用の台帳）。 */
export const ALL_DB_OBJECTS = [
  { kind: 'table', name: 'pesticide_master' },
  { kind: 'table', name: 'pesticide_usage' },
  { kind: 'table', name: 'pesticide_audit_log' },
  { kind: 'table', name: 'dilution_master' },
  { kind: 'table', name: 'app_settings' },
  { kind: 'table', name: 'app_users' },
  { kind: 'table', name: 'backup_history' },
  { kind: 'table', name: 'backup_audit_log' },
  { kind: 'table', name: 'pesticide_master_type_backup', optional: true },
  { kind: 'view', name: 'v_inventory' },
  { kind: 'view', name: 'v_dashboard' },
  { kind: 'view', name: 'v_alerts' },
  { kind: 'view', name: 'v_usage' },
  { kind: 'view', name: 'v_ledger' },
  { kind: 'view', name: 'v_spray_record' },
  { kind: 'view', name: 'v_spray_detail' },
  { kind: 'view', name: 'v_backup_history' },
  { kind: 'view', name: 'v_backup_status' },
  { kind: 'view', name: 'data_counts' },
  { kind: 'rpc', name: 'backup_before_type_import' },
  { kind: 'rpc', name: 'set_spray_status' },
  { kind: 'rpc', name: 'save_spray_record' },
  { kind: 'rpc', name: 'delete_spray_record' },
  { kind: 'rpc', name: 'create_backup' },
  { kind: 'rpc', name: 'restore_backup' },
  { kind: 'rpc', name: 'ensure_periodic_backup' },
  { kind: 'rpc', name: 'begin_system_update' },
  { kind: 'rpc', name: 'verify_after_update' },
];

/** 1オブジェクトの存在を確認する。404/PGRST205 のときだけ「無い」と判定する。 */
async function checkObject(kind, name) {
  if (kind === 'rpc') {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      const body = (await res.text()).slice(0, 300);
      if (res.status === 404 && /PGRST202/.test(body)) {
        // 引数付き関数は空ボディでは「見つからない」と返るため、存在の有無は判定できない
        return { ok: null, status: 404, message: '引数付き関数のため存在を判定できません（実行時に判定）' };
      }
      if (res.status === 404) return { ok: false, status: 404, message: body };
      return { ok: true, status: res.status, message: body };
    } catch (err) {
      return { ok: null, status: 0, message: err.message };
    }
  }
  try {
    const { error, status } = await supabase.from(name).select('*', { count: 'exact', head: true });
    if (!error) return { ok: true, status: status || 200, message: '' };
    const code = error.code || '';
    if (code === 'PGRST205' || /Could not find the table|Could not find the relation|schema cache/i.test(error.message)) {
      return { ok: false, status, code, message: error.message };
    }
    // 権限エラー等は「存在するが読めない」
    return { ok: true, status, code, message: error.message, note: '存在するが権限エラー' };
  } catch (err) {
    return { ok: null, status: 0, message: err.message };
  }
}

/**
 * DB オブジェクトの存在診断。結果は「OK 名前」「NG 名前」形式の行でも返す。
 * 判定は 404/PGRST205 のときだけ NG（権限エラーは OK 扱い）。
 */
export async function diagnoseDb(scope = 'all') {
  const list = scope === 'typeImport' ? TYPE_IMPORT_OBJECTS : ALL_DB_OBJECTS;
  const items = [];
  for (const o of list) {
    const r = await checkObject(o.kind, o.name);
    items.push({ ...o, ...r, label: `${r.ok ? 'OK' : (r.ok === null ? '??' : 'NG')} ${o.name}` });
  }
  const lines = items.map((i) => i.label);
  const unknownNote = (i) => i.ok === null && i.kind === 'rpc';
  lines.forEach((l) => console.log(`[db-diag] ${l}`));
  const ng = items.filter((i) => i.ok === false);
  const unknown = items.filter((i) => i.ok === null);
  console.log('[db-diag] 集計', { total: items.length, ok: items.length - ng.length - unknown.length, ng: ng.length, unknown: unknown.length });
  if (ng.length) console.warn('[db-diag] 不足しているオブジェクト', ng.map((i) => `${i.kind}:${i.name} (${i.status})`));
  return { items, lines, ng, unknown, ok: ng.length === 0 };
}

/* ------------------------------------------ v1.7.6 薬剤種類の一括更新 */
/**
 * 薬剤種類更新の前提を「読み取りのみ」で点検する。
 * 判定に使うのは chemical_type 列の有無だけ。バージョンは参考表示。
 */
export async function probeTypeImport() {
  const out = {
    column: { ok: false, name: 'pesticide_master.chemical_type', error: '未確認' },
    table: { ok: false, name: 'pesticide_master_type_backup', error: '未確認' },
    rpc: { ok: false, name: 'backup_before_type_import()', error: '未確認' },
    settings: { ok: false, name: 'app_settings(system).value', value: null, error: '未確認' },
    ready: false,
  };

  try {
    const { error } = await supabase.from('pesticide_master').select('chemical_type').limit(1);
    out.column = error
      ? { ok: false, name: 'pesticide_master.chemical_type', error: error.message, code: error.code }
      : { ok: true, name: 'pesticide_master.chemical_type' };
  } catch (err) {
    out.column = { ok: false, name: 'pesticide_master.chemical_type', error: err.message };
  }

  try {
    const { error } = await supabase.from('pesticide_master_type_backup').select('snap_id').limit(1);
    out.table = error
      ? { ok: false, name: 'pesticide_master_type_backup', error: error.message, code: error.code }
      : { ok: true, name: 'pesticide_master_type_backup' };
  } catch (err) {
    out.table = { ok: false, name: 'pesticide_master_type_backup', error: err.message };
  }

  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/backup_before_type_import`, {
      method: 'GET',
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
    });
    // 404 のときだけ「関数なし」。405/400 は存在する（GET 不可）ため OK 扱い。
    out.rpc = res.status === 404
      ? { ok: false, name: 'backup_before_type_import()', error: 'HTTP 404：関数が見つかりません' }
      : { ok: true, name: 'backup_before_type_import()', status: res.status };
  } catch (err) {
    out.rpc = { ok: null, name: 'backup_before_type_import()', error: err.message };
  }

  try {
    const { data, error } = await supabase.from('app_settings')
      .select('key,value').eq('key', 'system').maybeSingle();
    out.settings = error
      ? { ok: false, name: 'app_settings(system).value', value: null, error: error.message }
      : { ok: true, name: 'app_settings(system).value', value: data ? data.value : null };
  } catch (err) {
    out.settings = { ok: false, name: 'app_settings(system).value', value: null, error: err.message };
  }

  // 更新可否は「chemical_type 列があるか」だけで決める（バージョンは見ない）。
  // 権限エラー（42501）は「列の有無を確認できない」だけなので、実行は許可して実エラーを出す。
  const perm = out.column.code === '42501' || /permission denied/i.test(String(out.column.error || ''));
  out.columnUnknown = !out.column.ok && perm;
  out.ready = !!out.column.ok || perm;
  return out;
}

/** DBバックアップが使えないときの代替：更新対象行を全列で読み出す（読み取りのみ）。 */
export async function fetchRowsForBackup(ids) {
  const out = [];
  const list = (ids || []).filter(Boolean);
  for (let i = 0; i < list.length; i += 200) {
    const chunk = list.slice(i, i + 200);
    const { data, error } = await supabase.from('pesticide_master').select('*').in('id', chunk);
    if (error) throw new Error(toMessage(error));
    out.push(...(data || []));
  }
  return out;
}

/** 取込前バックアップを作成し、snap_id を返す（sql/chemical_type_import_v1.5.1.sql） */
export async function backupBeforeTypeImport() {
  const { data, error } = await supabase.rpc('backup_before_type_import');
  if (error) throw new Error(toMessage(error));
  return data;
}

/** 照合に使う全ロット（id・lot_id・品名・現在の種類）。1000件ずつページング。 */
export async function fetchAllLotsForTypeImport() {
  const PAGE = 1000;
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from('pesticide_master')
      .select('id, lot_id, product_name, chemical_type')
      .order('lot_id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(toMessage(error));
    out.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return out;
}

/** chemical_type だけを更新する（残量・状態などには触れない）。 */
export async function updateChemicalType(id, chemicalType) {
  const { data, error } = await supabase.from('pesticide_master')
    .update({ chemical_type: chemicalType })
    .eq('id', id)
    .select('id, lot_id, chemical_type')
    .single();
  if (error) throw new Error(toMessage(error));
  return data;
}


/** GHS ラベルだけを一括更新する（他の列には触れない）。pairs = [{ id, marks }] */
export async function updateGhsBulk(pairs, onProgress) {
  const CHUNK = 10;
  const done = [];
  const failed = [];
  for (let i = 0; i < pairs.length; i += CHUNK) {
    const chunk = pairs.slice(i, i + CHUNK);
    const results = await Promise.all(chunk.map(async (p) => {
      const payload = {};
      Object.entries(p.marks || {}).forEach(([k, v]) => { payload[k] = v || null; });
      const { error } = await supabase.from('pesticide_master').update(payload).eq('id', p.id);
      return error ? { ...p, error: toMessage(error) } : { ...p, ok: true };
    }));
    for (const r of results) (r.ok ? done : failed).push(r);
    if (onProgress) onProgress(Math.min(i + CHUNK, pairs.length), pairs.length);
  }
  return { done, failed };
}

/** chemical_type が「未分類」の行（ロット単位）を取得する。 */
export async function fetchUnclassified() {
  const { data, error } = await supabase.from('pesticide_master')
    .select('id, lot_id, product_name, chemical_type, hazard_type')
    .or('chemical_type.is.null,chemical_type.eq.未分類,hazard_type.is.null,hazard_type.eq.未分類')
    .order('product_name', { ascending: true })
    .limit(2000);
  if (error) throw new Error(toMessage(error));
  return data || [];
}

/* ------------------------------------------ v1.7.6 薬剤種類管理 */
/** 品名 → { chemical_type, hazard_type } の対応表（自動補完用）。 */
export async function fetchProductTypeMap() {
  const { data, error } = await supabase.from('pesticide_master')
    .select('product_name, chemical_type, hazard_type')
    .limit(5000);
  if (error) throw new Error(toMessage(error));
  const map = new Map();
  for (const r of data || []) {
    const k = String(r.product_name || '').trim();
    if (!k) continue;
    const prev = map.get(k) || {};
    map.set(k, {
      chemical_type: prev.chemical_type || (r.chemical_type && r.chemical_type !== '未分類' ? r.chemical_type : ''),
      hazard_type: prev.hazard_type || (r.hazard_type && r.hazard_type !== '未分類' ? r.hazard_type : ''),
    });
  }
  return map;
}

/**
 * 複数行の chemical_type をまとめて更新する（更新するのは chemical_type のみ）。
 * pairs = [{ id, chemical_type }]。onProgress(done, total) で進捗を返す。
 */
export async function updateChemicalTypesBulk(pairs, onProgress) {
  const CHUNK = 10;
  const done = [];
  const failed = [];
  for (let i = 0; i < pairs.length; i += CHUNK) {
    const chunk = pairs.slice(i, i + CHUNK);
    const results = await Promise.all(chunk.map(async (p) => {
      const payload = {};
      if (p.chemical_type) payload.chemical_type = p.chemical_type;
      if (p.hazard_type) payload.hazard_type = p.hazard_type;
      const { error } = await supabase.from('pesticide_master')
        .update(payload)
        .eq('id', p.id);
      return error ? { ...p, error: toMessage(error) } : { ...p, ok: true };
    }));
    for (const r of results) (r.ok ? done : failed).push(r);
    if (onProgress) onProgress(Math.min(i + CHUNK, pairs.length), pairs.length);
  }
  return { done, failed };
}

/** 取込後の分布表示用：全件の chemical_type を集計する（group by chemical_type 相当）。 */
export async function fetchChemicalTypeCounts() {
  const PAGE = 1000;
  const map = new Map();
  let total = 0;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from('pesticide_master')
      .select('chemical_type')
      .order('chemical_type', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(toMessage(error));
    for (const row of data || []) {
      const key = row.chemical_type && String(row.chemical_type).trim() ? row.chemical_type : '未分類';
      map.set(key, (map.get(key) || 0) + 1);
      total += 1;
    }
    if (!data || data.length < PAGE) break;
  }
  return {
    total,
    rows: [...map.entries()]
      .map(([chemical_type, count]) => ({ chemical_type, count }))
      .sort((a, b) => b.count - a.count || String(a.chemical_type).localeCompare(String(b.chemical_type), 'ja')),
  };
}


/* ---------------------------------------------- 防除記録→使用履歴の反映保証（v1.7.7） */
/** 指定した防除記録に紐づく使用履歴の件数 */
export async function countUsageForRecord(recordId) {
  const { count, error } = await supabase
    .from('pesticide_usage').select('id', { count: 'exact', head: true })
    .eq('spray_record_id', recordId);
  if (error) throw new Error(toMessage(error));
  return count || 0;
}

/** 3テーブルの件数（保存後の確認用） */
export async function fetchTableCounts() {
  const [a, b, c] = await Promise.all([
    supabase.from('spray_record').select('id', { count: 'exact', head: true }),
    supabase.from('spray_record_details').select('id', { count: 'exact', head: true }),
    supabase.from('pesticide_usage').select('id', { count: 'exact', head: true }),
  ]);
  return {
    spray_record: a.count ?? null,
    spray_record_details: b.count ?? null,
    pesticide_usage: c.count ?? null,
  };
}

/** ロットの現在庫・単位（保存前後の比較用） */
export async function fetchLotStocks(ids) {
  const list = (ids || []).filter(Boolean);
  if (!list.length) return [];
  const { data, error } = await supabase
    .from('pesticide_master')
    .select('*')
    .in('id', list);
  if (error) throw new Error(toMessage(error));
  return data || [];
}

/**
 * 保存後に使用履歴が0件なら、その場で作る（冪等）。
 * 1) 既にあれば何もしない 2) RPC ensure_spray_usage 3) 旧DBならRESTで直接生成
 */
export async function ensureSprayUsageSafe(recordId, details, header) {
  const have = await countUsageForRecord(recordId).catch(() => 0);
  if (have > 0) return { created: 0, usage_count: have, via: 'existing' };

  try {
    const { data, error } = await supabase.rpc('ensure_spray_usage', { p_id: recordId });
    if (error) throw new Error(toMessage(error));
    return { ...(data || {}), via: 'rpc' };
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (!/関数が見つかりません|does not exist|PGRST202|Could not find the function/i.test(msg)) throw err;
  }

  // 旧DB向けフォールバック：明細から使用履歴を作る（既存データは消さない）
  const total = Number(header.total_spray_volume_l || 0);
  const lots = await fetchLotStocks(details.map((d) => d.pesticide_id));
  const lotOf = (id) => lots.find((l) => l.id === id) || {};
  const doseOf = (dil) => Math.round((total / Number(dil || 1)) * 1000 * 100) / 100;
  const rowsOut = details.map((d) => {
    const lot = lotOf(d.pesticide_id);
    const unit = unitOfMaster(lot);
    const factor = (unit === 'g' || unit === 'mL' || unit === 'ml') ? 1000 : 1;
    return {
      spray_record_id: recordId,
      pesticide_id: d.pesticide_id,
      usage_date: header.spray_date,
      field_name: [header.field_name, header.house_name].filter(Boolean).join(' '),
      worker: header.worker || '',
      checker: header.checker || '',
      lot_id: lot.lot_id || '',
      product_name: lot.product_name || '',
      chemical_type: d.chemical_type || '',
      standard_dilution: d.standard_dilution || null,
      actual_dilution: d.actual_dilution,
      spray_volume_l: total,
      used_weight: Math.round((total / Number(d.actual_dilution || 1)) * factor * 1000) / 1000,
      usage_count: d.usage_count || 1,
      remarks: header.remarks || '',
      source: 'spray',
    };
  });

  const { error: insErr } = await supabase.from('pesticide_usage').insert(rowsOut);
  if (insErr) throw new Error(toMessage(insErr));

  for (const r of rowsOut) {
    await supabase.from('spray_record_details')
      .update({ used_weight: r.used_weight, dose_ml: doseOf(r.actual_dilution) })
      .eq('spray_record_id', recordId)
      .eq('pesticide_id', r.pesticide_id);
  }

  const now = await countUsageForRecord(recordId).catch(() => rowsOut.length);
  return { created: rowsOut.length, usage_count: now, via: 'rest' };
}

/** 保存結果の検証（実際にDBから読み直して数える） */
export async function verifySpraySave(recordId, ids, beforeMap) {
  const [rec, usageRows, counts, stocks] = await Promise.all([
    recordId
      ? supabase.from('v_spray_record')
        .select('id, record_no, status, detail_count, usage_rows')
        .eq('id', recordId).maybeSingle()
        .then((r) => r.data || null).catch(() => null)
      : Promise.resolve(null),
    recordId ? countUsageForRecord(recordId).catch(() => null) : Promise.resolve(null),
    fetchTableCounts().catch(() => null),
    fetchLotStocks(ids).catch(() => []),
  ]);

  const stockChanges = (stocks || []).map((l) => {
    const b = beforeMap && beforeMap[l.id] !== undefined ? Number(beforeMap[l.id]) : null;
    const a = Number(l.current_weight || 0);
    return {
      product_name: l.product_name,
      lot_id: l.lot_id,
      unit: unitOfMaster(l),
      before: b,
      after: a,
      used: b === null ? null : Math.round((b - a) * 1000) / 1000,
    };
  }).filter((c) => c.before !== null && Math.abs(c.before - c.after) > 0.0005);

  return { record: rec, usageRows, ledgerRows: usageRows, counts, stockChanges };
}


/* ---------------------------------------------- 防除記録一覧（v1.7.9） */
/**
 * 状態別の件数。一覧のフィルタに関係なく、DBにある全件で数える。
 */
export async function fetchSprayRecordCounts() {
  const { data, error } = await supabase.from('spray_record').select('status');
  if (error) throw new Error(toMessage(error));
  const byStatus = {};
  (data || []).forEach((r) => {
    const key = r.status || '下書き';
    byStatus[key] = (byStatus[key] || 0) + 1;
  });
  return { total: (data || []).length, byStatus };
}

/** ビューが使えないとき、明細・使用履歴を突き合わせて一覧の列を埋める */
async function enrichSprayRows(list) {
  const ids = (list || []).map((r) => r.id).filter(Boolean);
  if (!ids.length) return [];
  const detailMap = new Map();
  const usageMap = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data: ds, error } = await supabase.from('spray_record_details')
      .select('spray_record_id, product_name, used_weight, sort_order').in('spray_record_id', chunk);
    if (error) throw new Error(toMessage(error));
    (ds || []).forEach((d) => {
      const cur = detailMap.get(d.spray_record_id) || { names: [], used: 0, count: 0 };
      cur.names.push({ name: d.product_name, order: d.sort_order });
      cur.used += Number(d.used_weight || 0);
      cur.count += 1;
      detailMap.set(d.spray_record_id, cur);
    });
    const { data: us, error: e2 } = await supabase.from('pesticide_usage')
      .select('spray_record_id').in('spray_record_id', chunk);
    if (e2) throw new Error(toMessage(e2));
    (us || []).forEach((u) => usageMap.set(u.spray_record_id, (usageMap.get(u.spray_record_id) || 0) + 1));
  }
  return list.map((r) => {
    const d = detailMap.get(r.id);
    return {
      ...r,
      status: r.status || '下書き',
      detail_count: d ? d.count : 0,
      total_used_weight: d ? d.used : 0,
      product_names: d ? d.names.sort((a, b2) => a.order - b2.order).map((n) => n.name).join(' / ') : '',
      usage_rows: usageMap.get(r.id) || 0,
    };
  });
}

/** 画面に出す「取得SQL」（PostgREST に投げている条件そのもの） */
function spraySqlText(filters, source) {
  const where = [];
  if (filters.from) where.push(`spray_date >= '${filters.from}'`);
  if (filters.to) where.push(`spray_date <= '${filters.to}'`);
  if (filters.worker) where.push(`worker ILIKE '%${filters.worker}%'`);
  if (filters.field) where.push(`field_name ILIKE '%${filters.field}%'`);
  if (filters.status) where.push(`status = '${filters.status}'`);
  return `select * from ${source}${where.length ? `\n where ${where.join('\n   and ')}` : ''}\n order by spray_date desc, record_no desc;`;
}

/**
 * 防除記録一覧の取得（多重フォールバック付き）。
 * 1) v_spray_record 2) 空/エラーなら spray_record を直接読んで明細・履歴で補完
 */
export async function fetchSprayList(filters = {}) {
  const f = {
    from: filters.from || '', to: filters.to || '', worker: filters.worker || '',
    field: filters.field || '', status: filters.status || '', location: filters.location || '',
  };

  let counts = { total: 0, byStatus: {} };
  let countError = '';
  try {
    counts = await fetchSprayRecordCounts();
  } catch (err) {
    countError = toMessage(err);
  }

  const build = (table) => {
    let q = supabase.from(table).select('*')
      .order('spray_date', { ascending: false }).order('record_no', { ascending: false });
    if (f.from) q = q.gte('spray_date', f.from);
    if (f.to) q = q.lte('spray_date', f.to);
    if (f.worker) q = q.ilike('worker', `%${f.worker}%`);
    if (f.field) q = q.ilike('field_name', `%${f.field}%`);
    if (f.status) q = q.eq('status', f.status);
    return q;
  };

  let all = [];
  let source = 'v_spray_record';
  let viewError = '';
  try {
    all = await rows(build('v_spray_record'));
  } catch (err) {
    viewError = toMessage(err);
  }
  if (viewError || (!all.length && counts.total > 0)) {
    const base = await rows(build('spray_record'));
    all = await enrichSprayRows(base);
    source = viewError
      ? `spray_record（ビュー不可：${viewError}）`
      : 'spray_record（ビューが0件のため直接取得）';
  }

  const filtered = f.location ? await filterSprayRecordsByLocation(all, f.location) : all;

  return {
    all,
    rows: filtered,
    counts,
    countError,
    fetched: { total: all.length, matched: filtered.length, excluded: all.length - filtered.length },
    source,
    sql: spraySqlText(f, source.startsWith('v_spray_record') ? 'v_spray_record' : 'spray_record'),
  };
}


/* ---------------------------------------------- 削除（管理者パスワード・v1.8.0） */
export async function ensureAdminPassword() {
  const { data, error } = await supabase.rpc('ensure_admin_password');
  if (error) throw new Error(toMessage(error));
  return data || { initialized: false };
}

export async function adminPasswordStatus() {
  const { data, error } = await supabase.rpc('admin_password_status');
  if (error) throw new Error(missingRpc(error) || toMessage(error));
  return data || { configured: false };
}

export async function setAdminPassword(current, next) {
  const { data, error } = await supabase.rpc('set_admin_password', {
    p_current: current || '', p_next: next || '',
  });
  if (error) throw new Error(missingRpc(error) || toMessage(error));
  return data;
}

/** PostgREST のスキーマキャッシュ未更新を、対処法の分かる文言に置き換える */
function missingRpc(error) {
  const msg = (error && error.message) || '';
  if (/Could not find the function|schema cache/i.test(msg)) {
    return 'この機能のSQLがまだデータベースにありません。Supabase SQL Editor で sql/fix_system_settings_v1.8.3.sql を実行してください（実行後に自動で再読み込みされます）。';
  }
  return '';
}

export async function verifyAdminPassword(password) {
  const { data, error } = await supabase.rpc('verify_admin_password', { p_password: password });
  if (error) throw new Error(missingRpc(error) || toMessage(error));
  return data === true;
}

export async function deleteSprayRecordAdmin(id, password) {
  const { data, error } = await supabase.rpc('delete_spray_record_admin', {
    p_id: id, p_password: password, p_ip: null,
  });
  if (error) throw new Error(missingRpc(error) || toMessage(error));
  return data;
}

export async function deleteUsageAdmin(id, password) {
  const { data, error } = await supabase.rpc('delete_usage_admin', {
    p_id: id, p_password: password, p_ip: null,
  });
  if (error) throw new Error(missingRpc(error) || toMessage(error));
  return data;
}

export async function fetchDeleteLog(limit = 20) {
  const { data, error } = await supabase.rpc('fetch_delete_log', { p_limit: limit });
  if (error) throw new Error(toMessage(error));
  return Array.isArray(data) ? data : (data || []);
}


/* ---------------------------------------------------------------- システムバージョン（v1.8.5） */
/** app_settings(key='system').value.version を読む */
export async function fetchSystemVersion() {
  try {
    const { data, error } = await supabase.from('app_settings')
      .select('key,value').eq('key', 'system').maybeSingle();
    if (error) throw new Error(error.message);
    return { stored: (data && data.value && data.value.version) || null };
  } catch (err) {
    throw new Error(`app_settings を読めません：${err.message}`);
  }
}

/** app_settings(key='system').value.version を更新する（他キーは保持） */
export async function updateSystemVersion(version) {
  const { data, error } = await supabase.from('app_settings')
    .select('value').eq('key', 'system').maybeSingle();
  if (error) throw new Error(error.message);
  const value = { ...((data && data.value) || {}), version, updated_at: new Date().toISOString() };
  const res = await supabase.from('app_settings').update({ value }).eq('key', 'system');
  if (res.error) throw new Error(res.error.message);
  return value;
}
