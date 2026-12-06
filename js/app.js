/**
 * 農薬在庫管理システム v1.7.6 — 画面ロジック
 */
import * as db from './db.js';
import { APP_VERSION, APP_BUILD, MAX_SPRAY_ITEMS, CHEMICAL_TYPES, CHEMICAL_TYPES_ALL, UNCLASSIFIED,
         DOSE_FACTOR, WEIGHT_UNIT, SPRAY_STATUSES, SPRAY_STATUS_FLOW, SPRAY_STATUS_NOTE,
         LOT_STOCK_UNIT, LOT_FILTER_TEXT, CHEMICAL_TYPE_LEGACY, HAZARD_TYPES, HAZARD_TYPES_ALL,
         ALLOWED_EMAIL_DOMAIN, STORAGE_LOCATIONS, SPRAY_FIELDS, TARGET_CROPS, normalizeFieldName } from './config.js';
import { stockUnitOf, stockValue, fmtWeight, compareProductName, toBaseUnit, baseUnitOf, unitOfMaster } from './config.js';

/* ---------------------------------------------------------------- 散布場所マスター（v1.9.0）
 * 防除記録作成・防除記録一覧・使用履歴一覧・農薬使用台帳・手動入力のすべてが
 * この1つの集合を参照する。画面ごとに選択肢を別管理しない。
 */
const FIELD_MASTER = new Set(SPRAY_FIELDS);

/** 表記ゆれを正規化してマスターへ寄せる */
function canonField(name) {
  return normalizeFieldName(name, [...FIELD_MASTER]);
}

/** 既存データの散布場所をマスターへ登録（新しい圃場名も選択肢に載る） */
function registerFields(values) {
  for (const v of values || []) {
    const c = canonField(v);
    if (c) FIELD_MASTER.add(c);
  }
}

/** 散布場所の並び（マスター定義順 → 五十音） */
function fieldList() {
  const order = [...SPRAY_FIELDS];
  const rest = [...FIELD_MASTER].filter((f) => !order.includes(f)).sort((a, b) => a.localeCompare(b, 'ja'));
  return [...order, ...rest];
}

/** プルダウン用HTML。allLabel を渡すと先頭に「すべて」を入れる */
function fieldOptionsHtml(current = '', { allLabel = '' } = {}) {
  const cur = canonField(current) || '';
  const opts = [];
  if (allLabel) opts.push(`<option value="" ${cur ? '' : 'selected'}>${esc(allLabel)}</option>`);
  for (const f of fieldList()) {
    opts.push(`<option value="${esc(f)}" ${cur === f ? 'selected' : ''}>${esc(f)}</option>`);
  }
  return opts.join('');
}

/** 在庫量を g / mL で表示する（v1.8.4。kg / L は ×1000 して換算） */
function wtUnit(lot) { return baseUnitOf(stockUnitOf(lot?.container_unit, lot?.product_name)); }
function wtText(lot, value) {
  const b = toBaseUnit(stockValue(value), stockUnitOf(lot?.container_unit, lot?.product_name));
  return `${fmtWeight(b.value)} ${b.unit}`;
}

/** 使用量・在庫量の表示（行ごとの単位で g / mL） */
function qtyOf(row, value) {
  const unit = row?.base_unit || unitOfMaster(row);
  const v = value === undefined ? (row?.base_used ?? row?.used_weight) : value;
  return toBaseUnit(v, unit);
}
function qtyText(row, value) {
  const b = qtyOf(row, value);
  return `${fmtWeight(b.value)} ${b.unit}`;
}
/**
 * 防除記録の使用量（v1.8.5）
 * 散布液量 L × 1000 ÷ 実使用倍率 = g / mL。単位は農薬マスターの unit。
 * 保存値が欠けていても帳票・詳細・台帳で同じ値になるよう、ここで一本化する。
 */
function sprayUsed(record, d) {
  const total = Number(record?.total_spray_volume_l) || 0;
  const dil = Number(d?.actual_dilution) || 0;
  const unit = baseUnitOf(d?.base_unit || d?.unit_raw || d?.unit || 'g');
  if (total > 0 && dil > 0) return { value: Math.round((total * DOSE_FACTOR / dil) * 1000) / 1000, unit };
  const v = Number(d?.base_used ?? d?.used_weight ?? 0) || 0;
  return { value: v, unit };
}
function sprayUsedText(record, d) {
  const u = sprayUsed(record, d);
  return `${fmtWeight(u.value)} ${u.unit}`;
}

/** g と mL を混ぜずに合計する */
function sumByUnit(list, pick) {
  const map = new Map();
  for (const row of list || []) {
    const b = pick(row);
    map.set(b.unit, (map.get(b.unit) || 0) + b.value);
  }
  const parts = [...map.entries()].map(([u, v]) => `${fmtWeight(v)} ${u}`);
  return parts.length ? parts.join(' ／ ') : `0 ${WEIGHT_UNIT}`;
}

import { normalizeChemicalType, parseTypeFile, nameKey, lotKey, similarity, parseGhsFile } from './excel.js';
import { printDocument, printHtml, downloadCsv, downloadExcel, stamp } from './exporters.js';
import * as backup from './backup.js';

/* ---------------------------------------------------------------- 共通 */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const STATUSES = ['未使用', '使用中', '使用済', '期限切れ', '廃棄'];
const TITLES = {
  dashboard: ['ダッシュボード', '在庫と防除記録の状況'],
  inventory: ['農薬一覧', '容器（ロット）ごとの在庫'],
  register: ['農薬登録', '入荷した容器を登録'],
  spray: ['防除記録', '防除用薬剤希釈倍率計算記録書'],
  'spray-new': ['防除記録の作成', '散布内容と薬剤を入力'],
  usage: ['使用履歴一覧', '誰がいつどこで何を使ったか'],
  'usage-new': ['使用履歴の入力', '手作業で使用量を記録'],
  ledger: ['農薬使用台帳', '期間で集計する使用実績'],
  export: ['CSV・帳票出力', 'CSV / Excel / PDF'],
  settings: ['システム設定', '管理者パスワード・削除監査ログ'],
  admin: ['バックアップ・復旧', '自動バックアップと管理'],
};

const state = { session: null, route: 'dashboard', params: {}, renderId: 0, cache: {} };

const INV_LABELS = { product: '品名', lot: 'ロットID', chemical: '薬剤種類', hazard: '法規区分', location: '保管場所', status: '状態', level: '有効期限' };

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const num = (v, digits = 3) => {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const fixed = n.toFixed(digits);
  // 小数点以下がある時だけ末尾0を削る（600 → 6 になる不具合の修正）
  return fixed.includes('.') ? (fixed.replace(/\.?0+$/, '') || '0') : fixed;
};

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayISO = () => iso(new Date());
const dateJP = (value) => {
  if (!value) return '—';
  const s = String(value).slice(0, 10);
  return s.replace(/-/g, '/');
};
const monthStart = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`; };

function levelOf(days) {
  if (days === null || days === undefined) return 'green';
  if (days < 30) return 'red';
  if (days < 90) return 'orange';
  if (days < 180) return 'yellow';
  return 'green';
}

function daysCell(days) {
  if (days === null || days === undefined) return '—';
  const n = Number(days);
  if (n < 0) return `期限切れ ${Math.abs(n)}日`;
  return `あと ${n} 日`;
}

const statusChip = (status) => `<span class="chip" data-s="${esc(status)}">${esc(status)}</span>`;

function toast(message, tone = 'ok') {
  const el = $('#toast');
  el.textContent = message;
  el.dataset.tone = tone;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 4200);
}

function openModal(title, html, options = {}) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = html;
  $('#modal .modal-panel').classList.toggle('is-wide', !!options.wide);
  $('#modal').hidden = false;
  document.body.style.overflow = 'hidden';
  const first = $('#modalBody input, #modalBody select, #modalBody button');
  if (first) first.focus({ preventScroll: true });
}

function closeModal() {
  $('#modal').hidden = true;
  $('#modalBody').innerHTML = '';
  document.body.style.overflow = '';
}

$('#modalClose').addEventListener('click', closeModal);
$('#modal').addEventListener('click', (event) => { if (event.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeModal(); });

/* ---------------------------------------------------------------- バックアップ */
let sessionBackedUp = false;

/** 失敗しても操作を止めない自動バックアップ */
function autoBackup(trigger, kind = 'auto') {
  return backup.auto(trigger, kind);
}

const fmtBytes = (bytes) => {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
};

const fmtDateTime = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  // 端末のタイムゾーンに関係なく日本時間で表示する
  try {
    const parts = new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(d);
    const get = (type) => (parts.find((x) => x.type === type) || {}).value || '';
    return `${get('year')}/${get('month')}/${get('day')} ${get('hour')}:${get('minute')}`;
  } catch (_) {
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
};

const COUNT_LABEL = {
  pesticide_master: '農薬マスター',
  pesticide_usage: '使用履歴',
  spray_record: '防除記録',
  spray_record_details: '防除記録の明細',
  dilution_master: '希釈倍率マスター',
  app_users: '利用者',
};

/* ---------------------------------------------------------------- 認証 */
let authMode = 'signin';

function setAuthMode(mode) {
  authMode = mode;
  const isSignIn = mode === 'signin';
  $('#tabSignIn').setAttribute('aria-selected', String(isSignIn));
  $('#tabSignUp').setAttribute('aria-selected', String(!isSignIn));
  $('#authTitle').textContent = isSignIn ? 'ログイン' : '新規登録';
  $('#authSubmit').textContent = isSignIn ? 'ログイン' : '登録する';
  $('#authError').hidden = true;
  $('#authInfo').hidden = true;
}

$('#tabSignIn').addEventListener('click', () => setAuthMode('signin'));
$('#tabSignUp').addEventListener('click', () => setAuthMode('signup'));

$('#authForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const email = form.email.value.trim();
  const password = form.password.value;
  const errEl = $('#authError');
  const infoEl = $('#authInfo');
  errEl.hidden = true;
  infoEl.hidden = true;

  if (!email || !password) {
    errEl.textContent = 'メールアドレスとパスワードを入力してください。';
    errEl.hidden = false;
    return;
  }
  if (!db.isAllowedEmail(email, ALLOWED_EMAIL_DOMAIN)) {
    errEl.textContent = `このシステムは @${ALLOWED_EMAIL_DOMAIN} のメールアドレスのみ利用できます。`;
    errEl.hidden = false;
    return;
  }

  const button = $('#authSubmit');
  button.disabled = true;
  try {
    if (authMode === 'signin') {
      await db.signIn(email, password);
    } else {
      const result = await db.signUp(email, password);
      if (result.session) return;
      infoEl.textContent = `確認メールを送信しました。メールのリンクを開いてからログインしてください（@${ALLOWED_EMAIL_DOMAIN} のみ登録できます）。`;
      infoEl.hidden = false;
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    button.disabled = false;
  }
});

$('#signOutBtn').addEventListener('click', async () => {
  try { await backup.create('logout', 'auto', 'ログアウト時の自動バックアップ'); } catch (_) { /* 失敗しても継続 */ }
  await db.signOut();
  location.hash = '';
  location.reload();
});

function showApp(session) {
  // 許可ドメイン以外はアプリを表示しない（DB側トリガーと二重で防御）
  const mail = session?.user?.email || '';
  if (mail && !db.isAllowedEmail(mail, ALLOWED_EMAIL_DOMAIN)) {
    console.warn('[auth] 許可外ドメインのためサインアウト', mail);
    db.signOut().then(() => {
      $('#auth').hidden = false;
      $('#app').hidden = true;
      const err = $('#authError');
      if (err) {
        err.textContent = `このシステムは @${ALLOWED_EMAIL_DOMAIN} のアカウントのみ利用できます（ログイン中: ${mail}）。`;
        err.hidden = false;
      }
    });
    return;
  }
  state.session = session;
  $('#boot').hidden = true;
  $('#auth').hidden = true;
  $('#connError').hidden = true;
  $('#app').hidden = false;
  $('#railEmail').textContent = session?.user?.email || '—';
  if (!location.hash) location.hash = '#/dashboard';

  if (!sessionBackedUp) {
    sessionBackedUp = true;
    autoBackup('login').then(() => backup.ensurePeriodic());
  }

  route();
}

/* ---------------------------------------------------------------- ルーティング */
function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const name = path.split('/')[0] || 'dashboard';
  const params = {};
  new URLSearchParams(qs || '').forEach((v, k) => { params[k] = v; });
  const parts = path.split('/');
  const sub = parts[1] || '';
  if (sub && sub !== 'new') params.id = sub;
  return { name: sub === 'new' ? `${name}-new` : name, params };
}

const ROUTES = {
  dashboard: () => viewDashboard(),
  inventory: (root, params, id) => viewInventory(root, params, id),
  register: (root, params, id) => viewRegister(root, params, id),
  spray: (root, params, id) => viewSpray(root, params, id),
  'spray-new': (root, params, id) => viewSprayForm(root, params, id),
  usage: (root, params, id) => viewUsage(root, params, id),
  'usage-new': (root, params, id) => viewUsageNew(root, params, id),
  ledger: (root, params, id) => viewLedger(root, params, id),
  chemical: (root, params, id) => viewChemicalTypes(root, params, id),
  export: (root, params, id) => viewExport(root, params, id),
  settings: (root, params, id) => viewSettings(root, params, id),
  admin: (root, params, id) => viewAdmin(root, params, id),
};

async function route() {
  if (!state.session) return;
  const { name, params } = parseRoute();
  const view = ROUTES[name] ? name : 'dashboard';
  state.route = view;
  state.params = params;
  const [title] = TITLES[view] || TITLES.dashboard;
  $('#pageSub').textContent = `${title} ／ ${dateJP(todayISO())} 現在`;
  document.title = `${title}｜農薬在庫管理システム`;
  $$('[data-nav]').forEach((el) => el.classList.toggle('is-active', el.dataset.nav === view));

  const id = ++state.renderId;
  const main = $('#view');
  main.innerHTML = '<div class="empty">読み込んでいます…</div>';
  try {
    await ROUTES[view](main, params, id);
  } catch (err) {
    if (id !== state.renderId) return;
    main.innerHTML = `<div class="card empty"><strong>表示できませんでした</strong>${esc(err.message)}</div>`;
  }
  if (id === state.renderId) window.scrollTo({ top: 0 });
}

window.addEventListener('hashchange', route);

/* ---------------------------------------------------------------- ダッシュボード */
async function viewDashboard() {
  const { metrics: m, alerts, sprays, recent } = await db.fetchDashboard();

  const kpis = [
    ['登録農薬数', m.total_count, 'ロット', '#/inventory', 'pine'],
    ['使用中農薬数', m.in_use_count, '件', `#/inventory?status=${encodeURIComponent('使用中')}`, 'green'],
    ['期限180日以内', m.expiring_180, '件', '#/inventory?level=d180', 'yellow'],
    ['期限90日以内', m.expiring_90, '件', '#/inventory?level=d90', 'orange'],
    ['期限30日以内', m.expiring_30, '件', '#/inventory?level=d30', 'red'],
    ['在庫不足', m.low_stock_count, '件', '#/inventory?level=low', 'red'],
  ];

  const near = (alerts || []).slice(0, 5);
  const low = (alerts || []).filter((a) => a.is_low_stock).slice(0, 5);

  $('#view').innerHTML = `
    <div class="page-head">
      <div>
        <h2>ダッシュボード</h2>
        <p>${dateJP(todayISO())} 現在 ／ 期限切れ ${m.expired_count || 0} 件 ／ 残量合計 ${num(m.total_remaining)} ${WEIGHT_UNIT} ／ 防除記録 ${m.spray_count || 0} 件</p>
      </div>
      <div class="spacer"></div>
      <a class="btn" href="#/ledger">使用台帳を見る</a>
      <a class="btn btn-primary" href="#/spray/new">防除記録を作成</a>
    </div>

    <section class="kpis">
      ${kpis.map(([label, value, unit, href, tone]) => `
        <a class="kpi" data-tone="${tone}" href="${href}">
          <span>${label}</span>
          <b>${Number(value) || 0}<em>${unit}</em></b>
        </a>`).join('')}
    </section>

    <div class="grid-2">
      <section class="card">
        <div class="card-head">
          <h3>最近の防除記録</h3>
          <a href="#/spray">すべて見る</a>
        </div>
        ${sprays.length ? `
          <ul class="feed">
            ${sprays.map((s) => `
              <li>
                <a href="#/spray" data-open-spray="${esc(s.id)}">
                  <span class="feed-date">${dateJP(s.spray_date)}</span>
                  <span class="feed-main">
                    <strong>${esc(s.field_name) || '—'}${cropOf(s) ? ` ${esc(cropOf(s))}` : ''}</strong>
                    <em>${esc(s.product_names || '—')}</em>
                  </span>
                  <span class="feed-meta">${num(s.total_spray_volume_l, 1)} L</span>
                </a>
              </li>`).join('')}
          </ul>` : '<div class="empty">まだ防除記録がありません。<a href="#/spray/new">防除記録を作成する</a></div>'}
      </section>

      <section class="card">
        <div class="card-head">
          <h3>期限が近いロット</h3>
          <a href="#/inventory?level=d180">一覧</a>
        </div>
        ${near.length ? `
          <table class="data compact">
            <thead><tr><th>品名</th><th>有効期限</th><th>残り</th></tr></thead>
            <tbody>
              ${near.map((a) => `
                <tr class="is-click" data-open-lot="${esc(a.id)}">
                  <td>${esc(a.product_name)}<span class="sub-mono">${esc(a.lot_id)}</span></td>
                  <td class="mono">${dateJP(a.expiry_date)}</td>
                  <td><span class="dot" data-level="${a.alert_level}"></span>${daysCell(a.days_left)}</td>
                </tr>`).join('')}
            </tbody>
          </table>` : '<div class="empty">180日以内に期限を迎えるロットはありません。</div>'}
      </section>
    </div>

    <div class="grid-2">
      <section class="card">
        <div class="card-head">
          <h3>在庫が少ないロット</h3>
          <a href="#/inventory?level=low">一覧</a>
        </div>
        ${low.length ? `
          <table class="data compact">
            <thead><tr><th>品名</th><th>現在在庫</th><th>初期重量</th></tr></thead>
            <tbody>
              ${low.map((a) => `
                <tr class="is-click" data-open-lot="${esc(a.id)}">
                  <td>${esc(a.product_name)}<span class="sub-mono">${esc(a.lot_id)}</span></td>
                  <td class="num">${num(a.current_weight)}</td>
                  <td class="num muted">${num(a.initial_weight)}</td>
                </tr>`).join('')}
            </tbody>
          </table>` : '<div class="empty">在庫不足のロットはありません。</div>'}
      </section>

      <section class="card">
        <div class="card-head"><h3>最近の使用</h3><a href="#/usage">一覧</a></div>
        ${recent.length ? `
          <ul class="feed">
            ${recent.map((u) => `
              <li>
                <a href="#/usage?product=${encodeURIComponent(u.product_name)}">
                  <span class="feed-date">${dateJP(u.usage_date)}</span>
                  <span class="feed-main"><strong>${esc(u.product_name)}</strong><em>${esc(u.field_name || '—')} ／ ${esc(u.worker || '—')}</em></span>
                  <span class="feed-meta">${qtyText(u)}</span>
                </a>
              </li>`).join('')}
          </ul>` : '<div class="empty">まだ使用履歴がありません。</div>'}
      </section>
    </div>

    <section class="card" id="backupStatusCard">
      <div class="card-head">
        <h3>バックアップの状況</h3>
        <a href="#/admin">バックアップ管理</a>
      </div>
      <div class="bk-status" id="bkStatus"><span class="muted">読み込んでいます…</span></div>
    </section>

    <section class="card legend-card">
      <div class="card-head"><h3>期限の色分け</h3><span class="hint">一覧・アラート共通</span></div>
      <div class="legend">
        <span><i data-level="green"></i>緑：180日以上</span>
        <span><i data-level="yellow"></i>黄：180日未満</span>
        <span><i data-level="orange"></i>橙：90日未満</span>
        <span><i data-level="red"></i>赤：30日未満・期限切れ</span>
      </div>
    </section>
  `;

  backup.status().then((s) => {
    const el = $('#bkStatus');
    if (!el) return;
    el.innerHTML = `
      <div><span>最終バックアップ</span><b>${fmtDateTime(s.last_backup_at)}</b><em>${esc(s.last_backup_name || '—')}</em></div>
      <div><span>バックアップ件数</span><b>${s.backup_count}<em>件</em></b><em>月次 ${s.monthly_count} 件</em></div>
      <div><span>最終復元</span><b>${fmtDateTime(s.last_restore_at)}</b><em>${s.last_restore_at ? '復元済み' : '復元履歴なし'}</em></div>
      <div><span>バックアップ容量</span><b>${fmtBytes(s.total_size_bytes)}</b><em>100世代まで保持</em></div>
    `;
  }).catch(() => {
    const el = $('#bkStatus');
    if (el) el.innerHTML = '<span class="muted">バックアップ情報を取得できませんでした。</span>';
  });

  backup.ensurePeriodic();
}

/* ---------------------------------------------------------------- 農薬一覧 */
const INV_FILTER_KEYS = ['product', 'lot', 'chemical', 'hazard', 'location', 'status', 'level'];

/** 初期検索条件は「すべて空」を明示的に作る（画面に残る値を持ち込まない） */
function readInventoryFilters(params = {}) {
  const f = {};
  INV_FILTER_KEYS.forEach((key) => {
    const raw = params[key];
    f[key] = raw === undefined || raw === null ? '' : String(raw);
  });
  return f;
}

function filterRows(items, filters) {
  // サーバ側で絞り込み済み。ここは「画面側で落としていないか」を数えるための最終確認。
  return items;
}

async function viewInventory(root, params, id) {
  const filters = readInventoryFilters(params);
  const started = performance.now();
  let detail = { rows: [], total: 0 };
  let error = null;

  try {
    detail = await db.fetchInventoryDetailed(filters);
  } catch (err) {
    error = err;
  }
  if (id !== state.renderId) return;

  const items = filterRows(detail.rows, filters);
  const viewWarn = detail.viewWarning;
  const acquired = error ? 0 : detail.total;
  const shown = items.length;
  const ms = Math.round(performance.now() - started);

  // 要件2: 取得件数とフィルタ後件数をコンソールへ出す
  console.log('[inventory] 取得件数:', acquired, '/ フィルタ後件数:', shown, '/ 条件:', db.describeInventoryFilters(filters));
  if (error) console.error('[inventory] 取得エラー:', error.code || '', error.message);
  if (viewWarn) console.warn('[inventory] ビュー警告:', viewWarn);

  const filterChips = INV_FILTER_KEYS
    .filter((k) => String(filters[k] || '').trim() !== '')
    .map((k) => `<span class="chip" data-flag="low">${esc(INV_LABELS[k])}: ${esc(filters[k])}</span>`)
    .join(' ');

  const counts = error
    ? '<b class="is-error">取得できませんでした</b>'
    : `取得 <b>${acquired}</b> 件 ／ 表示 <b>${shown}</b> 件`;

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>農薬一覧</h2>
        <p class="count-line">${counts}${filterChips ? ` ／ ${filterChips}` : ''}</p>
      </div>
      <div class="spacer"></div>
      <button class="btn" type="button" data-type-import>種類を更新</button>
      <button class="btn" type="button" data-ghs-import>GHSラベル取込</button>
      <button class="btn" type="button" data-action="import">Excel取込</button>
      <a class="btn btn-primary" href="#/register">農薬を登録</a>
    </div>

    <form class="card filter-bar" id="invFilter">
      <label class="field"><span>品名</span><input name="product" value="${esc(filters.product)}" placeholder="ダコニール"></label>
      <label class="field"><span>ロットID</span><input name="lot" value="${esc(filters.lot)}" placeholder="20261128"></label>
      <label class="field"><span>薬剤種類</span>
        <select name="chemical">
          <option value="">すべて</option>
          ${CHEMICAL_TYPES_ALL.map((t) => `<option value="${esc(t)}" ${filters.chemical === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
        </select>
      </label>
      <label class="field"><span>法規区分</span>
        <select name="hazard">
          <option value="">すべて</option>
          ${HAZARD_TYPES_ALL.map((t) => `<option value="${esc(t)}" ${filters.hazard === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
        </select>
      </label>
      <label class="field"><span>保管場所</span>
        <select name="location">
          <option value="">すべて</option>
          ${STORAGE_LOCATIONS.map((loc) => `<option value="${esc(loc)}" ${filters.location === loc ? 'selected' : ''}>${esc(loc)}</option>`).join('')}
        </select>
      </label>
      <label class="field"><span>状態</span>
        <select name="status">
          <option value="">すべて</option>
          ${STATUSES.map((s) => `<option value="${s}" ${filters.status === s ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
      </label>
      <label class="field"><span>有効期限</span>
        <select name="level">
          <option value="">すべて</option>
          <option value="d30" ${filters.level === 'd30' ? 'selected' : ''}>30日以内</option>
          <option value="d90" ${filters.level === 'd90' ? 'selected' : ''}>90日以内</option>
          <option value="d180" ${filters.level === 'd180' ? 'selected' : ''}>180日以内</option>
          <option value="expired" ${filters.level === 'expired' ? 'selected' : ''}>期限切れ</option>
          <option value="low" ${filters.level === 'low' ? 'selected' : ''}>在庫不足</option>
        </select>
      </label>
      <div class="filter-actions">
        <button class="btn btn-sm btn-primary" type="submit">絞り込む</button>
        <button class="btn btn-sm btn-ghost" type="button" id="invReset">解除</button>
      </div>
    </form>

    <div class="card table-card">
      ${error ? `
        <div class="empty">
          <strong>一覧を取得できませんでした</strong>
          ${esc(error.message)}${error.code ? `<span class="sub-mono">（${esc(error.code)}）</span>` : ''}
          <div style="margin-top:12px"><button class="btn btn-sm" type="button" id="invRetry">再試行</button></div>
        </div>`
      : items.length ? `
        <table class="data">
          <thead>
            <tr><th>品名</th><th>薬剤種類</th><th>法規区分</th><th>ロットID</th><th>保管場所</th><th>有効期限</th><th class="ta-r">現在在庫量</th><th>状態</th></tr>
          </thead>
          <tbody>
            ${items.map((row) => `
              <tr class="is-click" data-open-lot="${esc(row.id)}">
                <td data-label="品名"><strong>${esc(row.product_name)}</strong>${row.is_low_stock ? '<span class="chip" data-flag="low">在庫不足</span>' : ''}<span class="sub-mono">${esc(row.ingredient || '')}</span></td>
                <td data-label="薬剤種類"><span class="chip" data-flag="low">${esc(row.chemical_type || UNCLASSIFIED)}</span></td>
                <td data-label="法規区分">${row.hazard_type && row.hazard_type !== '未分類' ? `<span class="chip hazard-chip">${esc(row.hazard_type)}</span>` : '<span class="chem-none">未分類</span>'}</td>
                <td data-label="ロットID" class="mono">${esc(row.lot_id)}</td>
                <td data-label="保管場所"><span class="chip loc-chip">${esc(row.storage_location) || '—'}</span></td>
                <td data-label="有効期限" class="mono"><span class="dot" data-level="${row.alert_level}"></span>${dateJP(row.expiry_date)}<span class="sub-mono">${daysCell(row.days_left)}</span></td>
                <td data-label="現在在庫量" class="num"><b>${esc(wtText(row, row.current_weight))}</b><span class="sub-mono">/ ${esc(wtText(row, row.initial_weight))}</span></td>
                <td data-label="状態">${statusChip(row.status)}</td>
              </tr>`).join('')}
          </tbody>
        </table>`
      : acquired > 0 ? `
        <div class="empty">
          <strong>条件に合う農薬がありません（取得 ${acquired} 件 / 表示 0 件）</strong>
          絞り込み条件を変えるか「解除」を押すと全 ${acquired} 件が表示されます。
        </div>`
      : `
        <div class="empty">
          <strong>農薬が登録されていません</strong>
          データベースには 0 件です。<a href="#/register">農薬を登録する</a>か、Excel取込をお使いください。
        </div>`}
    </div>

    <div class="card debug-panel" id="invDebug">
      <div class="debug-head">
        <strong>デバッグ情報</strong>
        <span class="muted">v1.2.2 ／ 農薬一覧</span>
        <span class="spacer"></span>
        <span class="muted">${new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</span>
      </div>
      <div class="debug-grid">
        <div><span>取得件数（サーバ）</span><b class="${error ? 'is-error' : ''}">${error ? 'エラー' : `${acquired} 件`}</b></div>
        <div><span>表示件数（画面）</span><b class="${!error && acquired > 0 && shown === 0 ? 'is-error' : ''}">${shown} 件</b></div>
        <div><span>応答時間</span><b>${ms} ms</b></div>
        <div><span>エラー</span><b class="${error ? 'is-error' : ''}">${error ? esc(`${error.code || ''} ${error.message}`) : 'なし'}</b></div>
      </div>
      <div class="debug-row"><span>フィルタ条件</span><code>${esc(db.describeInventoryFilters(filters))}</code></div>
      <div class="debug-row"><span>フィルタ値（生）</span><code>${esc(JSON.stringify(filters))}</code></div>
      <div class="debug-row"><span>テーブル</span><code>public.v_inventory（select * , count: exact）</code></div>
    </div>
  `;

  $('#invFilter', root).addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const qs = new URLSearchParams();
    INV_FILTER_KEYS.forEach((key) => {
      const value = String(form[key] ? form[key].value : '').trim();
      if (value) qs.set(key, value);
    });
    location.hash = `#/inventory${qs.toString() ? `?${qs}` : ''}`;
  });

  // 要件4: 解除は画面上の入力もハッシュも全フィルタ空文字へ戻す
  $('#invReset', root).addEventListener('click', () => {
    const form = $('#invFilter', root);
    if (form) {
      INV_FILTER_KEYS.forEach((key) => {
        if (form[key]) form[key].value = '';
      });
    }
    const target = '#/inventory';
    if (location.hash === target) route();
    else location.hash = target;
  });

  if ($('#invRetry', root)) $('#invRetry', root).addEventListener('click', () => route());
}


/* ------------------------------------------ v1.7.6 詳細情報 */
const DETAIL_ROWS = [
  ['所在事業所', 'business_office'],
  ['購入者', 'purchaser'],
  ['容器記載容量', (l) => (l.container_volume == null ? '' : `${num(l.container_volume)} ${esc(l.container_unit || '')}`)],
  ['棚卸年月日', (l) => (l.inventory_date ? dateJP(l.inventory_date) : '')],
  ['登録番号', 'registration_no'],
  ['CAS No', 'cas_no'],
  ['SDS入手', (l) => sdsText(l)],
  ['毒劇物区分', (l) => l.poison_category || l.poison_class || ''],
  ['消防法', 'fire_service_act'],
  ['リスクアセスメント', 'risk_assessment'],
  ['劇物 別表第2', 'poison_appendix2'],
  ['劇物 別表第2-94', 'poison_appendix2_94'],
  ['PRTR 種別', 'prtr_type'],
  ['PRTR 政令番号', 'prtr_law_no'],
  ['PRTR 管理番号', 'prtr_mgmt_no'],
  ['特化則', 'special_rule'],
  ['有機則', 'organic_rule'],
  ['事推', 'jisui'],
];

/** SDS入手の表示（v1.9.1）。真偽値列 → 旧テキスト列の順に判定する。 */
function sdsText(lot) {
  const raw = lot.sds_available_bool !== undefined && lot.sds_available_bool !== null
    ? lot.sds_available_bool
    : lot.sds_available;
  if (raw === true || raw === 'true' || raw === 1) return '○ 入手済み';
  const t = String(raw ?? '').trim().toLowerCase();
  if (['○', '〇', '有', 'yes', 'y', 't', '1'].includes(t)) return '○ 入手済み';
  return '未入手';
}
/**
 * GHSラベル（v1.7.6）Excel P〜X列と画像の対応
 *   P 炎 / Q 炎上の炎 / R 爆発 / S 腐食性 / T ガスボンベ
 *   U どくろ / V 感嘆符 / W 環境 / X 健康有害性
 * 画像は assets/ghs/ に配置（CSP img-src 'self' の範囲内）
 */
const GHS_ROWS = [
  ['炎', 'ghs_flame', 'ghs_flame.png', 'P'],
  ['炎上の炎', 'ghs_flame_over', 'ghs_flame_over.png', 'Q'],
  ['爆弾の爆発', 'ghs_explosion', 'ghs_explosion.png', 'R'],
  ['腐食性', 'ghs_corrosive', 'ghs_corrosive.png', 'S'],
  ['ガスボンベ', 'ghs_gas_cyl', 'ghs_gas_cyl.png', 'T'],
  ['どくろ', 'ghs_skull', 'ghs_skull.png', 'U'],
  ['感嘆符', 'ghs_exclamation', 'ghs_exclamation.png', 'V'],
  ['環境', 'ghs_environment', 'ghs_environment.png', 'W'],
  ['健康有害性', 'ghs_health', 'ghs_health.png', 'X'],
];

/** GHSラベル画像の<img>を返す */
function ghsImg(file, label, cls = '') {
  return `<img class="ghs-img ${cls}" src="./assets/ghs/${file}" alt="${esc(label)}" width="64" height="64" loading="lazy">`;
}

/**
 * 対象作物（v1.7.6）。旧データは house_name にハウス名が入っているためそのまま表示する。
 */
function cropOf(rec) {
  if (!rec) return '';
  return String(rec.target_crop || '').trim() || String(rec.house_name || '').trim() || '';
}

/** v1.7.6 元Excel値とDB値の照合表 */
function excelCompare(lot) {
  if (lot.excel_current_weight === null || lot.excel_current_weight === undefined) {
    return '<h4 class="modal-sub">元Excel値との照合</h4><p class="hint">元Excel値の記録がありません。農薬一覧の「Excel一括取込」で取り込むと照合できます。</p>';
  }
  const u = wtUnit(lot);
  const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.002;
  const line = (label, ex, db) => {
    const ok = near(ex, db);
    return `<tr><td>${label}</td><td class="num">${fmtWeight(ex)}</td><td class="num">${fmtWeight(db)}</td>
      <td>${ok ? '<span class="cmp-ok">一致</span>' : '<span class="cmp-ng">不一致</span>'}</td></tr>`;
  };
  return `
    <h4 class="modal-sub">元Excel値との照合（単位：${esc(u)}）</h4>
    <table class="data cmp-table">
      <thead><tr><th>項目</th><th class="ta-r">Excel値</th><th class="ta-r">DB値</th><th>判定</th></tr></thead>
      <tbody>
        ${line('在庫量（棚卸時）', lot.excel_current_weight, stockValue(lot.current_weight, u))}
        ${line('初期数量（購入時）', lot.excel_initial_weight, stockValue(lot.initial_weight, u))}
      </tbody>
    </table>
    <p class="hint">Excelの「購入時重量」「棚卸時重量」を${esc(u)}のまま表示しています。ずれている場合は「Excel一括取込」で再取込してください。</p>`;
}

function detailValue(lot, key) {
  const v = typeof key === 'function' ? key(lot) : lot[key];
  if (v === null || v === undefined || String(v).trim() === '') return '—';
  return typeof key === 'function' ? v : esc(v);
}

function detailBlocks(lot) {
  const kv = DETAIL_ROWS
    .map(([label, key]) => `<div><span>${label}</span><b>${detailValue(lot, key)}</b></div>`)
    .join('');
  const isOn = (v) => { const t = String(v || '').normalize('NFKC').trim(); return /^[〇○◯]$/.test(t) || /^(true|有|該当)$/i.test(t); };
  const onRows = GHS_ROWS.filter(([, key]) => isOn(lot[key]));
  const onCount = onRows.length;
  // 該当ラベルだけを画像で表示
  const ghsOn = onRows.map(([label, , file, col]) => `<figure class="ghs-item" title="Excel ${col}列：${label}">
      ${ghsImg(file, label)}
      <figcaption>${esc(label)}<span class="ghs-col">${col}</span></figcaption>
    </figure>`).join('');
  // 全9区分（非該当はグレー）
  const ghsAll = GHS_ROWS.map(([label, key, file, col]) => {
    const on = isOn(lot[key]);
    return `<span class="ghs-badge ${on ? 'is-on' : 'is-off'}" title="${label}：${on ? '該当' : '非該当'}">
      ${ghsImg(file, label, on ? '' : 'is-muted')}<span class="ghs-label">${esc(label)}<span class="ghs-col">${col}</span></span>
      <span class="ghs-mark">${on ? '〇' : '—'}</span></span>`;
  }).join('');
  const filled = DETAIL_ROWS.filter(([, key]) => {
    const v = typeof key === 'function' ? key(lot) : lot[key];
    return v && String(v).trim() !== '' && String(v).trim() !== '—';
  }).length;
  return `
    <h4 class="modal-sub">詳細情報（${filled}/${DETAIL_ROWS.length}項目）</h4>
    <div class="kv-grid detail-grid">${kv}</div>
    <p class="hint" style="margin:6px 0 12px">未入力の項目は Excel 取込（農薬リスト）または詳細編集から設定できます。</p>

    <h4 class="modal-sub">GHS ラベル（該当 ${onCount}/9）</h4>
    ${onCount
      ? `<div class="ghs-labels">${ghsOn}</div>`
      : '<p class="ghs-none">該当するGHSラベルはありません。<br>農薬一覧の「GHSラベル取込」で Excel の P〜X列を取り込めます。</p>'}
    <details class="ghs-details">
      <summary>9区分すべて表示（非該当はグレー）</summary>
      <div class="ghs-grid">${ghsAll}</div>
    </details>
  `;
}


/* ------------------------------------------ v1.7.6 詳細編集 */
const EDIT_FIELDS = [
  ['business_office', '所在事業所'], ['purchaser', '購入者'],
  ['container_volume', '容器記載容量'], ['inventory_date', '棚卸年月日', 'date'],
  ['registration_no', '登録番号'], ['cas_no', 'CAS No'], ['sds_available', 'SDS入手'],
  ['poison_category', '毒劇物'], ['poison_appendix2', '劇物 別表第2'], ['poison_appendix2_94', '劇物 別表第2-94'],
  ['prtr_type', 'PRTR種別'], ['prtr_law_no', 'PRTR政令番号'], ['prtr_mgmt_no', 'PRTR管理番号'],
  ['fire_service_act', '消防法'], ['special_rule', '特化則'], ['organic_rule', '有機則'],
  ['risk_assessment', 'リスクアセスメント'], ['jisui', '事推'],
  ['ghs_flame', 'GHS 炎'], ['ghs_flame_over', 'GHS 炎上の炎'], ['ghs_explosion', 'GHS 爆発'],
  ['ghs_corrosive', 'GHS 腐食性'], ['ghs_gas_cyl', 'GHS ガスボンベ'], ['ghs_skull', 'GHS どくろ'],
  ['ghs_exclamation', 'GHS 感嘆符'], ['ghs_environment', 'GHS 環境'], ['ghs_health', 'GHS 健康有害性'],
];

async function openDetailEditor(id) {
  const { lot } = await db.fetchLot(id);
  const inputs = EDIT_FIELDS.map(([key, label, type]) => `
    <label class="field"><span>${label}</span>
      <input name="${key}" type="${type || 'text'}" value="${esc(lot[key] == null ? '' : lot[key])}">
    </label>`).join('');
  openModal(`詳細情報の編集：${esc(lot.product_name)}`, `
    <form id="detailForm" class="form-grid detail-form">
      ${inputs}
      <p class="form-error" id="detailErr" hidden></p>
      <div class="form-actions" style="grid-column:1/-1">
        <button class="btn btn-primary" type="submit">保存する</button>
        <button class="btn btn-ghost" type="button" data-close-modal>閉じる</button>
      </div>
    </form>
  `, { wide: true });

  document.getElementById('detailForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const err = document.getElementById('detailErr');
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = '保存中…';
    try {
      const values = {};
      EDIT_FIELDS.forEach(([key]) => { values[key] = form[key].value.trim(); });
      await db.updateLotDetails(id, values);
      toast('詳細情報を保存しました。');
      closeModal();
      route();
    } catch (err2) {
      err.textContent = err2.message; err.hidden = false;
      btn.disabled = false; btn.textContent = '保存する';
    }
  });
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action="edit-detail"]');
  if (btn) { e.preventDefault(); openDetailEditor(btn.dataset.id); }
});


/* ------------------------------------------ v1.7.6 GHSラベル取込 */
const GHSIMP = { parsed: null, match: null, busy: false };

function ghsImpEl() { return document.getElementById('ghsImp'); }
function ghsImpBody() { const el = ghsImpEl(); return el ? el.querySelector('#ghsImpBody') : null; }

function openGhsImport() {
  let el = ghsImpEl();
  if (!el) {
    el = document.createElement('div');
    el.id = 'ghsImp';
    el.className = 'typeimp';
    el.hidden = true;
    el.innerHTML = `
      <div class="typeimp-card" role="dialog" aria-modal="true" aria-label="GHSラベルの取込">
        <div class="typeimp-head">
          <strong>GHSラベルを Excel から取り込む</strong>
          <span class="typeimp-build">ビルド ${esc(APP_BUILD)}</span>
          <span class="spacer"></span>
          <button class="btn btn-sm btn-ghost" type="button" data-ghsimp-close>閉じる</button>
        </div>
        <div class="typeimp-body" id="ghsImpBody"></div>
      </div>`;
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target.closest('[data-ghsimp-close]')) { closeGhsImport(); return; }
      if (e.target.closest('#ghsImpAgain')) { GHSIMP.parsed = null; renderGhsPick(); return; }
      if (e.target.closest('#ghsImpRun')) { runGhsImport(); }
    });
    el.addEventListener('change', (e) => {
      const input = e.target.closest('#ghsImpFile');
      if (!input || !input.files || !input.files[0]) return;
      handleGhsFile(input.files[0]);
    });
    document.body.appendChild(el);
  }
  el.hidden = false;
  if (!GHSIMP.parsed) renderGhsPick();
}

function closeGhsImport() {
  const el = ghsImpEl();
  if (!el) return;
  el.hidden = true;
  GHSIMP.parsed = null;
  GHSIMP.match = null;
}

function renderGhsPick(message = '') {
  const body = ghsImpBody();
  if (!body) return;
  body.innerHTML = `
    <p class="typeimp-lead">Excel「農薬リスト」の <b>P〜X列（GHSラベル）</b> を読み取り、<b>農薬名が一致する農薬</b>へ反映します。</p>
    <ul class="typeimp-rules">
      <li>更新するのは <b>GHSラベル9区分だけ</b>です（在庫量・状態・薬剤種類・法規区分は変更しません）。</li>
      <li>照合は <b>農薬名</b>（前後空白・全角半角・括弧・容量単位を無視）。</li>
      <li>〇／○／有 を「該当」、空欄・ー・× を「非該当」として保存します。</li>
    </ul>
    ${message ? `<p class="form-error">${esc(message)}</p>` : ''}
    <div class="typeimp-actions">
      <label class="btn btn-primary" for="ghsImpFile">Excelファイルを選択</label>
      <input type="file" id="ghsImpFile" accept=".xlsx,.xls" hidden>
    </div>`;
}

async function handleGhsFile(file) {
  if (GHSIMP.busy) return;
  if (!/\.(xlsx|xls)$/i.test(file.name)) { renderGhsPick('Excel ファイル（.xlsx / .xls）を選択してください。'); return; }
  const body = ghsImpBody();
  body.innerHTML = '<div class="empty">GHSラベルを読み取っています…</div>';
  try {
    const parsed = await parseGhsFile(file);
    GHSIMP.parsed = parsed;
    console.log('[ghs] 取得列', parsed.columns.map((c) => `${c.letter}:${c.label}`).join(' | '),
      '/ 行数', parsed.totalRows, '/ 見出し行', parsed.headerRow);
    await renderGhsPreview();
  } catch (err) {
    renderGhsPick(err.message);
  }
}

async function renderGhsPreview() {
  const parsed = GHSIMP.parsed;
  const body = ghsImpBody();
  body.innerHTML = '<div class="empty">登録済みの農薬と照合しています…</div>';
  let lots = [];
  try { lots = await db.fetchAllLotsForTypeImport(); } catch (err) { renderGhsPick(err.message); return; }

  const byName = new Map();
  for (const l of lots) {
    const k = nameKey(l.product_name);
    if (!k) continue;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(l);
  }
  const plan = [];
  const unmatched = [];
  for (const r of parsed.records) {
    const hit = byName.get(nameKey(r.product_name));
    if (hit && hit.length) hit.forEach((l) => plan.push({ id: l.id, lot: l.lot_id, name: l.product_name, marks: r.marks }));
    else unmatched.push(r);
  }
  GHSIMP.match = { plan, unmatched };
  console.log('[ghs] 照合', { matched: plan.length, unmatched: unmatched.length, rows: parsed.records.length });

  const sample = plan.slice(0, 10).map((p) => {
    const on = Object.entries(p.marks).filter(([, v]) => v).map(([k]) => GHS_LABELS[k]).filter(Boolean);
    return `<tr><td>${esc(p.name)}</td><td class="mono">${esc(p.lot)}</td><td>${on.length ? on.map((x) => `<span class="chip ghs-chip">${esc(x)}</span>`).join(' ') : '<span class="muted">該当なし</span>'}</td></tr>`;
  }).join('');

  body.innerHTML = `
    <div class="typeimp-sum">
      <div><span>読込行</span><strong>${parsed.totalRows}<em>行</em></strong></div>
      <div><span>更新対象</span><strong class="is-ok">${plan.length}<em>件</em></strong></div>
      <div><span>未一致</span><strong class="${unmatched.length ? 'is-error' : ''}">${unmatched.length}<em>件</em></strong></div>
    </div>
    <p class="typeimp-note">
      シート：${esc(parsed.sheetName)} ／ 見出し行：${parsed.headerRow}行目 ／ 取得列：${parsed.columns.map((c) => `${c.letter}列（${c.label}）`).join('・')}
    </p>
    <div class="typeimp-cols">
      <p class="typeimp-cols-h">反映内容（先頭10件）</p>
      <div class="typeimp-cols-scroll">
        <table class="data"><thead><tr><th>農薬名</th><th>ロットID</th><th>該当ラベル</th></tr></thead><tbody>${sample}</tbody></table>
      </div>
    </div>
    <p class="form-error" id="ghsImpErr" hidden></p>
    <div class="typeimp-actions">
      <button class="btn btn-primary" type="button" id="ghsImpRun">GHSラベルを反映する</button>
      <button class="btn btn-ghost" type="button" id="ghsImpAgain">別のファイルを選ぶ</button>
    </div>`;
}

const GHS_LABELS = { ghs_flame: '炎', ghs_flame_over: '炎上の炎', ghs_explosion: '爆発', ghs_corrosive: '腐食性',
  ghs_gas_cyl: 'ガスボンベ', ghs_skull: 'どくろ', ghs_exclamation: '感嘆符', ghs_environment: '環境', ghs_health: '健康有害性' };

async function runGhsImport() {
  if (GHSIMP.busy || !GHSIMP.match) return;
  GHSIMP.busy = true;
  const body = ghsImpBody();
  const btn = body.querySelector('#ghsImpRun');
  if (btn) { btn.disabled = true; btn.textContent = '反映しています…'; }
  try {
    console.log('[ghs] BEFORE 反映', GHSIMP.match.plan.length, '件');
    const res = await db.updateGhsBulk(GHSIMP.match.plan, (done, total) => {
      if (btn) btn.textContent = `反映しています… ${done}/${total}`;
    });
    console.log('[ghs] AFTER 反映', { ok: res.done.length, failed: res.failed.length });
    GHSIMP.busy = false;
    body.innerHTML = `
      <div class="typeimp-sum">
        <div><span>更新</span><strong class="is-ok">${res.done.length}<em>件</em></strong></div>
        <div><span>失敗</span><strong class="${res.failed.length ? 'is-error' : ''}">${res.failed.length}<em>件</em></strong></div>
      </div>
      ${res.failed.length ? `<p class="form-error">${res.failed.slice(0, 5).map((f) => `${esc(f.name)}：${esc(f.error)}`).join('<br>')}</p>` : '<p class="typeimp-ok">GHSラベルを反映しました。農薬一覧の行をクリックすると詳細に表示されます。</p>'}
      <div class="typeimp-actions">
        <button class="btn btn-primary" type="button" id="ghsImpClose2">閉じる</button>
      </div>`;
    const c = body.querySelector('#ghsImpClose2');
    if (c) c.addEventListener('click', () => location.reload());
    toast(`GHSラベルを ${res.done.length}件に反映しました。`);
  } catch (err) {
    GHSIMP.busy = false;
    if (btn) { btn.disabled = false; btn.textContent = 'GHSラベルを反映する'; }
    toast(err.message, 'err');
  }
}

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-ghs-import]')) { e.preventDefault(); openGhsImport(); }
});

async function openLot(lotId) {
  const { lot, usages } = await db.fetchLot(lotId);
  openModal(`ロット ${lot.lot_id}`, `
    <div class="lot-preview">
      <span class="mono">${esc(lot.lot_id)}</span>
      <strong>${esc(lot.product_name)}</strong>
      ${statusChip(lot.status)}
      <span class="spacer"></span>
      <span class="muted">${esc(lot.storage_location || '—')}</span>
    </div>

    <div class="kv-grid">
      <div><span>成分／濃度</span><b>${esc(lot.ingredient) || '—'}</b></div>
      <div><span>保管容器</span><b>${esc(lot.container_type) || '—'}</b></div>
      <div><span>入荷年月日</span><b>${dateJP(lot.arrival_date)}</b></div>
      <div><span>有効期限</span><b>${dateJP(lot.expiry_date)}（${daysCell(lot.days_left)}）</b></div>
      <div><span>入荷重量</span><b>${esc(wtText(lot, lot.initial_weight))}</b></div>
      <div><span>現在在庫量</span><b>${esc(wtText(lot, lot.current_weight))}</b></div>
    </div>

    ${detailBlocks(lot)}

    <h4 class="modal-sub">使用履歴（${usages.length}件）</h4>
    ${usages.length ? `
      <table class="data compact">
        <thead><tr><th>使用日</th><th>散布場所</th><th>作業者</th><th class="ta-r">使用量</th><th class="ta-r">使用後</th></tr></thead>
        <tbody>
          ${usages.map((u) => `
            <tr>
              <td class="mono">${dateJP(u.usage_date)}</td>
              <td>${esc(u.field_name || '—')}</td>
              <td>${esc(u.worker || '—')}</td>
              <td class="num">${qtyText(u)}</td>
              <td class="num muted">${num(u.stock_after)}</td>
            </tr>`).join('')}
        </tbody>
      </table>` : '<div class="empty">使用履歴はありません。</div>'}

    <div class="form-actions">
      <a class="btn btn-primary" href="#/spray/new?lot=${encodeURIComponent(lot.id)}">この容器で防除記録を作成</a>
      <button class="btn" type="button" data-action="edit-detail" data-id="${esc(lot.id)}">詳細を編集</button>
      <button class="btn" type="button" data-action="retire-lot" data-id="${esc(lot.id)}">廃棄にする</button>
    </div>
  `, { wide: true });
}

/* ---------------------------------------------------------------- 農薬登録 */
async function viewRegister(root, params, id) {
  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>農薬登録</h2>
        <p>入荷した容器ごとに1件登録します。ロットIDは入荷年月日から自動で採番されます（例：${todayISO().replace(/-/g, '')}-001）。</p>
      </div>
      <div class="spacer"></div>
      <button class="btn" type="button" data-type-import>種類を更新</button>
      <button class="btn" type="button" data-action="import">Excel取込</button>
    </div>

    <div class="card form-card">
      <form id="registerForm" novalidate>
        <div id="regResult" class="form-ok" hidden></div>
        <p class="form-error" id="regError" hidden></p>

        <div class="form-grid">
          <label class="field span-2"><span>品名<span class="req">必須</span></span>
            <input name="product_name" required maxlength="120" placeholder="例：ダコニール1000" list="productList">
            <datalist id="productList"></datalist>
          </label>
          <label class="field span-2"><span>成分／濃度</span>
            <input name="ingredient" maxlength="120" placeholder="例：TPN（ジクロフルアニド）40%">
          </label>
          <label class="field"><span>薬剤種類<span class="req">必須</span></span>
            <select name="chemical_type" required>
              <option value="">— 選択 —</option>
              ${CHEMICAL_TYPES.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}
            </select>
            <span class="help">防除記録・一覧の絞り込みに使います。</span>
          </label>
          <label class="field"><span>法規区分</span>
            <select name="hazard_type">
              <option value="未分類" selected>未分類</option>
              ${HAZARD_TYPES.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}
            </select>
            <span class="help">普通物／危険物／劇物／毒物。未設定なら「未分類」。</span>
          </label>
          <label class="field"><span>保管場所</span>
            <select name="storage_location">
              ${STORAGE_LOCATIONS.map((loc) => `<option value="${esc(loc)}">${esc(loc)}</option>`).join('')}
            </select>
            <span class="help">神山／木沢のいずれか。</span>
          </label>
          <label class="field"><span>保管容器</span>
            <input name="container_type" maxlength="80" placeholder="例：1L ポリ容器">
          </label>
          <label class="field"><span>入荷年月日<span class="req">必須</span></span>
            <input type="date" name="arrival_date" required value="${todayISO()}">
            <span class="help">この日付を基準に枝番が 001 から採番されます。</span>
          </label>
          <label class="field"><span>有効期限<span class="req">必須</span></span>
            <input type="date" name="expiry_date" required>
            <span class="help">入荷年月日以降の日付を指定してください。</span>
          </label>
          <label class="field"><span>入荷重量<span class="req">必須</span></span>
            <input type="number" name="initial_weight" required min="0.001" step="0.001" placeholder="例：1.000">
            <span class="help">${WEIGHT_UNIT}。この値が現在在庫量の初期値になります。</span>
          </label>
          <label class="field"><span>枝番</span>
            <input name="arrival_seq" readonly value="自動採番">
            <span class="help">保存時に確定します（同一入荷日の連番）。</span>
          </label>
        </div>

        <div class="form-actions">
          <button class="btn btn-primary" type="submit">登録する</button>
          <a class="btn btn-ghost" href="#/inventory">一覧を見る</a>
        </div>
      </form>
    </div>
  `;

  try {
    const dilutions = await db.fetchDilutions();
    $('#productList', root).innerHTML = dilutions.map((d) => `<option value="${esc(d.product_name)}">`).join('');
  } catch (_) { /* datalist は補助なので失敗しても無視 */ }

  $('#registerForm', root).addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const errEl = $('#regError');
    const okEl = $('#regResult');
    errEl.hidden = true;
    okEl.hidden = true;

    const payload = {
      product_name: form.product_name.value.trim(),
      ingredient: form.ingredient.value.trim(),
      chemical_type: form.chemical_type.value,
      hazard_type: form.hazard_type.value || '未分類',
      storage_location: form.storage_location.value.trim(),
      container_type: form.container_type.value.trim(),
      arrival_date: form.arrival_date.value,
      expiry_date: form.expiry_date.value,
      initial_weight: Number(form.initial_weight.value),
      current_weight: Number(form.initial_weight.value),
    };

    if (!payload.product_name) { errEl.textContent = '品名を入力してください。'; errEl.hidden = false; return; }
    if (!payload.chemical_type) { errEl.textContent = '薬剤種類を選択してください。'; errEl.hidden = false; return; }
    payload.chemical_type = normalizeChemicalType(payload.chemical_type);
    if (!payload.arrival_date || !payload.expiry_date) { errEl.textContent = '入荷年月日と有効期限を入力してください。'; errEl.hidden = false; return; }
    if (payload.expiry_date < payload.arrival_date) { errEl.textContent = '有効期限は入荷年月日以降にしてください。'; errEl.hidden = false; return; }
    if (!(payload.initial_weight > 0)) { errEl.textContent = '入荷重量は0より大きい値を入力してください。'; errEl.hidden = false; return; }

    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const lot = await db.createPesticide(payload);
      autoBackup('register');
      okEl.innerHTML = `ロットID「<strong>${esc(lot.lot_id)}</strong>」で登録しました（現在重量 ${num(lot.current_weight)}）。<a href="#/inventory">一覧で確認する</a>`;
      okEl.hidden = false;
      toast(`ロットID ${lot.lot_id} で登録しました。`);
      form.reset();
      form.arrival_date.value = todayISO();
      form.arrival_seq.value = '自動採番';
      form.chemical_type.value = '';
      form.product_name.focus();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      button.disabled = false;
    }
  });
}

/* ---------------------------------------------------------------- 防除記録一覧 */
/* ---------------------------------------------------------------- 防除記録の状態 */
function sprayStatusChip(status) {
  const s = status || '下書き';
  return `<span class="status-chip" data-status="${esc(s)}">${esc(s)}</span>`;
}

/** 現在の状態から進められる状態だけを選択肢にする */
function sprayStatusOptions(current, { all = false } = {}) {
  const cur = current || '下書き';
  const list = all ? SPRAY_STATUSES : [cur, ...(SPRAY_STATUS_FLOW[cur] || [])];
  return Array.from(new Set(list))
    .map((s) => `<option value="${esc(s)}" ${s === cur ? 'selected' : ''}>${esc(s)}</option>`).join('');
}


/* ---------------------------------------------------------------- 削除ダイアログ（v1.8.0） */
/**
 * 管理者パスワードを要求してから削除する。
 * 削除後は「削除件数 / 復元在庫量 / 再集計件数」と監査ログIDを表示する。
 */
function openDeleteDialog({ kind, id, label }) {
  const isSpray = kind === 'spray';
  const overlay = document.createElement('div');
  overlay.className = 'sheet-preview del-overlay';
  overlay.innerHTML = `
    <div class="del-dialog" role="dialog" aria-modal="true" aria-labelledby="delTitle">
      <div class="del-head">
        <h3 id="delTitle">${isSpray ? '防除記録の削除' : '使用履歴の削除'}</h3>
        <button class="btn btn-sm btn-ghost" type="button" data-del-close>閉じる</button>
      </div>
      <div class="del-body">
        <p class="del-target"><span>削除対象</span><b>${esc(label || '')}</b></p>
        <ul class="del-list">
          ${isSpray
            ? '<li>防除記録（spray_record）</li><li>明細（spray_record_details）</li><li>使用履歴（pesticide_usage）</li>'
            : '<li>使用履歴（pesticide_usage）</li>'}
          <li>削除した使用量を在庫（current_weight）へ戻します</li>
        </ul>
        <form id="delForm" autocomplete="off">
          <label class="field"><span>管理者パスワード</span>
            <input type="password" name="password" required autocomplete="current-password" placeholder="管理者パスワード">
          </label>
          <label class="del-confirm"><input type="checkbox" name="agree" required> 削除すると元に戻せません。実行します。</label>
          <p class="form-error" id="delError" hidden></p>
          <div class="del-actions">
            <button class="btn btn-danger" type="submit">削除する</button>
            <button class="btn btn-ghost" type="button" data-del-close>キャンセル</button>
          </div>
        </form>
        <div id="delResult" hidden></div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  document.body.classList.add('is-locked');

  const close = () => {
    overlay.remove();
    document.body.classList.remove('is-locked');
  };
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay || event.target.closest('[data-del-close]')) close();
  });

  const form = overlay.querySelector('#delForm');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errEl = overlay.querySelector('#delError');
    const out = overlay.querySelector('#delResult');
    errEl.hidden = true;
    const pw = form.password.value;
    if (!pw) { errEl.textContent = '管理者パスワードを入力してください。'; errEl.hidden = false; return; }

    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = '削除しています…';
    try {
      const res = isSpray
        ? await db.deleteSprayRecordAdmin(id, pw)
        : await db.deleteUsageAdmin(id, pw);
      const restored = Array.isArray(res.restored) ? res.restored : [];
      const rowsHtml = restored.map((r) => `
        <tr>
          <td>${esc(r.product_name || '')}</td>
          <td class="mono">${esc(r.lot_id || '')}</td>
          <td class="num">${num(r.before, 3)}${esc(r.unit || '')}</td>
          <td class="num">→</td>
          <td class="num"><b>${num(r.after, 3)}${esc(r.unit || '')}</b></td>
          <td class="num">+${num(r.restored, 3)}${esc(r.unit || '')}</td>
        </tr>`).join('');
      out.hidden = false;
      out.innerHTML = `
        <div class="del-done">
          <strong>削除しました。</strong>
          ${res.record_no ? `<span class="mono">${esc(res.record_no)}</span>` : ''}
        </div>
        <ul class="save-check">
          <li><b class="ok">✓</b><span>削除件数</span><em>${Number(res.deleted_records || 0)}件（使用履歴 ${Number(res.deleted_usage || 0)}件・明細 ${Number(res.deleted_details || 0)}件）</em></li>
          <li><b class="ok">✓</b><span>復元在庫量</span><em>${restored.length}件</em></li>
          <li><b class="ok">✓</b><span>再集計件数</span><em>${Number(res.recalc_rows || 0)}件</em></li>
        </ul>
        ${rowsHtml ? `
          <div class="save-scroll">
            <table class="mini-table">
              <thead><tr><th>農薬名</th><th>ロット</th><th class="ta-r">削除前</th><th></th><th class="ta-r">復元後</th><th class="ta-r">復元量</th></tr></thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>` : ''}
        <details class="save-debug">
          <summary>デバッグ情報</summary>
          <dl>
            <dt>削除件数</dt><dd>${Number(res.deleted_records || 0) + Number(res.deleted_usage || 0)}</dd>
            <dt>復元在庫量</dt><dd>${restored.length}</dd>
            <dt>再集計件数</dt><dd>${Number(res.recalc_rows || 0)}</dd>
            <dt>監査ログID</dt><dd class="mono">${esc(String(res.audit_log_id ?? '—'))}</dd>
            <dt>IP</dt><dd class="mono">${esc(res.ip || '—')}</dd>
          </dl>
        </details>
        <div class="del-actions">
          <button class="btn btn-primary" type="button" data-del-close>閉じる</button>
        </div>`;
      form.hidden = true;
      toast(isSpray ? '防除記録を削除し、在庫を復元しました。' : '使用履歴を削除し、在庫を復元しました。');
      // 台帳・一覧を再取得（再集計）
      setTimeout(() => { if (state.session) route(); }, 900);
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      errEl.textContent = /管理者パスワード|password/i.test(msg)
        ? '管理者パスワードが正しくありません'
        : msg;
      errEl.hidden = false;
      btn.disabled = false;
      btn.textContent = '削除する';
    }
  });
}

/** 画面全体のクリック（削除ボタン・管理者パスワード保存） */
document.addEventListener('click', async (event) => {
  const delSpray = event.target.closest('[data-del-spray]');
  const delUsage = event.target.closest('[data-del-usage]');
  if (delSpray) {
    event.preventDefault();
    openDeleteDialog({ kind: 'spray', id: delSpray.dataset.delSpray, label: delSpray.dataset.delLabel });
    return;
  }
  if (delUsage) {
    event.preventDefault();
    openDeleteDialog({ kind: 'usage', id: delUsage.dataset.delUsage, label: delUsage.dataset.delLabel });
    return;
  }

  const saveBtn = event.target.closest('[data-admin-pw-save]');
  if (!saveBtn) return;

  const cur = $('#adminPwCurrent');
  const next = $('#adminPwNext');
  const conf = $('#adminPwConfirm');
  const errEl = $('#adminPwError');
  const okEl = $('#adminPwOk');
  errEl.hidden = true;
  okEl.hidden = true;
  const value = next.value;
  if (value.length < 8) { errEl.textContent = 'パスワードは8文字以上にしてください。'; errEl.hidden = false; return; }
  if (value !== conf.value) { errEl.textContent = '確認用のパスワードが一致しません。'; errEl.hidden = false; return; }
  saveBtn.disabled = true;
  try {
    await db.setAdminPassword(cur.value, value);
    okEl.textContent = '管理者パスワードを更新しました';
    okEl.hidden = false;
    cur.value = ''; next.value = ''; conf.value = '';
    const st = await db.adminPasswordStatus().catch(() => null);
    const el = $('#adminPwStatus');
    if (el && st) el.textContent = `設定済み${st.updated_at ? `（更新 ${fmtDateTime(st.updated_at)}）` : ''}`;
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    saveBtn.disabled = false;
  }
});

/* ---------------------------------------------------------------- 保存結果（v1.7.7） */
/**
 * 保存処理の実行ログ・生成件数・在庫の前後・デバッグ情報を表示する。
 * 状態が undefined のまま表示される不具合の再発防止として、値は必ず文字列化して出す。
 */
function renderSpraySaveResult(el, result, header, extra) {
  const r = result || {};
  const v = extra || {};
  const status = r.status || header.status || '作業完了';
  const applied = status === '作業完了';
  const detailN = Number((v.record && v.record.detail_count) || r.detail_count || 0);
  const usageN = v.usageRows !== null && v.usageRows !== undefined
    ? Number(v.usageRows)
    : Number(r.usage_rows || 0);
  const changes = Array.isArray(v.stockChanges) && v.stockChanges.length
    ? v.stockChanges
    : (Array.isArray(r.stock_changes) ? r.stock_changes : []);
  const counts = v.counts || null;

  const tick = (ok) => (ok ? '<b class="ok">✓</b>' : '<b class="na">—</b>');
  const rowsHtml = changes.map((c) => `
    <tr>
      <td>${esc(c.product_name || '')}</td>
      <td class="mono">${esc(c.lot_id || '')}</td>
      <td class="ta-r">${c.before === null || c.before === undefined ? '—' : num(c.before, 3) + esc(c.unit || '')}</td>
      <td class="ta-r">→</td>
      <td class="ta-r"><b>${num(c.after, 3)}${esc(c.unit || '')}</b></td>
      <td class="ta-r">${c.used === null || c.used === undefined ? '—' : num(c.used, 3) + esc(c.unit || '')}</td>
    </tr>`).join('');

  el.innerHTML = `
    <div class="save-head">
      記録番号「<strong class="mono">${esc(r.record_no || '—')}</strong>」を
      「<strong>${esc(status)}</strong>」で保存しました。
    </div>
    <ul class="save-check">
      <li>${tick(!!r.record_no)}<span>防除記録の保存</span><em class="mono">${esc(r.record_no || '—')}</em></li>
      <li>${tick(detailN > 0)}<span>明細の保存</span><em>${detailN}件</em></li>
      <li>${tick(usageN > 0)}<span>使用履歴の作成</span><em>${usageN}件</em></li>
      <li>${tick(changes.length > 0)}<span>在庫の更新</span><em>${changes.length}件${changes.length === 0 && !applied ? '（状態が作業完了ではないため据え置き）' : ''}</em></li>
      <li>${tick(usageN > 0)}<span>使用台帳への反映</span><em>${usageN}件（pesticide_usage から集計）</em></li>
    </ul>
    ${rowsHtml ? `
      <div class="save-stock">
        <div class="save-sub">在庫の更新（保存前 → 保存後）</div>
        <div class="save-scroll">
          <table class="mini-table">
            <thead><tr><th>農薬名</th><th>ロット</th><th class="ta-r">更新前</th><th></th><th class="ta-r">更新後</th><th class="ta-r">減算量</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>` : ''}
    ${counts ? `
      <div class="save-stock">
        <div class="save-sub">確認SQL（DBの現在件数）</div>
        <div class="save-scroll">
          <table class="mini-table">
            <thead><tr><th>テーブル</th><th class="ta-r">件数</th></tr></thead>
            <tbody>
              <tr><td>spray_record</td><td class="ta-r mono">${counts.spray_record ?? '—'}</td></tr>
              <tr><td>spray_record_details</td><td class="ta-r mono">${counts.spray_record_details ?? '—'}</td></tr>
              <tr><td>pesticide_usage</td><td class="ta-r mono">${counts.pesticide_usage ?? '—'}</td></tr>
            </tbody>
          </table>
        </div>
      </div>` : ''}
    <details class="save-debug">
      <summary>デバッグ情報</summary>
      <dl>
        <dt>記録番号</dt><dd class="mono">${esc(r.record_no || '—')}</dd>
        <dt>status</dt><dd>${esc(status)}</dd>
        <dt>spray_record_id</dt><dd class="mono">${esc(r.spray_record_id || r.id || '—')}</dd>
        <dt>detail件数</dt><dd>${detailN}</dd>
        <dt>生成履歴件数</dt><dd>${usageN}</dd>
        <dt>在庫更新件数</dt><dd>${changes.length}</dd>
        <dt>履歴の生成経路</dt><dd>${esc(r.via || '—')}${r.created ? `（新規 ${Number(r.created)}件）` : ''}</dd>
        ${r.error ? `<dt>補正エラー</dt><dd>${esc(r.error)}</dd>` : ''}
      </dl>
    </details>
    <div class="save-actions">
      <a class="btn btn-sm" href="#/usage">使用履歴一覧を見る</a>
      <a class="btn btn-sm btn-ghost" href="#/ledger">農薬使用台帳を見る</a>
      <a class="btn btn-sm btn-ghost" href="#/inventory">農薬一覧（在庫）</a>
    </div>`;
  el.hidden = false;
}

/* ---------------------------------------------------------------- 帳票（防除用薬剤希釈倍率計算記録書） */
/**
 * 帳票HTML（防除用薬剤希釈倍率計算記録書）。
 * 画面の帳票プレビュー・詳細画面・使用履歴・台帳の PDF は、すべてこの1つの関数を使う。
 * 投入薬量は保存値をそのまま表示し、再計算しない。単位は農薬マスターの unit（g / mL）。
 */
function buildSheetDoc(record, details) {
  const rec = record || {};
  const list = toDetailRows(details).slice(0, MAX_SPRAY_ITEMS);
  const total = Number(rec.total_spray_volume_l) || 0;

  const rows = list.map((d, i) => {
    const used = d.base_used ?? d.used_weight ?? d.dose_ml ?? null;
    const unit = unitOfMaster(d);
    const stock = d.current_weight ?? d.stock_now ?? d.stock_kg ?? null;
    return `
      <tr>
        <td class="ta-c">${i + 1}</td>
        <td class="c-name">${esc(d.product_name || '')}</td>
        <td class="mono ta-c">${esc(d.lot_id || '')}</td>
        <td class="ta-c">${esc(d.chemical_type || '—')}</td>
        <td class="ta-c">${esc(d.hazard_type || '—')}</td>
        <td class="ta-r">${stock === null || stock === undefined ? '—' : `${fmtWeight(stock)} ${unit}`}</td>
        <td class="ta-r">${d.standard_dilution ? num(d.standard_dilution, 0) : '—'}</td>
        <td class="ta-r"><b>${d.actual_dilution ? num(d.actual_dilution, 0) : '—'}</b></td>
        <td class="ta-c">${esc(String(d.usage_count || 1))}</td>
        <td class="ta-r"><b>${used === null || used === undefined ? '—' : fmtWeight(used)}</b> <span class="ta-unit">${unit}</span></td>
      </tr>`;
  }).join('');

  const blanks = Array.from({ length: Math.max(MAX_SPRAY_ITEMS - list.length, 0) }, (_, i) => `
      <tr class="is-blank">
        <td class="ta-c">${list.length + i + 1}</td>
        <td class="c-name"></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td>
      </tr>`).join('');

  // v1.8.8 単位の確認ログ（品名 / 保存単位 / 表示単位 / 投入量）
  console.table(list.map((d) => ({
    品名: d.product_name,
    保存単位: d.unit ?? d.unit_raw ?? '—',
    表示単位: unitOfMaster(d),
    投入量: d.base_used ?? d.used_weight ?? d.dose_ml,
  })));

  const sums = new Map();
  for (const d of list) {
    const v = d.base_used ?? d.used_weight ?? d.dose_ml;
    if (v === null || v === undefined) continue;
    const u = unitOfMaster(d);
    sums.set(u, (sums.get(u) || 0) + Number(v));
  }
  const sumText = sums.size
    ? [...sums.entries()].map(([u, v]) => `${fmtWeight(v)} ${u}`).join(' ／ ')
    : '—';

  return `
    <div class="sheet-doc" id="sheetDoc">
      <div class="sheet-top">
        <div class="sheet-org">農薬在庫管理システム</div>
        <div class="sheet-no">No. <span class="mono">${esc(rec.record_no || '（未採番）')}</span></div>
      </div>
      <h1 class="sheet-title">防除用薬剤希釈倍率計算記録書</h1>
      <div class="sheet-sub">
        <span>状態：<b>${esc(rec.status || '下書き')}</b></span>
        <span>散布日：<b>${dateJP(rec.spray_date)}</b></span>
      </div>

      <table class="sheet-kv">
        <tbody>
          <tr><th>散布場所</th><td colspan="3">${esc(rec.field_name || '—')}</td></tr>
          <tr>
            <th>対象作物</th><td>${esc(cropOf(rec)) || '—'}</td>
            <th>散布液量</th><td class="ta-r"><b>${total ? num(total, 1) : '—'} L</b></td>
          </tr>
          <tr>
            <th>作業者</th><td>${esc(rec.worker || '—')}</td>
            <th>確認者</th><td>${esc(rec.checker || '—')}</td>
          </tr>
        </tbody>
      </table>

      <table class="sheet-table">
        <thead>
          <tr>
            <th class="w-no">No.</th>
            <th>薬剤名</th>
            <th class="w-lot">ロットID</th>
            <th class="w-type">薬剤種類</th>
            <th class="w-type">法規区分</th>
            <th class="w-stock">現在在庫</th>
            <th class="w-dil">指定倍率</th>
            <th class="w-dil">希釈倍率<br><span class="th-sub">（実使用）</span></th>
            <th class="w-cnt">使用<br>回数</th>
            <th class="w-dose">投入薬量<br><span class="th-sub">（mL / g）</span></th>
          </tr>
        </thead>
        <tbody>
          ${rows}${blanks}
        </tbody>
        <tfoot>
          <tr>
            <td colspan="9" class="ta-r">投入薬量 合計</td>
            <td class="ta-r"><b>${sumText}</b></td>
          </tr>
        </tfoot>
      </table>

      <p class="sheet-note">投入薬量は保存値をそのまま表示しています（散布液量 ÷ 希釈倍率 × 1000、単位は農薬マスターの g / mL）。</p>

      <table class="sheet-kv">
        <tbody>
          <tr><th>備考</th><td>${esc(rec.remarks || '—')}</td></tr>
        </tbody>
      </table>

      <div class="sheet-sign">
        <div><span>作業者 署名</span><i></i></div>
        <div><span>確認者 署名</span><i></i></div>
      </div>

      <div class="sheet-foot">
        <span>出力日時：${new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</span>
        <span>この帳票は農薬在庫管理システム v${esc(APP_VERSION)} が出力しました。</span>
      </div>
    </div>`;
}

/* ---------------------------------------------------------------- 帳票PDF（v1.8.6） */
/** 記録IDから帳票を印刷。データが無ければ「帳票データがありません」を印刷する */
async function printSpraySheetById(id) {
  try {
    const { record, details } = await db.fetchSprayRecord(id);
    const list = toDetailRows(details);
    const doc = record ? buildSheetDoc(record, list) : '';
    const dateKey = String(record?.spray_date || todayISO()).replace(/-/g, '');
    const fileName = record ? `防除記録_${dateKey}_${record.record_no || '未採番'}` : '防除記録';

    // 印刷直後の確認ログ（記録番号／#printArea の有無／HTML長／明細件数）
    const info = printHtml(doc, { fileName, label: '防除記録' });
    console.log('[print] 押下時', {
      record_no: record?.record_no ?? null,
      printArea: !!document.getElementById('printArea'),
      'innerHTML.length': document.getElementById('printArea')?.innerHTML.length ?? 0,
      'detailRows.length': list.length,
      結果: info,
    });
    if (!doc) toast('帳票データが取得できません（記録または明細が空です）', 'err');
  } catch (err) {
    console.error('[print] 帳票の取得に失敗', err);
    printHtml('<p class="print-empty">帳票データが取得できません</p>', { label: '防除記録' });
    toast(`帳票を取得できませんでした：${err.message}`, 'err');
  }
}

/** 記録番号から帳票を印刷（使用履歴・台帳の記録番号クリック用） */
async function printSpraySheetByRecordNo(recordNo) {
  if (!recordNo) { toast('記録番号がありません。', 'err'); return; }
  try {
    const list = await db.fetchSprayList({});
    const rowsList = Array.isArray(list) ? list : (list.rows || []);
    const hit = rowsList.find((r) => r.record_no === recordNo);
    if (!hit) { toast(`${recordNo} が見つかりません。`, 'err'); return; }
    await printSpraySheetById(hit.id);
  } catch (err) {
    toast(`帳票を取得できませんでした：${err.message}`, 'err');
  }
}

let _sheetPrevTitle = null;

function restoreSheetTitle() {
  if (_sheetPrevTitle) {
    document.title = _sheetPrevTitle;
    _sheetPrevTitle = null;
  }
}

/** 印刷／PDF保存。ファイル名は document.title から「防除記録_YYYYMMDD_記録番号」になる */
function printSheet(fileName, asPdf) {
  const base = String(fileName || '防除記録').replace(/\.pdf$/i, '');
  _sheetPrevTitle = document.title;
  document.title = base;
  if (asPdf) {
    toast('印刷画面で「送信先：PDFに保存」を選んでください。ファイル名は自動で入ります。');
  }
  setTimeout(() => window.print(), 80);
}

window.addEventListener('afterprint', restoreSheetTitle);

function openSheetPreview(record, details) {
  const recordNo = record.record_no || '未採番';
  const dateKey = String(record.spray_date || todayISO()).replace(/-/g, '');
  const fileName = `防除記録_${dateKey}_${recordNo}.pdf`;

  // 帳票HTMLはここで1回だけ生成。プレビューとPDFはこの同じ描画結果を使う
  const sheetDocHtml = buildSheetDoc(record, details);

  const overlay = document.createElement('div');
  overlay.className = 'sheet-preview';
  overlay.id = 'sheetPreview';
  overlay.innerHTML = `
    <div class="sheet-toolbar">
      <strong>帳票プレビュー</strong>
      <span class="muted">A4 縦 ／ ${esc(recordNo)} ／ ${esc(record.status || '下書き')}</span>
      <span class="spacer"></span>
      <span class="sheet-filename">PDF: ${esc(fileName)}</span>
      <button class="btn btn-sm btn-primary" type="button" data-sheet="pdf">PDF保存</button>
      <button class="btn btn-sm" type="button" data-sheet="print">印刷</button>
      <button class="btn btn-sm btn-ghost" type="button" data-sheet="close">閉じる</button>
    </div>
    <div class="sheet-scroll">
      <div id="printArea">${sheetDocHtml}</div>
    </div>
  `;
  document.body.appendChild(overlay);
  document.body.classList.add('is-locked');

  const close = () => {
    overlay.remove();
    document.body.classList.remove('is-locked');
    document.removeEventListener('keydown', onKey);
    restoreSheetTitle();
  };
  const onKey = (event) => { if (event.key === 'Escape') close(); };

  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) { close(); return; }
    const btn = event.target.closest('[data-sheet]');
    if (!btn) return;
    const kind = btn.dataset.sheet;
    if (kind === 'close') close();
    else {
      // 帳票プレビューも印刷専用テンプレート（#printRoot / #printArea）で出力する
      // 画面に出ているプレビューの #printArea をそのまま印刷対象にする（再描画しない）
      const area = overlay.querySelector('#printArea');
      const html = area ? area.innerHTML : sheetDocHtml;
      console.log('[print] プレビューから印刷', {
        record_no: record?.record_no ?? null,
        プレビューprintArea: !!area,
        'innerHTML.length': html.length,
        'detailRows.length': toDetailRows(details).length,
      });
      if (kind === 'pdf') toast('印刷画面で「送信先：PDFに保存」を選んでください。ファイル名は自動で入ります。');
      printHtml(html, { fileName, label: '帳票プレビュー' });
    }
  });
  document.addEventListener('keydown', onKey);
}

/* ---------------------------------------------------------------- 防除記録一覧 */
async function viewSpray(root, params, id) {
  const filters = {
    from: params.from || '', to: params.to || '', worker: params.worker || '',
    field: params.field || '', status: params.status || '', location: params.location || '',
  };
  // v1.7.9: 一覧はビュー優先。ビューが空／不可なら spray_record から取得して補完する
  // 散布場所は表記ゆれを吸収してから絞り込む（サーバー側の ILIKE では「神 山」を拾えない）
  const list = await db.fetchSprayList({ ...filters, field: '' });
  registerFields(list.rows.map((r) => r.field_name));
  if (filters.field) list.rows = list.rows.filter((r) => canonField(r.field_name) === filters.field);
  if (id !== state.renderId) return;

  const records = list.rows;
  const counts = list.counts.byStatus;

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>防除記録</h2>
        <p>表示 ${list.fetched.matched} 件 ／ 取得 ${list.fetched.total} 件 ／ DB ${list.counts.total} 件 ／ 在庫の減算・使用履歴の生成は「作業完了」にした時だけ実行されます。</p>
      </div>
      <div class="spacer"></div>
      <a class="btn" href="#/ledger">使用台帳</a>
      <a class="btn btn-primary" href="#/spray/new">防除記録を作成</a>
    </div>

    <div class="status-summary">
      ${SPRAY_STATUSES.map((s) => `
        <a class="status-card ${filters.status === s ? 'is-active' : ''}" href="#/spray?status=${encodeURIComponent(s)}">
          <span>${esc(s)}</span><b>${counts[s] || 0}</b>
        </a>`).join('')}
    </div>

    <form class="card filter-bar" id="sprayFilter" autocomplete="off">
      <label class="field"><span>期間（開始）</span><input type="date" name="from" value="${esc(filters.from)}" autocomplete="off"></label>
      <label class="field"><span>期間（終了）</span><input type="date" name="to" value="${esc(filters.to)}" autocomplete="off"></label>
      <label class="field"><span>作業者</span><input name="worker" value="${esc(filters.worker)}" placeholder="例：佐藤" autocomplete="off"></label>
      <label class="field"><span>保管場所</span>
        <select name="location">
          <option value="">すべて</option>
          ${STORAGE_LOCATIONS.map((loc) => `<option value="${esc(loc)}" ${filters.location === loc ? 'selected' : ''}>${esc(loc)}</option>`).join('')}
        </select>
      </label>
      <label class="field"><span>散布場所</span><select name="field">${fieldOptionsHtml(filters.field, { allLabel: 'すべて' })}</select></label>
      <label class="field"><span>状態</span>
        <select name="status">
          <option value="">すべて</option>
          ${SPRAY_STATUSES.map((s) => `<option value="${s}" ${filters.status === s ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
      </label>
      <div class="filter-actions">
        <button class="btn btn-sm btn-primary" type="submit">絞り込む</button>
        <a class="btn btn-sm btn-ghost" href="#/spray">解除</a>
      </div>
    </form>

    <div class="card table-card">
      ${records.length ? `
        <table class="data">
          <thead><tr><th>記録番号</th><th>散布日</th><th>状態</th><th>散布場所</th><th>作業者 / 確認者</th><th>使用薬剤</th><th class="ta-r">散布液量</th><th class="ta-r">帳票</th></tr></thead>
          <tbody>
            ${records.map((r) => `
              <tr class="is-click" data-open-spray="${esc(r.id)}">
                <td data-label="記録番号" class="mono"><span class="link-cell" data-spray-detail="${esc(r.id)}">${esc(r.record_no)}</span></td>
                <td data-label="散布日" class="mono">${dateJP(r.spray_date)}</td>
                <td data-label="状態">${sprayStatusChip(r.status)}</td>
                <td data-label="散布場所">${esc(r.field_name) || '—'}${cropOf(r) ? `<span class="sub-mono">${esc(cropOf(r))}</span>` : ''}</td>
                <td data-label="作業者/確認者">${esc(r.worker) || '—'}<span class="sub-mono">確認 ${esc(r.checker) || '—'}</span></td>
                <td data-label="使用薬剤">${esc(r.product_names || '—')}<span class="sub-mono">${r.detail_count} 薬剤</span></td>
                <td data-label="散布液量" class="num">${num(r.total_spray_volume_l, 1)} L</td>
                <td class="ta-r">
                  <button class="btn btn-sm btn-ghost" type="button" data-sheet-record="${esc(r.id)}">帳票</button>
                  <button class="btn btn-sm btn-ghost btn-del" type="button" data-del-spray="${esc(r.id)}"
                    data-del-label="${esc(`${r.record_no} ${dateJP(r.spray_date)} ${r.product_names || ''}`)}">削除</button>
                </td>
              </tr>`).join('')}
          </tbody>
        </table>` : '<div class="empty">防除記録がありません。<a href="#/spray/new">1件目を作成する</a></div>'}
    </div>

    <div class="card debug-panel" id="sprayDebug">
      <div class="debug-head">
        <strong>デバッグ情報</strong>
        <span class="muted">取得元：${esc(list.source)}</span>
      </div>
      <div class="debug-nums">
        <div><span>DB全件</span><b>${list.counts.total}</b><em>件</em></div>
        <div><span>取得</span><b>${list.fetched.total}</b><em>件</em></div>
        <div><span>表示</span><b>${list.fetched.matched}</b><em>件</em></div>
        <div><span>除外</span><b>${list.fetched.excluded}</b><em>件</em></div>
      </div>
      ${list.countError ? `<p class="debug-note">件数の取得でエラー：${esc(list.countError)}</p>` : ''}
      <details>
        <summary>取得SQLを表示</summary>
        <pre class="debug-sql">${esc(list.sql)}</pre>
      </details>
    </div>
  `;

  // v1.7.9: ブラウザの自動入力で「作業者・散布場所」が勝手に入り、全件除外されるのを防ぐ
  const filterForm = $('#sprayFilter', root);
  const applyFilterValues = () => {
    ['from', 'to', 'worker', 'field', 'status'].forEach((key) => {
      if (filterForm[key]) filterForm[key].value = filters[key] || '';
    });
    if (filterForm.location) filterForm.location.value = filters.location || '';
  };
  applyFilterValues();
  setTimeout(applyFilterValues, 60);
  setTimeout(applyFilterValues, 300);

  filterForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const qs = new URLSearchParams();
    ['from', 'to', 'worker', 'field', 'status'].forEach((key) => {
      const value = String(form[key] ? form[key].value : '').trim();
      if (value) qs.set(key, value);
    });
    location.hash = `#/spray${qs.toString() ? `?${qs}` : ''}`;
  });

  $$('[data-sheet-record]', root).forEach((btn) => {
    btn.addEventListener('click', async (event) => {
      event.stopPropagation();
      const recId = btn.dataset.sheetRecord;
      try {
        const { record, details } = await db.fetchSprayRecord(recId);
        openSheetPreview(record, details);
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });
}

/* ---------------------------------------------------------------- 防除記録の作成・編集 */
async function viewSprayForm(root, params, id) {
  const [cand, dilutions] = await Promise.all([
    db.fetchSprayCandidates(params.lot || ''),
    db.fetchDilutions(),
  ]);
  let editing = null;
  if (params.id) editing = await db.fetchSprayRecord(params.id);
  if (id !== state.renderId) return;

  console.log('[spray] 取得件数:', cand.raw, '/ フィルタ前件数:', cand.beforeFilter,
    '/ フィルタ後件数:', cand.afterFilter, '/ lot:', cand.lotParam || '(なし)');
  if (cand.error) console.error('[spray] 候補の取得エラー:', cand.errorRaw || cand.error);

  // 農薬名の昇順（同じ名前はロット番号順）
  const lots = cand.rows.slice().sort((a, b) => compareProductName(a.product_name, b.product_name)
    || String(a.lot_id || '').localeCompare(String(b.lot_id || ''), 'ja'));
  const today = db.todayJst();
  const autoLot = cand.lotFromUrl ? cand.lotFromUrl.id : '';
  const dilutionOf = (name) => dilutions.find((d) => d.product_name === name) || null;
  // 薬剤種類は pesticide_master.chemical_type（v1.5.0）を優先。旧データは希釈表で補完
  const typeOfLot = (lot) => lot.chemical_type
    || dilutionOf(lot.product_name)?.chemical_type
    || UNCLASSIFIED;
  // v1.7.6: 在庫に存在する種類だけに絞らず、正式分類すべてを選べるようにする
  const typeOptions = Array.from(new Set(lots.map(typeOfLot).filter(Boolean))).sort();
  const typeCount = (t) => lots.filter((l) => typeOfLot(l) === t).length;
  const typeList = [
    ...CHEMICAL_TYPES,
    ...CHEMICAL_TYPE_LEGACY.filter((t) => typeOptions.includes(t)),
    ...(typeOptions.includes(UNCLASSIFIED) ? [UNCLASSIFIED] : []),
  ].filter((t, i, a) => a.indexOf(t) === i);
  const stdOfLot = (lot) => dilutionOf(lot.product_name)?.standard_dilution_min || '';
  // 薬剤ごとの表示単位（g / mL）
  const unitOfLot = (lot) => unitOfMaster(lot);
  // v1.7.7 投入薬量の換算係数（保存単位が g/mL なら ×1000）
  const doseFactorOf = (lot) => {
    const u = unitOfLot(lot);
    return (u === 'g' || u === 'mL') ? 1000 : 1;
  };
  const curStatus = editing?.record.status || '作業完了';   // v1.7.7 未選択時は作業完了
  const isDone = curStatus === '作業完了';

  // 修正時は「すでに減算済みの分」を在庫に戻して判定する
  const alreadyUsed = (pesticideId) => editing
    ? Number((editing.details.find((x) => x.pesticide_id === pesticideId) || {}).used_weight || 0)
    : 0;
  const stockKgOf = (lot) => Number(lot?.current_weight || 0) + alreadyUsed(lot?.id);

  const detailRows = editing ? editing.details.map((d) => ({
    pesticide_id: d.pesticide_id,
    standard_dilution: d.standard_dilution,
    actual_dilution: d.actual_dilution,
    usage_count: d.usage_count,
    chemical_type: d.chemical_type,
  })) : [];
  while (detailRows.length < MAX_SPRAY_ITEMS) {
    detailRows.push({
      pesticide_id: (autoLot || params.lot) && detailRows.length === 0 ? (autoLot || params.lot) : '',
      standard_dilution: '', actual_dilution: '', usage_count: 1, chemical_type: '',
    });
  }

  const usedTypes = Array.from(new Set(lots.map((l) => typeOfLot(l)).filter(Boolean)));

  // 散布場所・対象作物の選択肢（既存値が候補外ならその値も残す）
  const curField = canonField(editing?.record.field_name || '');
  registerFields([editing?.record.field_name]);
  const fieldOptions = fieldList();
  const curCrop = cropOf(editing?.record);
  const cropOptions = curCrop && !TARGET_CROPS.includes(curCrop) ? [curCrop, ...TARGET_CROPS] : [...TARGET_CROPS];

  const rowHtml = (row, index) => {
    const lot = lots.find((l) => l.id === row.pesticide_id) || null;
    const type = row.chemical_type || (lot ? typeOfLot(lot) : '');
    return `
    <tr class="drug-row" data-index="${index + 1}">
      <td class="drug-no">${index + 1}</td>
      <td>
        <select class="drug-type" name="type_${index + 1}">
          <option value="">すべて</option>
          ${typeList.map((t) => `<option value="${esc(t)}" ${type === t ? 'selected' : ''}>${esc(t)}（${typeCount(t)}件）</option>`).join('')}
        </select>
      </td>
      <td>
        <select class="drug-select" name="pesticide_${index + 1}">
          <option value="">— 選択 —</option>
          ${lots.filter((l) => !type || typeOfLot(l) === type).map((l) => {
            const stockMl = stockKgOf(l);
            return `<option value="${esc(l.id)}" ${row.pesticide_id === l.id ? 'selected' : ''}
              data-product="${esc(l.product_name)}" data-lot="${esc(l.lot_id)}"
              data-stock="${stockKgOf(l)}" data-type="${esc(typeOfLot(l))}"
              data-hazard="${esc(l.hazard_type || '未分類')}" data-std="${stdOfLot(l)}"
            >${esc(l.product_name)}（${esc(l.lot_id)}）</option>`;
          }).join('')}
        </select>
        <span class="cand-note" data-cand></span>
      </td>
      <td class="mono readonly-cell" data-lot-no>${esc(lot ? lot.lot_id : '—')}</td>
      <td class="readonly-cell" data-hazard>${lot ? esc(lot.hazard_type || '未分類') : '—'}</td>
      <td class="num readonly-cell" data-stock>
        ${lot ? `${fmtWeight(stockValue(stockKgOf(lot), unitOfLot(lot)))} <span class="muted">${unitOfLot(lot)}</span><span class="sub-mono">${num(stockKgOf(lot), 3)} kg換算</span>` : '—'}
      </td>
      <td><input type="number" class="drug-std" name="standard_${index + 1}" min="0" step="any" placeholder="600〜1000" value="${row.standard_dilution ?? ''}"></td>
      <td><input type="number" class="drug-act" name="actual_${index + 1}" min="1" step="any" placeholder="例：1000" value="${row.actual_dilution ?? ''}"></td>
      <td><input type="number" class="drug-count" name="count_${index + 1}" min="1" max="99" step="1" value="${row.usage_count || 1}"></td>
      <td class="num dose-cell" data-dose>—</td>
    </tr>`;
  };

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>${editing ? `防除記録の修正：${esc(editing.record.record_no)}` : '防除記録の作成'}</h2>
        <p>薬剤種類で絞り込むと使用薬剤が切り替わります。ロット番号・現在残量・指定倍率は自動入力です。</p>
      </div>
      <div class="spacer"></div>
      <a class="btn btn-ghost" href="#/spray">一覧に戻る</a>
    </div>

    <form class="card form-card" id="sprayForm" novalidate>
      <p class="form-error" id="sprayError" hidden></p>
      <div class="form-ok" id="sprayResult" hidden></div>

      <div class="form-grid">
        <label class="field"><span>散布日<span class="req">必須</span></span>
          <input type="date" name="spray_date" required value="${editing ? editing.record.spray_date : todayISO()}" max="${todayISO()}">
        </label>
        <label class="field"><span>状態</span>
          <select name="status" ${isDone ? 'disabled' : ''}>
            ${sprayStatusOptions(curStatus)}
          </select>
          <span class="help" id="statusNote">${esc(SPRAY_STATUS_NOTE[curStatus] || '')}</span>
        </label>
        <label class="field"><span>散布場所<span class="req">必須</span></span>
          <select name="field_name" required>
            <option value="">— 選択 —</option>
            ${fieldOptions.map((f) => `<option value="${esc(f)}" ${curField === f ? 'selected' : ''}>${esc(f)}</option>`).join('')}
          </select>
        </label>
        <label class="field"><span>対象作物</span>
          <select name="target_crop">
            <option value="">— 選択 —</option>
            ${cropOptions.map((c) => `<option value="${esc(c)}" ${curCrop === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
          </select>
        </label>
        <label class="field"><span>散布液総量（L）<span class="req">必須</span></span>
          <input type="number" name="total_spray_volume_l" required min="0.01" step="any" value="${editing ? editing.record.total_spray_volume_l : ''}" placeholder="例：300">
          <span class="help">投入薬量 = 散布液量 ÷ 実使用倍率 × 1000</span>
        </label>
        <label class="field"><span>作業者<span class="req">必須</span></span>
          <input name="worker" required maxlength="60" value="${esc(editing?.record.worker || '')}" placeholder="例：佐藤 健一">
        </label>
        <label class="field"><span>確認者</span>
          <input name="checker" maxlength="60" value="${esc(editing?.record.checker || '')}" placeholder="例：鈴木 美咲">
        </label>
      </div>

      <h3 class="form-section">使用薬剤（最大${MAX_SPRAY_ITEMS}種類）</h3>
      <div class="table-wrap">
        <table class="data spray-table">
          <thead>
            <tr>
              <th>#</th><th>薬剤種類</th><th>使用薬剤</th><th>ロット番号</th><th>法規区分</th>
              <th class="ta-r">現在残量</th><th>指定倍率</th><th>実使用倍率</th><th>使用回数</th>
              <th class="ta-r">投入薬量</th>
            </tr>
          </thead>
          <tbody id="drugBody">
            ${detailRows.map((row, index) => rowHtml(row, index)).join('')}
          </tbody>
        </table>
      </div>
      <p class="hint">2行目以降は任意です。空欄の行は登録されません。ロット番号・現在残量・指定倍率は使用薬剤から自動入力されます（変更できません）。</p>

      <div class="stock-warning" id="stockWarning" hidden></div>

      <label class="field" style="margin-top:14px"><span>備考</span>
        <input name="remarks" maxlength="200" value="${esc(editing?.record.remarks || '')}" placeholder="例：うどんこ病予防">
      </label>

      <div class="form-actions">
        <button class="btn btn-primary" type="submit">${editing ? '変更を保存する' : '防除記録を保存する'}</button>
        <button class="btn" type="button" id="sheetPreviewBtn">帳票プレビュー</button>
        <a class="btn btn-ghost" href="#/spray">キャンセル</a>
      </div>
      <p class="hint" style="margin-top:10px" id="gateNote">「帳票プレビュー」は入力中の内容をそのまま帳票（A4縦）で確認できます。残量不足があると保存・PDF出力はできません。</p>
      <p class="hint" id="stockHint">状態「作業完了」で保存した時だけ、在庫の減算・使用履歴の生成・使用台帳への反映を行います。</p>

      <div class="debug-panel" id="sprayDebug">
        <div class="debug-head">
          <strong>デバッグ情報</strong>
          <span class="muted">v1.7.6 ／ 防除記録の薬剤候補</span>
          <span class="spacer"></span>
          <span class="muted">${esc(new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }))}</span>
        </div>
        <div class="debug-grid">
          <div><span>取得件数</span><b>${cand.raw}</b></div>
          <div><span>フィルタ前件数</span><b>${cand.beforeFilter}</b></div>
          <div><span>フィルタ後件数</span><b class="${cand.afterFilter ? '' : 'is-error'}">${cand.afterFilter}</b></div>
          <div><span>エラー</span><b class="${cand.error ? 'is-error' : ''}">${cand.error ? esc(cand.error) : 'なし'}</b></div>
        </div>
        <div class="debug-row"><span>候補取得SQL</span><code>${esc(cand.query.replace(/\n/g, ' ⏎ '))}</code></div>
        <div class="debug-row"><span>フィルタ条件</span><code>${(cand.filters || []).map((f) => esc(f)).join(' かつ ')}</code></div>
        <div class="debug-row"><span>取得候補件数</span><code id="dbgCand">0 件</code></div>
        <div class="debug-row"><span>フィルタ後件数</span><code id="dbgFiltered">0 件</code></div>
        <div class="debug-row"><span>選択薬剤数</span><code id="dbgSelected">0 件</code></div>
        <div class="debug-row"><span>lot パラメータ</span><code>${esc(cand.lotParam || '(なし)')}</code></div>
        <div class="debug-row"><span>状態の内訳</span><code>${esc(JSON.stringify(cand.byStatus || {}))}</code></div>
        <div class="debug-row"><span>今日（JST）</span><code>${esc(today)}</code></div>
      </div>
    </form>
  `;

  const form = $('#sprayForm', root);
  const rows = () => $$('.drug-row', root);
  const lotOfRow = (tr) => lots.find((l) => l.id === tr.querySelector('.drug-select').value) || null;

  /** 行のロット番号・現在残量・指定倍率を自動入力 */
  const syncRow = (tr) => {
    const lot = lotOfRow(tr);
    tr.querySelector('td[data-lot-no]').textContent = lot ? lot.lot_id : '—';
    const hzCell = tr.querySelector('td[data-hazard]');
    if (hzCell) hzCell.textContent = lot ? (lot.hazard_type || '未分類') : '—';
    const stockCell = tr.querySelector('td[data-stock]');
    if (lot) {
      const kg = stockKgOf(lot);
      stockCell.innerHTML = `${fmtWeight(stockValue(kg, unitOfLot(lot)))} <span class="muted">${unitOfLot(lot)}</span>`
        + `<span class="sub-mono">${num(kg, 3)} kg換算</span>`;
    } else {
      stockCell.textContent = '—';
    }
    const std = tr.querySelector('.drug-std');
    if (lot && !std.value) std.value = stdOfLot(lot) || '';
    if (lot) std.placeholder = stdOfLot(lot) ? `標準 ${stdOfLot(lot)}` : '600〜1000';
  };

  /** 薬剤種類で使用薬剤の選択肢を差し替える */
  const applyTypeFilter = (tr) => {
    const sel = tr.querySelector('.drug-select');
    const type = tr.querySelector('.drug-type').value;
    const keep = sel.value;
    const list = lots.filter((l) => !type || typeOfLot(l) === type);
    sel.innerHTML = '<option value="">— 選択 —</option>' + list.map((l) => `
      <option value="${esc(l.id)}" data-product="${esc(l.product_name)}" data-lot="${esc(l.lot_id)}"
        data-stock="${stockKgOf(l)}" data-type="${esc(typeOfLot(l))}" data-std="${stdOfLot(l)}"
      >${esc(l.product_name)}（${esc(l.lot_id)}）</option>`).join('');
    sel.value = list.some((l) => l.id === keep) ? keep : '';
    syncRow(tr);

    const note = tr.querySelector('[data-cand]');
    if (note) {
      note.textContent = `候補件数：${list.length}件`;
      note.classList.toggle('is-error', list.length === 0);
      note.title = list.length
        ? ''
        : `条件：薬剤種類=${type || 'すべて'} ／ status in ('未使用','使用中') かつ 在庫あり`
          + `\nこの種類の在庫がありません。「農薬一覧」で種類を確認するか、薬剤種類管理で分類を設定してください。`;
    }
  };

  /** 投入薬量の計算・残量判定・ボタンの可否 */
  const recalc = () => {
    const total = Number(form.total_spray_volume_l.value);
    let shortageCount = 0;
    const notes = [];

    rows().forEach((tr) => {
      const act = Number(tr.querySelector('.drug-act').value);
      const cell = tr.querySelector('[data-dose]');
      const stockCell = tr.querySelector('td[data-stock]');
      const lot = lotOfRow(tr);
      tr.classList.remove('is-short');
      stockCell.classList.remove('is-short-cell');
      // 前回の「残量不足」表示を消してから再判定する（残量内に戻したら消える）
      stockCell.querySelectorAll('.short-tag, .short-detail').forEach((el) => el.remove());

      if (!total || !act || !lot) {
        cell.textContent = '—';
        if (lot) {
          // 実使用倍率が未入力でも残量は出す
        }
        return;
      }

      const usedMl = (total / act) * doseFactorOf(lot);
      const stockMl = stockKgOf(lot); // 保存値＝Excelの単位（g/mL）
      const u = unitOfLot(lot);
      cell.innerHTML = `${fmtWeight(usedMl)} <span class="muted">${u}</span>`
        + `<span class="sub-mono">${num(total / act, 3)} kg換算</span>`;

      if (usedMl > stockMl + 0.05) {
        shortageCount += 1;
        const lack = usedMl - stockMl;
        tr.classList.add('is-short');
        stockCell.classList.add('is-short-cell');
        stockCell.insertAdjacentHTML('beforeend', `
          <span class="short-tag">残量不足</span>
          <span class="short-detail">必要量 ${num(usedMl, 1)} ／ 在庫量 ${num(stockMl, 1)} ／ 不足 ${num(lack, 1)}</span>`);
        notes.push(`${lot.product_name}（${lot.lot_id}）：必要 ${num(usedMl, 1)} / 在庫 ${num(stockMl, 1)} / 不足 ${num(lack, 1)} ${unitOfLot(lot)}`);
      }
    });

    const warn = $('#stockWarning', root);
    if (shortageCount) {
      warn.hidden = false;
      warn.innerHTML = `<strong>残量不足の薬剤が ${shortageCount} 件あります</strong>`
        + `<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`
        + '<p>在庫を追加するか、散布液量・実使用倍率を見直してください。残量不足がある間は、帳票プレビュー・PDF出力・保存はできません。</p>';
    } else {
      warn.hidden = true;
      warn.innerHTML = '';
    }

    const blocked = shortageCount > 0;
    const previewBtn = $('#sheetPreviewBtn', root);
    const submitBtn = form.querySelector('button[type="submit"]');
    if (previewBtn) {
      previewBtn.disabled = blocked;
      previewBtn.title = blocked ? '残量不足の薬剤があるため帳票プレビューはできません' : '';
    }
    if (submitBtn) {
      submitBtn.disabled = blocked;
      submitBtn.title = blocked ? '残量不足の薬剤があるため保存はできません' : '';
    }
    const selectedRows = rows().filter((tr) => tr.querySelector('.drug-select').value);
    const filteredCount = rows().reduce((n, tr) => {
      const t = tr.querySelector('.drug-type').value;
      return n + lots.filter((l) => !t || typeOfLot(l) === t).length;
    }, 0);
    const dc = $('#dbgCand', root);
    if (dc) dc.textContent = `${lots.length} 件`;
    const df = $('#dbgFiltered', root);
    if (df) df.textContent = `${filteredCount} 件`;
    const ds = $('#dbgSelected', root);
    if (ds) ds.textContent = `${selectedRows.length} 件`;

    const gate = $('#gateNote', root);
    if (gate) {
      gate.textContent = blocked
        ? '残量不足があるため、帳票プレビュー・PDF出力・保存はできません。'
        : '「帳票プレビュー」は入力中の内容をそのまま帳票（A4縦）で確認できます。';
      gate.classList.toggle('is-error', blocked);
    }
    return shortageCount;
  };

  // 初期表示：各行の自動入力を反映
  rows().forEach((tr) => { syncRow(tr); });

  rows().forEach((tr) => {
    tr.querySelector('.drug-type').addEventListener('change', () => { applyTypeFilter(tr); recalc(); });
    tr.querySelector('.drug-select').addEventListener('change', () => { syncRow(tr); recalc(); });
  });
  form.addEventListener('input', recalc);
  recalc();

  if (form.status) {
    form.status.addEventListener('change', () => {
      const note = $('#statusNote');
      if (note) note.textContent = SPRAY_STATUS_NOTE[form.status.value] || '';
      const hint = $('#stockHint');
      if (hint) {
        hint.textContent = form.status.value === '作業完了'
          ? 'この状態で保存すると、在庫の減算・使用履歴の生成・使用台帳への反映を行います。'
          : '状態「作業完了」で保存した時だけ、在庫の減算・使用履歴の生成・使用台帳への反映を行います。';
      }
    });
  }

  const collect = () => {
    const details = [];
    for (let i = 1; i <= MAX_SPRAY_ITEMS; i += 1) {
      const select = form[`pesticide_${i}`];
      if (!select || !select.value) continue;
      const lot = lots.find((l) => l.id === select.value) || null;
      const act = Number(form[`actual_${i}`].value);
      const total = Number(form.total_spray_volume_l.value);
      details.push({
        pesticide_id: select.value,
        product_name: lot ? lot.product_name : '',
        lot_id: lot ? lot.lot_id : '',
        standard_dilution: form[`standard_${i}`].value ? Number(form[`standard_${i}`].value) : null,
        actual_dilution: act || null,
        usage_count: Number(form[`count_${i}`].value) || 1,
        chemical_type: form[`type_${i}`].value || '',
        used_weight: act > 0 && total > 0 ? Math.round((total * DOSE_FACTOR / act) * 1000) / 1000 : 0,
        stock_kg: lot ? stockKgOf(lot) : 0,
        unit: lot ? unitOfLot(lot) : '',
        hazard_type: lot ? (lot.hazard_type || '') : '',
        current_weight: lot ? (lot.current_weight ?? null) : null,
      });
    }
    return {
      record: {
        id: editing ? editing.record.id : null,
        record_no: editing ? editing.record.record_no : '',
        spray_date: form.spray_date.value || todayISO(),
        field_name: form.field_name.value.trim(),
        target_crop: form.target_crop ? form.target_crop.value.trim() : '',
        house_name: editing ? (editing.record.house_name || '') : '',
        worker: form.worker.value.trim(),
        checker: form.checker.value.trim(),
        total_spray_volume_l: Number(form.total_spray_volume_l.value) || 0,
        remarks: form.remarks.value.trim(),
        status: form.status ? form.status.value : curStatus,
      },
      details,
    };
  };

  $('#sheetPreviewBtn', root).addEventListener('click', () => {
    if (recalc() > 0) {
      toast('残量不足の薬剤があるため、帳票プレビューはできません。', 'err');
      return;
    }
    const { record, details } = collect();
    if (!details.length) { toast('薬剤を1つ以上選択すると帳票をプレビューできます。', 'err'); return; }
    openSheetPreview(record, details);
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errEl = $('#sprayError');
    const okEl = $('#sprayResult');
    errEl.hidden = true;
    okEl.hidden = true;

    if (recalc() > 0) {
      errEl.textContent = '残量不足の薬剤があります。保存できません。';
      errEl.hidden = false;
      return;
    }

    const details = [];
    for (let i = 1; i <= MAX_SPRAY_ITEMS; i += 1) {
      const pesticideId = form[`pesticide_${i}`].value;
      if (!pesticideId) continue;
      const actual = Number(form[`actual_${i}`].value);
      if (!(actual > 0)) {
        errEl.textContent = `${i}行目：実使用倍率を入力してください。`;
        errEl.hidden = false;
        return;
      }
      details.push({
        pesticide_id: pesticideId,
        standard_dilution: form[`standard_${i}`].value || null,
        actual_dilution: actual,
        usage_count: Number(form[`count_${i}`].value) || 1,
        chemical_type: form[`type_${i}`].value || '',
      });
    }

    if (!details.length) { errEl.textContent = '使用薬剤を1つ以上選択してください。'; errEl.hidden = false; return; }
    if (!form.field_name.value.trim()) { errEl.textContent = '散布場所を入力してください。'; errEl.hidden = false; return; }
    if (!form.worker.value.trim()) { errEl.textContent = '作業者を入力してください。'; errEl.hidden = false; return; }
    const total = Number(form.total_spray_volume_l.value);
    if (!(total > 0)) { errEl.textContent = '散布液総量を入力してください。'; errEl.hidden = false; return; }

    // v1.7.7: 状態が未選択・空なら「作業完了」で保存する
    const status = (form.status && String(form.status.value || '').trim())
      ? form.status.value
      : '作業完了';

    const header = {
      id: editing ? editing.record.id : null,
      spray_date: form.spray_date.value,
      field_name: form.field_name.value.trim(),
      target_crop: form.target_crop ? form.target_crop.value.trim() : '',
      house_name: editing ? (editing.record.house_name || '') : '',
      worker: form.worker.value.trim(),
      checker: form.checker.value.trim(),
      total_spray_volume_l: total,
      remarks: form.remarks.value.trim(),
      status,
    };

    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    button.textContent = '保存しています…';
    try {
      const beforeStock = new Map(lots.map((l) => [l.id, Number(l.current_weight || 0)]));
      const result = await db.saveSprayRecord(header, details);
      const recordId = result.spray_record_id || result.id || null;
      // 保存直後に使用履歴を確認し、0件ならその場で作る（DB関数が旧版でも必ず反映させる）
      const sync = recordId
        ? await db.ensureSprayUsageSafe(recordId, details, header).catch((e) => ({ error: e.message, usage_count: 0 }))
        : { error: '記録IDを取得できませんでした', usage_count: 0 };
      autoBackup('spray');
      const verify = await db
        .verifySpraySave(recordId, details.map((d) => d.pesticide_id), beforeStock)
        .catch(() => null);
      const savedRec = recordId ? await db.fetchSprayRecord(recordId).catch(() => null) : null;
      const savedById = new Map(toDetailRows(savedRec?.details).map((d) => [d.pesticide_id, d]));
      const dbg = details.map((d) => {
        const sv = savedById.get(d.pesticide_id) || {};
        const inputUsed = total * DOSE_FACTOR / Number(d.actual_dilution);
        return {
          品名: d.product_name || d.pesticide_id,
          入力倍率: d.actual_dilution,
          保存倍率: sv.actual_dilution ?? d.actual_dilution,
          入力使用量: Math.round(inputUsed * 1000) / 1000,
          保存使用量: sv.used_weight ?? Math.round(inputUsed * 1000) / 1000,
          入力単位: d.unit || '—',
          保存単位: sv.base_unit || d.unit || '—',
        };
      });
      console.log('[spray-save] 入力と保存値', dbg);
      renderSpraySaveResult(okEl, { ...result, ...(sync || {}) }, header, verify);
      okEl.insertAdjacentHTML('beforeend', `
        <details class="save-debug" style="margin-top:8px">
          <summary>保存値の確認（デバッグ）</summary>
          <table class="mini-table">
            <thead><tr><th>品名</th><th>入力倍率</th><th>保存倍率</th><th>入力使用量</th><th>保存使用量</th><th>入力単位</th><th>保存単位</th></tr></thead>
            <tbody>${dbg.map((r) => `<tr><td>${esc(r.品名)}</td><td class="ta-r">${r.入力倍率}</td><td class="ta-r">${r.保存倍率}</td><td class="ta-r">${r.入力使用量}</td><td class="ta-r">${r.保存使用量}</td><td>${esc(r.入力単位)}</td><td>${esc(r.保存単位)}</td></tr>`).join('')}</tbody>
          </table>
        </details>`);
      const usageN = verify && verify.usageRows !== null ? verify.usageRows : (sync.usage_count || 0);
      const stockN = verify ? verify.stockChanges.length : Number(result.stock_rows || 0);
      toast(`防除記録 ${result.record_no} を「${result.status}」で保存しました（使用履歴 ${usageN} 件・在庫 ${stockN} 件）`);
      if (editing) {
        // 一覧へ戻ると再取得される（キャッシュなし）
        setTimeout(() => { location.hash = '#/spray'; }, 1500);
      } else {
        okEl.hidden = false;
        button.disabled = false;
        button.textContent = '防除記録を保存する';
        form.reset();
        form.spray_date.value = todayISO();
        if (form.status) form.status.value = '作業完了';
        rows().forEach((tr) => {
          tr.querySelector('.drug-type').value = '';
          applyTypeFilter(tr);
          tr.querySelector('.drug-act').value = '';
          tr.querySelector('.drug-std').value = '';
        });
        recalc();
        // 一覧・在庫は画面遷移時に最新を取得（モジュール内キャッシュなし）
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
      button.disabled = false;
      button.textContent = editing ? '変更を保存する' : '防除記録を保存する';
    }
  });
}

/* ---------------------------------------------------------------- 明細の配列化（v1.8.5） */
/** 取得結果が配列／単一オブジェクト／null のいずれでも配列にする */
function toDetailRows(details) {
  console.log('[detail] typeof details:', typeof details, '／ Array.isArray:', Array.isArray(details));
  if (Array.isArray(details)) return details;
  if (details && typeof details === 'object') return [details];
  return [];
}

/* ---------------------------------------------------------------- 防除記録の詳細（記録書） */

/**
 * 防除記録の詳細画面（唯一のコンポーネント）
 * 防除記録一覧／使用履歴一覧／農薬使用台帳 のすべてがここを呼ぶ。
 */
async function openSpray(id) {
  const { record, details } = await db.fetchSprayRecord(id);
  const detailRows = toDetailRows(details);
  openModal(`防除記録 ${record.record_no}`, `
    ${sprayDetailHtml(record, detailRows)}
    <details class="save-debug" style="margin-top:12px">
      <summary>帳票（希釈倍率計算記録書）を表示</summary>
      <div class="sheet-scroll">${buildSheetDoc(record, detailRows)}</div>
    </details>
    <div class="form-actions">
      <button class="btn btn-primary" type="button" data-action="print-sheet" data-id="${esc(record.id)}">PDFとして保存（印刷）</button>
      <a class="btn" href="#/spray/new?id=${encodeURIComponent(record.id)}" data-close>修正する</a>
      <button class="btn btn-ghost" type="button" data-action="delete-spray" data-id="${esc(record.id)}" data-no="${esc(record.record_no)}">削除する</button>
    </div>
    <p class="hint" style="margin-top:8px">この記録を修正・削除すると、使用履歴の再生成と在庫の再計算が自動で行われます。</p>
  `, { wide: true });
}


/* ---------------------------------------------------------------- 防除記録の詳細（v1.8.3） */
function sprayDetailHtml(record, details) {
  const detailRows = toDetailRows(details);
  const rows = detailRows.map((d) => {
    const qty = sprayUsedText(record, d);
    return `
      <tr>
        <td><strong>${esc(d.product_name)}</strong><span class="sub-mono">${esc(d.chemical_type) || '—'}</span></td>
        <td class="mono">${esc(d.lot_id) || '—'}</td>
        <td class="ta-r">${qty}</td>
        <td class="ta-r">${d.actual_dilution ? `${num(d.actual_dilution, 0)} 倍` : '—'}</td>
        <td>${sprayStatusChip(record.status)}</td>
      </tr>`;
  }).join('');

  return `
    <div class="kv-grid">
      <div><span>記録番号</span><b class="mono">${esc(record.record_no)}</b></div>
      <div><span>散布日</span><b>${dateJP(record.spray_date)}</b></div>
      <div><span>散布場所</span><b>${esc(record.field_name) || '—'}</b></div>
      <div><span>作業者</span><b>${esc(record.worker) || '—'}</b></div>
      <div><span>確認者</span><b>${esc(record.checker) || '—'}</b></div>
      <div><span>対象作物</span><b>${esc(cropOf(record)) || '—'}</b></div>
      <div><span>散布液量</span><b>${num(record.total_spray_volume_l, 1)} L</b></div>
      <div><span>状態</span><b>${sprayStatusChip(record.status)}</b></div>
      <div class="span-2"><span>備考</span><b>${esc(record.remarks) || '—'}</b></div>
    </div>
    <h4 class="sub-head">使用薬剤 ${detailRows.length} 件</h4>
    <div class="save-scroll">
      <table class="mini-table">
        <thead><tr><th>農薬名</th><th>ロットID</th><th class="ta-r">使用量</th><th class="ta-r">倍率</th><th>状態</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="5">明細がありません</td></tr>'}</tbody>
      </table>
    </div>`;
}

/** 台帳の明細行（記録番号のみ）から防除記録の詳細を開く */
async function openSprayByRecordNo(recordNo) {
  if (!recordNo) return;
  try {
    const list = await db.fetchSprayList({});
    console.log('[spray-detail] 記録番号から解決:', recordNo);
    const hit = (list.rows || list || []).find((r) => r.record_no === recordNo);
    if (!hit) { toast(`${recordNo} の防除記録が見つかりません。`, 'err'); return; }
    await openSpray(hit.id);
  } catch (err) { toast(err.message, 'err'); }
}

/** 薬剤名から農薬詳細（ロット一覧・GHS・在庫・使用履歴）を開く */
async function openProduct(productName) {
  if (!productName) return;
  const [detail, usages] = await Promise.all([
    db.fetchInventoryDetailed({}).catch(() => ({ rows: [] })),
    db.fetchUsage({ product: productName }).catch(() => []),
  ]);
  const lots = (detail.rows || []).filter((r) => r.product_name === productName);
  if (!lots.length) { toast(`${productName} の農薬情報が見つかりません。`, 'err'); return; }

  const head = lots[0];
  const cur = lots.reduce((a, r) => a + Number(r.current_weight || 0), 0);
  const ini = lots.reduce((a, r) => a + Number(r.initial_weight || 0), 0);
  const unit = unitOfMaster(head) || WEIGHT_UNIT;
  const ghs = [];
  for (let i = 1; i <= 9; i += 1) {
    const v = head[`ghs_${i}`];
    if (v && String(v).trim()) ghs.push(String(v).trim());
  }

  const lotRows = lots.map((r) => `
    <tr class="is-click" data-open-lot="${esc(r.id)}">
      <td class="mono link-cell">${esc(r.lot_id)}</td>
      <td class="num">${num(r.current_weight, 3)}${esc(unit)}</td>
      <td class="num">${num(r.initial_weight, 3)}${esc(unit)}</td>
      <td>${esc(r.storage_location) || '—'}</td>
      <td class="mono">${dateJP(r.expiry_date)}</td>
      <td>${statusChip(r.status)}</td>
    </tr>`).join('');

  const usageRows = (usages || []).slice(0, 12).map((u) => `
    <tr>
      <td class="mono">${dateJP(u.usage_date)}</td>
      <td class="mono">${esc(u.lot_id) || '—'}</td>
      <td>${esc(u.field_name) || '—'}</td>
      <td class="num">${qtyText(u)}</td>
      <td class="mono">${esc(u.record_no) || '—'}</td>
    </tr>`).join('');

  openModal(`農薬詳細 ${productName}`, `
    <div class="lot-preview">
      <strong>${esc(productName)}</strong>
      <span class="chip" data-flag="low">${esc(head.chemical_type || UNCLASSIFIED)}</span>
      ${head.hazard_type && head.hazard_type !== '未分類' ? `<span class="chip hazard-chip">${esc(head.hazard_type)}</span>` : '<span class="chem-none">法規区分 未分類</span>'}
      <span class="spacer"></span>
      <span class="muted">${lots.length} ロット</span>
    </div>

    <div class="kv-grid">
      <div><span>農薬名</span><b>${esc(productName)}</b></div>
      <div><span>薬剤種類</span><b>${esc(head.chemical_type || UNCLASSIFIED)}</b></div>
      <div><span>法規区分</span><b>${esc(head.hazard_type || '未分類')}</b></div>
      <div><span>現在在庫</span><b>${num(cur, 3)}${esc(unit)}</b></div>
      <div><span>初期在庫</span><b>${num(ini, 3)}${esc(unit)}</b></div>
      <div><span>保管場所</span><b>${esc(head.storage_location) || '—'}</b></div>
      <div><span>有効期限</span><b>${lots.map((r) => dateJP(r.expiry_date)).filter(Boolean).join(' / ') || '—'}</b></div>
      <div><span>GHSラベル</span><b>${ghs.length ? ghs.map((g) => `<span class="chip">${esc(g)}</span>`).join(' ') : '—'}</b></div>
    </div>

    <h4 class="sub-head">ロット一覧 ${lots.length} 件</h4>
    <div class="save-scroll">
      <table class="mini-table">
        <thead><tr><th>ロットID</th><th class="ta-r">現在在庫</th><th class="ta-r">初期在庫</th><th>保管場所</th><th>有効期限</th><th>状態</th></tr></thead>
        <tbody>${lotRows}</tbody>
      </table>
    </div>

    <h4 class="sub-head">使用履歴 ${(usages || []).length} 件${(usages || []).length > 12 ? '（直近12件）' : ''}</h4>
    <div class="save-scroll">
      <table class="mini-table">
        <thead><tr><th>使用年月日</th><th>ロットID</th><th>散布場所</th><th class="ta-r">使用量</th><th>防除記録番号</th></tr></thead>
        <tbody>${usageRows || '<tr><td colspan="5">使用履歴はありません</td></tr>'}</tbody>
      </table>
    </div>`, { wide: true });
}

/* ---------------------------------------------------------------- 使用履歴一覧 */
async function viewUsage(root, params, id) {
  const filters = {
    from: params.from || '', to: params.to || '',
    product: params.product || '', worker: params.worker || '', field: params.field || '',
  };
  const rawUsage = await db.fetchUsage({ ...filters, field: '' });
  registerFields(rawUsage.map((u) => u.field_name));
  const list = filters.field
    ? rawUsage.filter((u) => canonField(u.field_name) === filters.field)
    : rawUsage;
  if (id !== state.renderId) return;

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>使用履歴一覧</h2>
        <p>${list.length} 件 ／ 防除記録から自動生成された履歴と、手動で記録した履歴をまとめて表示します。</p>
      </div>
      <div class="spacer"></div>
      <a class="btn" href="#/usage/new">手動で使用を記録</a>
      <a class="btn btn-primary" href="#/spray/new">防除記録を作成</a>
    </div>

    <form class="card filter-bar" id="usageFilter">
      <label class="field"><span>期間（開始）</span><input type="date" name="from" value="${esc(filters.from)}"></label>
      <label class="field"><span>期間（終了）</span><input type="date" name="to" value="${esc(filters.to)}"></label>
      <label class="field"><span>薬剤</span><input name="product" value="${esc(filters.product)}" placeholder="ダコニール"></label>
      <label class="field"><span>作業者</span><input name="worker" value="${esc(filters.worker)}" placeholder="佐藤"></label>
      <label class="field"><span>保管場所</span>
        <select name="location">
          <option value="">すべて</option>
          ${STORAGE_LOCATIONS.map((loc) => `<option value="${esc(loc)}" ${filters.location === loc ? 'selected' : ''}>${esc(loc)}</option>`).join('')}
        </select>
      </label>
      <label class="field"><span>散布場所</span><select name="field">${fieldOptionsHtml(filters.field, { allLabel: 'すべて' })}</select></label>
      <div class="filter-actions">
        <button class="btn btn-sm btn-primary" type="submit">絞り込む</button>
        <a class="btn btn-sm btn-ghost" href="#/usage">解除</a>
      </div>
    </form>

    <div class="card table-card">
      ${list.length ? `
        <table class="data">
          <thead>
            <tr><th>使用年月日</th><th>記録番号</th><th>ロットID</th><th>品名</th><th>散布場所</th><th>作業者 / 確認者</th><th class="ta-r">投入薬量</th><th class="ta-r">在庫量</th><th class="ta-r">操作</th></tr>
          </thead>
          <tbody>
            ${list.map((u) => `
              <tr class="is-click" data-open-usage="${esc(u.id)}">
                <td data-label="使用年月日" class="mono">${dateJP(u.usage_date)}${u.source === 'spray' ? '<span class="tag">防除</span>' : '<span class="tag tag-manual">手動</span>'}</td>
                <td data-label="記録番号" class="mono">${u.record_no
                  ? `<span class="link-cell" data-spray-detail-by-no="${esc(u.record_no)}">${esc(u.record_no)}</span>`
                  : '—'}</td>
                <td data-label="ロットID" class="mono">${esc(u.lot_id)}</td>
                <td data-label="品名">${esc(u.product_name)}<span class="sub-mono">${esc(u.chemical_type || '')}</span></td>
                <td data-label="散布場所">${esc(u.field_name) || '—'}</td>
                <td data-label="作業者">${esc(u.worker) || '—'}<span class="sub-mono">確認 ${esc(u.checker) || '—'}</span></td>
                <td data-label="投入薬量" class="num">${qtyText(u)}${u.actual_dilution ? `<span class="sub-mono">${num(u.actual_dilution, 0)}倍</span>` : ''}</td>
                <td data-label="在庫量" class="num">${num(u.stock_after)}</td>
                <td class="ta-r"><button class="btn btn-sm btn-ghost btn-del" type="button"
                  data-del-usage="${esc(u.id)}"
                  data-del-label="${esc(`${dateJP(u.usage_date)} ${u.product_name} ${qtyText(u)}`)}">削除</button></td>
              </tr>`).join('')}
          </tbody>
        </table>` : '<div class="empty">条件に合う使用履歴がありません。</div>'}
    </div>
  `;

  $('#usageFilter', root).addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const qs = new URLSearchParams();
    ['from', 'to', 'product', 'worker', 'field'].forEach((key) => {
      const value = form[key].value.trim();
      if (value) qs.set(key, value);
    });
    location.hash = `#/usage${qs.toString() ? `?${qs}` : ''}`;
  });
}

async function openUsage(usageId) {
  const list = await db.fetchUsage({});
  const usage = list.find((u) => u.id === usageId);
  if (!usage) { toast('使用履歴が見つかりません。', 'err'); return; }

  openModal(`使用履歴 ${dateJP(usage.usage_date)}`, `
    <div class="lot-preview">
      <span class="mono">${esc(usage.lot_id)}</span>
      <strong>${esc(usage.product_name)}</strong>
      <span class="chip" data-s="${usage.source === 'spray' ? '使用中' : '未使用'}">${usage.source === 'spray' ? '防除記録から自動生成' : '手動入力'}</span>
      <span class="spacer"></span>
      <span class="muted">${esc(usage.record_no || '')}</span>
    </div>

    <div class="kv-grid">
      <div><span>散布場所</span><b>${esc(usage.field_name) || '—'}</b></div>
      <div><span>作業者</span><b>${esc(usage.worker) || '—'}</b></div>
      <div><span>確認者</span><b>${esc(usage.checker) || '—'}</b></div>
      <div><span>薬剤種類</span><b>${esc(usage.chemical_type) || '—'}</b></div>
      <div><span>指定倍率</span><b>${usage.standard_dilution ? `${num(usage.standard_dilution, 0)} 倍` : '—'}</b></div>
      <div><span>実使用倍率</span><b>${usage.actual_dilution ? `${num(usage.actual_dilution, 0)} 倍` : '—'}</b></div>
      <div><span>散布液量</span><b>${usage.spray_volume_l ? `${num(usage.spray_volume_l, 1)} L` : '—'}</b></div>
      <div><span>使用回数</span><b>${usage.usage_count} 回</b></div>
      <div><span>使用量</span><b>${usage.source === 'spray'
        ? sprayUsedText({ total_spray_volume_l: usage.spray_volume_l }, usage)
        : qtyText(usage)}</b></div>
      <div><span>在庫（前 → 後）</span><b>${num(usage.stock_before)} → ${num(usage.stock_after)}</b></div>
      <div><span>備考</span><b>${esc(usage.remarks) || '—'}</b></div>
    </div>

    ${usage.source === 'spray' ? `
      <p class="hint">この履歴は防除記録から自動生成されています。
        ${usage.record_no ? `<a href="#" class="link-cell" data-spray-detail-by-no="${esc(usage.record_no)}">${esc(usage.record_no)} の防除記録詳細を開く</a>` : ''}
        修正・削除は防除記録側で行ってください。</p>
      <div class="form-actions">
        <button class="btn btn-primary" type="button" data-action="print-sheet-no" data-no="${esc(usage.record_no || '')}">PDFとして保存（印刷）</button>
        <a class="btn" href="#/spray" data-close>防除記録一覧へ</a>
      </div>` : `
      <form class="inline-form" id="usageEdit">
        <label class="field"><span>使用量（${WEIGHT_UNIT}）</span>
          <input type="number" name="used_weight" min="0" step="0.001" value="${usage.used_weight}">
        </label>
        <label class="field"><span>作業者</span><input name="worker" value="${esc(usage.worker)}"></label>
        <label class="field"><span>備考</span><input name="remarks" value="${esc(usage.remarks)}"></label>
        <div class="filter-actions">
          <button class="btn btn-primary" type="submit">保存</button>
          <button class="btn btn-ghost" type="button" data-action="delete-usage" data-id="${esc(usage.id)}">削除</button>
        </div>
      </form>`}
  `);

  const editForm = $('#usageEdit');
  if (editForm) {
    editForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await db.updateUsage(usage.id, {
          used_weight: Number(editForm.used_weight.value),
          worker: editForm.worker.value.trim(),
          remarks: editForm.remarks.value.trim(),
        });
        toast('使用履歴を更新しました。');
        closeModal();
        route();
      } catch (err) { toast(err.message, 'err'); }
    });
  }
}

/* ---------------------------------------------------------------- 使用履歴の手動入力 */
async function viewUsageNew(root, params, id) {
  const lots = await db.fetchLotsForUsage();
  if (id !== state.renderId) return;

  const available = lots.filter((l) => Number(l.current_weight) > 0);

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>使用履歴の入力</h2>
        <p>防除記録を使わずに、容器の計量だけで使用量を記録する場合に使います。</p>
      </div>
      <div class="spacer"></div>
      <a class="btn" href="#/spray/new">防除記録を作成</a>
      <a class="btn btn-ghost" href="#/usage">一覧に戻る</a>
    </div>

    <div class="card form-card">
      <form id="usageForm" novalidate>
        <p class="form-error" id="usageError" hidden></p>
        <div class="form-ok" id="usageResult" hidden></div>

        <div class="form-grid">
          <label class="field span-2"><span>使用薬剤（ロット）<span class="req">必須</span></span>
            <select name="pesticide_id" required>
              <option value="">— 選択 —</option>
              ${available.map((l) => `<option value="${esc(l.id)}" data-stock="${l.current_weight}">${esc(l.product_name)}（${esc(l.lot_id)}／残 ${num(l.current_weight)}）</option>`).join('')}
            </select>
          </label>
          <label class="field"><span>使用年月日<span class="req">必須</span></span>
            <input type="date" name="usage_date" required value="${todayISO()}" max="${todayISO()}">
          </label>
          <label class="field"><span>散布場所</span>
            <select name="field_name">
              <option value="">— 選択 —</option>
              ${fieldOptionsHtml('')}
            </select>
          </label>
          <label class="field"><span>作業者</span><input name="worker" maxlength="60" placeholder="例：佐藤 健一"></label>
          <label class="field"><span>確認者</span><input name="checker" maxlength="60" placeholder="例：鈴木 美咲"></label>
          <label class="field"><span>作業前重量（${WEIGHT_UNIT}）<span class="req">必須</span></span>
            <input type="number" name="before" required min="0" step="0.001" placeholder="例：1.000">
            <span class="help">選択したロットの現在在庫量を自動で入れます。</span>
          </label>
          <label class="field"><span>作業後重量（${WEIGHT_UNIT}）<span class="req">必須</span></span>
            <input type="number" name="after" required min="0" step="0.001" placeholder="例：0.800">
          </label>
          <label class="field"><span>使用量</span>
            <input name="used" readonly value="—">
            <span class="help">作業前重量 − 作業後重量 で自動計算します。</span>
          </label>
          <label class="field span-2"><span>備考</span><input name="remarks" maxlength="200" placeholder="例：アブラムシ防除"></label>
        </div>

        <div class="form-actions">
          <button class="btn btn-primary" type="submit">記録する</button>
          <a class="btn btn-ghost" href="#/usage">一覧を見る</a>
        </div>
      </form>
    </div>
  `;

  const form = $('#usageForm', root);
  const lotSelect = form.pesticide_id;
  const update = () => {
    const before = Number(form.before.value);
    const after = Number(form.after.value);
    const used = form.before.value !== '' && form.after.value !== '' ? before - after : NaN;
    form.used.value = Number.isFinite(used) ? num(used) : '—';
  };

  lotSelect.addEventListener('change', () => {
    const option = lotSelect.selectedOptions[0];
    if (option && option.dataset.stock) form.before.value = Number(option.dataset.stock).toFixed(3);
    update();
  });
  form.addEventListener('input', update);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errEl = $('#usageError');
    const okEl = $('#usageResult');
    errEl.hidden = true;
    okEl.hidden = true;

    const before = Number(form.before.value);
    const after = Number(form.after.value);
    if (!lotSelect.value) { errEl.textContent = '使用薬剤を選択してください。'; errEl.hidden = false; return; }
    if (!(before > 0) || !(after >= 0)) { errEl.textContent = '作業前重量と作業後重量を入力してください。'; errEl.hidden = false; return; }
    if (after > before) { errEl.textContent = '作業後重量が作業前重量を上回っています。'; errEl.hidden = false; return; }

    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const result = await db.createUsage({
        pesticide_id: lotSelect.value,
        usage_date: form.usage_date.value,
        field_name: form.field_name.value.trim(),
        worker: form.worker.value.trim(),
        checker: form.checker.value.trim(),
        used_weight: Math.round((before - after) * 1000) / 1000,
        usage_count: 1,
        remarks: form.remarks.value.trim(),
      });
      autoBackup('usage');
      toast('使用履歴を記録しました。');
      okEl.innerHTML = `使用履歴を記録しました（使用量 ${fmtWeight(result.used_weight)}）。<a href="#/usage">一覧で確認する</a>`;
      okEl.hidden = false;
      button.disabled = false;
      form.reset();
      form.usage_date.value = todayISO();
      form.used.value = '—';
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
      button.disabled = false;
    }
  });
}

/* ---------------------------------------------------------------- 農薬使用台帳 */
async function viewLedger(root, params, id) {
  const filters = {
    from: params.from || monthStart(), to: params.to || todayISO(),
    product: params.product || '', worker: params.worker || '', field: params.field || '',
  };
  const rawLedger = await db.fetchLedger({ ...filters, field: '' });
  registerFields(rawLedger.map((u) => u.field_name));
  const list = filters.field
    ? rawLedger.filter((u) => canonField(u.field_name) === filters.field)
    : rawLedger;
  if (id !== state.renderId) return;
  const ledgerSql = db.ledgerSqlText(filters);
  const ledgerSource = list.length ? list[0].source : 'v_ledger';

  const totalText = sumByUnit(list, (row) => qtyOf(row));
  const byDrug = new Map();
  const byType = new Map();
  const byField = new Map();
  for (const row of list) {
    const key = row.product_name;
    const b = qtyOf(row);
    const current = byDrug.get(key) || { name: key, count: 0, units: {}, type: row.chemical_type };
    current.count += 1;
    current.units[b.unit] = (current.units[b.unit] || 0) + b.value;
    byDrug.set(key, current);

    const fkey = canonField(row.field_name) || '（未設定）';
    const f = byField.get(fkey) || { name: fkey, count: 0, units: {} };
    f.count += 1;
    f.units[b.unit] = (f.units[b.unit] || 0) + b.value;
    byField.set(fkey, f);

    const tkey = row.chemical_type || UNCLASSIFIED;
    const t = byType.get(tkey) || { name: tkey, count: 0, units: {} };
    t.count += 1;
    t.units[b.unit] = (t.units[b.unit] || 0) + b.value;
    byType.set(tkey, t);
  }

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>農薬使用台帳</h2>
        <p>${dateJP(filters.from)} 〜 ${dateJP(filters.to)} ／ ${list.length} 件 ／ 使用量合計 ${totalText}</p>
      </div>
      <div class="spacer"></div>
      <button class="btn" type="button" data-action="ledger-csv">CSV</button>
      <button class="btn" type="button" data-action="ledger-excel">Excel</button>
      <button class="btn btn-primary" type="button" data-action="ledger-pdf">PDF（印刷）</button>
    </div>

    <form class="card filter-bar" id="ledgerFilter">
      <label class="field"><span>期間（開始）</span><input type="date" name="from" value="${esc(filters.from)}"></label>
      <label class="field"><span>期間（終了）</span><input type="date" name="to" value="${esc(filters.to)}"></label>
      <label class="field"><span>薬剤</span><input name="product" value="${esc(filters.product)}"></label>
      <label class="field"><span>作業者</span><input name="worker" value="${esc(filters.worker)}"></label>
      <label class="field"><span>散布場所</span><select name="field">${fieldOptionsHtml(filters.field, { allLabel: 'すべて' })}</select></label>
      <div class="filter-actions">
        <button class="btn btn-sm btn-primary" type="submit">集計する</button>
        <a class="btn btn-sm btn-ghost" href="#/ledger">今月</a>
      </div>
    </form>

    <div class="grid-2">
      <section class="card table-card">
        <div class="card-head"><h3>使用明細</h3><span class="hint">${list.length} 件</span></div>
        ${list.length ? `
          <table class="data">
            <thead><tr><th>使用年月日</th><th>品名</th><th>ロット番号</th><th>薬剤種類</th><th>散布場所</th><th>作業者</th><th class="ta-r">使用量</th><th>防除記録番号</th></tr></thead>
            <tbody>
              ${list.map((row) => `
                <tr class="${row.record_no ? 'is-click' : ''}" ${row.record_no ? `data-ledger-spray="${esc(row.record_no)}"` : ''}>
                  <td class="mono">${dateJP(row.usage_date)}</td>
                  <td><span class="link-cell" data-usage-open="${esc(row.id)}">${esc(row.product_name)}</span></td>
                  <td class="mono">${esc(row.lot_id) || '—'}</td>
                  <td>${esc(row.chemical_type) || '—'}</td>
                  <td>${esc(row.field_name) || '—'}</td>
                  <td>${esc(row.worker) || '—'}</td>
                  <td class="num">${num(row.used_weight)}<span class="sub-mono">${esc(row.actual_dilution ? `${num(row.actual_dilution, 0)}倍` : '')}</span></td>
                  <td class="mono">${esc(row.record_no) || '—'}</td>
                </tr>`).join('')}
            </tbody>
            <tfoot><tr><th colspan="6">合計</th><th class="num">${totalText}</th><th></th></tr></tfoot>
          </table>` : '<div class="empty">期間内の使用実績がありません。</div>'}
      </section>

      <section class="card">
        <div class="card-head"><h3>薬剤別集計</h3><span class="hint">${byDrug.size} 種類</span></div>
        ${byDrug.size ? `
          <table class="data compact">
            <thead><tr><th>薬剤名</th><th class="ta-r">回数</th><th class="ta-r">使用量</th></tr></thead>
            <tbody>
              ${Array.from(byDrug.values()).sort((a, b) => b.used - a.used).map((row) => `
                <tr>
                  <td><span class="link-cell" data-product-open="${esc(row.name)}">${esc(row.name)}</span><span class="sub-mono">${esc(row.type || '')}</span></td>
                  <td class="num">${row.count}</td>
                  <td class="num">${unitsText(row.units)}</td>
                </tr>`).join('')}
            </tbody>
          </table>` : '<div class="empty">集計対象がありません。</div>'}
      </section>
    </div>

    <section class="card">
      <div class="card-head"><h3>散布場所別集計</h3><span class="hint">${byField.size} か所</span></div>
      ${byField.size ? `
        <table class="data compact">
          <thead><tr><th>散布場所</th><th class="ta-r">回数</th><th class="ta-r">使用量</th></tr></thead>
          <tbody>
            ${Array.from(byField.values()).sort((a, z) => z.count - a.count).map((row) => `
              <tr>
                <td>${esc(row.name)}</td>
                <td class="num">${row.count}</td>
                <td class="num">${unitsText(row.units)}</td>
              </tr>`).join('')}
          </tbody>
        </table>` : '<div class="empty">集計対象がありません。</div>'}
    </section>

    <section class="card">
      <div class="card-head"><h3>薬剤種類別集計（単位別）</h3><span class="hint">${byType.size} 種類</span></div>
      ${byType.size ? `
        <table class="data compact">
          <thead><tr><th>薬剤種類</th><th class="ta-r">回数</th><th class="ta-r">使用量（g）</th><th class="ta-r">使用量（mL）</th></tr></thead>
          <tbody>
            ${Array.from(byType.values()).sort((x, y) => (y.units.g || 0) + (y.units.mL || 0) - ((x.units.g || 0) + (x.units.mL || 0))).map((row) => `
              <tr>
                <td>${esc(row.name)}</td>
                <td class="num">${row.count}</td>
                <td class="num">${row.units.g ? fmtWeight(row.units.g) : '—'}</td>
                <td class="num">${row.units.mL ? fmtWeight(row.units.mL) : '—'}</td>
              </tr>`).join('')}
          </tbody>
        </table>` : '<div class="empty">集計対象がありません。</div>'}
    </section>

    <p class="hint">使用量は g と mL を分けて集計します（kg / L は使いません）。</p>

    <div class="card debug-panel" id="ledgerDebug">
      <div class="debug-head">
        <strong>デバッグ情報</strong>
        <span class="muted">取得元：${esc(ledgerSource)} ／ 並び順：usage_date（昇順）</span>
      </div>
      <div class="debug-nums">
        <div><span>取得</span><b>${list.length}</b><em>件</em></div>
        <div><span>期間</span><b>${esc(filters.from)}</b><em>〜 ${esc(filters.to)}</em></div>
      </div>
      <details>
        <summary>取得SQLを表示</summary>
        <pre class="debug-sql">${esc(ledgerSql)}</pre>
      </details>
    </div>
  `;

  $('#ledgerFilter', root).addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const qs = new URLSearchParams();
    ['from', 'to', 'product', 'worker', 'field'].forEach((key) => {
      const value = form[key].value.trim();
      if (value) qs.set(key, value);
    });
    location.hash = `#/ledger${qs.toString() ? `?${qs}` : ''}`;
  });

  state.cache.ledger = { list, filters, totalText };
}

function unitsText(units) {
  const parts = ['g', 'mL'].filter((u) => units && units[u]).map((u) => `${fmtWeight(units[u])} ${u}`);
  return parts.length ? parts.join(' ／ ') : '—';
}

/* ---------------------------------------------------------------- 出力 */
const COLUMNS = {
  master: [
    { label: '品名', value: 'product_name' },
    { label: '薬剤種類', value: 'chemical_type' },
    { label: '法規区分', value: 'hazard_type' },
    { label: '登録番号', value: 'registration_no' },
    { label: '購入者', value: 'purchaser' },
    { label: 'CAS No', value: 'cas_no' },
    { label: 'SDS入手', value: (r) => sdsText(r) },
    { label: '毒劇物区分', value: (r) => r.poison_category || r.poison_class || '' },
    { label: '消防法', value: 'fire_service_act' },
    { label: '特化則', value: 'special_rule' },
    { label: '有機則', value: 'organic_rule' },
    { label: 'PRTR種別', value: 'prtr_type' },
    { label: 'リスクアセスメント', value: 'risk_assessment' },
    { label: 'ロットID', value: 'lot_id' },
    { label: '成分／濃度', value: 'ingredient' },
    { label: '保管場所', value: 'storage_location' },
    { label: '保管容器', value: 'container_type' },
    { label: '入荷年月日', value: (r) => dateJP(r.arrival_date) },
    { label: '有効期限', value: (r) => dateJP(r.expiry_date) },
    { label: '入荷重量', value: 'initial_weight', type: 'number' },
    { label: '現在在庫量', value: 'current_weight', type: 'number' },
    { label: '状態', value: 'status' },
  ],
  usage: [
    { label: '使用年月日', value: (r) => dateJP(r.usage_date) },
    { label: 'ロットID', value: 'lot_id' },
    { label: '品名', value: 'product_name' },
    { label: '散布場所', value: 'field_name' },
    { label: '作業者', value: 'worker' },
    { label: '確認者', value: 'checker' },
    { label: '薬剤種類', value: 'chemical_type' },
    { label: '指定倍率', value: 'standard_dilution', type: 'number' },
    { label: '実使用倍率', value: 'actual_dilution', type: 'number' },
    { label: '散布液量(L)', value: 'spray_volume_l', type: 'number' },
    { label: '投入薬量', value: 'used_weight', type: 'number' },
    { label: '使用前在庫', value: 'stock_before', type: 'number' },
    { label: '使用後在庫', value: 'stock_after', type: 'number' },
  ],
  spray: [
    { label: '記録番号', value: 'record_no' },
    { label: '散布日', value: (r) => dateJP(r.spray_date) },
    { label: '散布場所', value: 'field_name' },
    { label: '対象作物', value: (r) => cropOf(r) },
    { label: '作業者', value: 'worker' },
    { label: '確認者', value: 'checker' },
    { label: '散布液総量(L)', value: 'total_spray_volume_l', type: 'number' },
    { label: '使用薬剤', value: 'product_names' },
    { label: '薬剤数', value: 'detail_count', type: 'number' },
    { label: '備考', value: 'remarks' },
  ],
  ledger: [
    { label: '使用日', value: (r) => dateJP(r.usage_date) },
    { label: '薬剤名', value: 'product_name' },
    { label: 'ロットID', value: 'lot_id' },
    { label: '使用量', value: 'used_weight', type: 'number' },
    { label: '倍率', value: 'actual_dilution', type: 'number' },
    { label: '散布場所', value: 'field_name' },
    { label: '作業者', value: 'worker' },
    { label: '確認者', value: 'checker' },
    { label: '薬剤種類', value: 'chemical_type' },
    { label: '使用回数', value: 'usage_count', type: 'number' },
  ],
};

const LABELS = { master: '農薬マスター', usage: '使用履歴', spray: '防除記録', ledger: '農薬使用台帳' };

async function collectFor(kind, filters) {
  if (kind === 'master') return db.fetchInventory({});
  if (kind === 'usage') return db.fetchUsage(filters);
  if (kind === 'spray') return db.fetchSprayRecords(filters);
  return db.fetchLedger(filters);
}



/* ================================================================
 * v1.7.6 自動補完：同一農薬名の薬剤種類が登録済みなら新規登録時に自動設定
 * ================================================================ */
let PRODUCT_TYPE_MAP = null;
let AUTO_TIMER = null;

async function productTypeMap() {
  if (PRODUCT_TYPE_MAP) return PRODUCT_TYPE_MAP;
  try {
    PRODUCT_TYPE_MAP = await db.fetchProductTypeMap();
  } catch (err) {
    console.warn('[autofill] 品名→種類の取得に失敗', err.message);
    PRODUCT_TYPE_MAP = new Map();
  }
  console.log('[autofill] 品名→種類', PRODUCT_TYPE_MAP.size, '件');
  return PRODUCT_TYPE_MAP;
}

async function autofillChemicalType(nameInput) {
  const form = nameInput.form;
  if (!form) return;
  const sel = form.querySelector('select[name="chemical_type"]');
  if (!sel) return;
  const name = String(nameInput.value || '').trim();
  if (!name) return;
  if (sel.value && sel.dataset.autofill !== '1') return;  // 手動選択は尊重
  const map = await productTypeMap();
  const hit = map.get(name)
    || [...map.entries()].find(([k]) => nameKey(k) === nameKey(name))?.[1];
  if (!hit) return;
  const hz = form.querySelector('select[name="hazard_type"]');
  if (hit.chemical_type && CHEMICAL_TYPES.includes(hit.chemical_type)
      && (!sel.value || sel.dataset.autofill === '1')) {
    sel.value = hit.chemical_type;
    sel.dataset.autofill = '1';
  }
  if (hz && hit.hazard_type && HAZARD_TYPES_ALL.includes(hit.hazard_type)
      && (!hz.value || hz.value === '未分類' || hz.dataset.autofill === '1')) {
    hz.value = hit.hazard_type;
    hz.dataset.autofill = '1';
  }
  console.log('[autofill] 自動設定', { name, chemical_type: hit.chemical_type, hazard_type: hit.hazard_type });
}

document.addEventListener('input', (e) => {
  const input = e.target.closest('input[name="product_name"]');
  if (!input) return;
  if (input.form && input.form.querySelector('select[name="chemical_type"]')) {
    clearTimeout(AUTO_TIMER);
    AUTO_TIMER = setTimeout(() => autofillChemicalType(input), 350);
  }
});

document.addEventListener('change', (e) => {
  const sel = e.target.closest('select[name="chemical_type"]');
  if (sel) { sel.dataset.autofill = '0'; return; }
  const input = e.target.closest('input[name="product_name"]');
  if (input) autofillChemicalType(input);
});

/* ================================================================
 * v1.7.6 薬剤種類管理（未分類の一括編集）
 * ================================================================ */
const CHEM_UI = { rows: [], showAll: false, query: '', dirty: new Map(), busy: false };

async function viewChemicalTypes(root, params, id) {
  root.innerHTML = '<div class="empty">読み込んでいます…</div>';
  let rows = [];
  let err = null;
  try {
    rows = await db.fetchInventory({});
  } catch (e) { err = e; }
  if (id !== state.renderId) return;

  const unset = (r) => !r.chemical_type || r.chemical_type === UNCLASSIFIED
    || !r.hazard_type || r.hazard_type === UNCLASSIFIED;
  const base = CHEM_UI.showAll ? rows : rows.filter(unset);
  const q = CHEM_UI.query.trim();
  const list = q ? base.filter((r) => String(r.product_name || '').includes(q)) : base;
  CHEM_UI.rows = list;
  CHEM_UI.dirty = new Map();

  const nChem = rows.filter((r) => !r.chemical_type || r.chemical_type === UNCLASSIFIED).length;
  const nHaz = rows.filter((r) => !r.hazard_type || r.hazard_type === UNCLASSIFIED).length;
  console.log('[chemical] 未設定', { chemical_type: nChem, hazard_type: nHaz, 表示: list.length });

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>分類未設定一覧</h2>
        <p class="count-line">${err ? '<b class="is-error">取得できませんでした</b>'
          : `表示 <b>${list.length}</b> 件 ／ 薬剤種類が未設定 <b>${nChem}</b> 件 ／ 法規区分が未設定 <b class="${nHaz ? 'is-error' : ''}">${nHaz}</b> 件`}</p>
      </div>
      <div class="spacer"></div>
      <button class="btn btn-sm btn-ghost" type="button" id="chemToggle">${CHEM_UI.showAll ? '未設定のみ表示' : '全件を表示'}</button>
      <button class="btn btn-primary" type="button" id="chemSave" disabled>まとめて保存</button>
    </div>

    ${err ? `<div class="card empty"><strong>一覧を取得できませんでした</strong>${esc(err.message)}</div>` : `
    <div class="card filter-bar">
      <label class="field"><span>品名で絞り込み</span><input id="chemQuery" value="${esc(CHEM_UI.query)}" placeholder="ディアナ"></label>
      <div class="filter-actions">
        <label class="chem-check"><input type="checkbox" id="chemAll"> 表示中をすべて選択</label>
      </div>
    </div>

    <div class="card table-card">
      <table class="data chem-table">
        <thead><tr>
          <th class="ta-c" style="width:40px"></th>
          <th>品名</th><th>ロットID</th>
          <th>薬剤種類（現在）</th><th>薬剤種類（変更後）</th>
          <th>法規区分（現在）</th><th>法規区分（変更後）</th>
        </tr></thead>
        <tbody>
          ${list.map((r) => `
            <tr data-row="${esc(r.id)}">
              <td class="ta-c"><input type="checkbox" class="chem-pick" data-id="${esc(r.id)}"></td>
              <td>${esc(r.product_name)}</td>
              <td class="mono">${esc(r.lot_id)}</td>
              <td>${r.chemical_type && r.chemical_type !== '未分類'
                ? `<span class="chip chem-chip">${esc(r.chemical_type)}</span>` : '<span class="chem-none">未分類</span>'}</td>
              <td>
                <select class="chem-select chem-sel-chem" data-id="${esc(r.id)}" data-before="${esc(r.chemical_type || '')}">
                  <option value="">— 変更しない —</option>
                  ${CHEMICAL_TYPES.map((t) => `<option value="${esc(t)}" ${r.chemical_type === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
                  ${CHEMICAL_TYPE_LEGACY.includes(r.chemical_type) ? `<option value="${esc(r.chemical_type)}" selected>${esc(r.chemical_type)}（旧）</option>` : ''}
                </select>
              </td>
              <td>${r.hazard_type && r.hazard_type !== '未分類'
                ? `<span class="chip hazard-chip">${esc(r.hazard_type)}</span>` : '<span class="chem-none">未分類</span>'}</td>
              <td>
                <select class="chem-select chem-sel-haz" data-id="${esc(r.id)}" data-before="${esc(r.hazard_type || '')}">
                  <option value="">— 変更しない —</option>
                  ${HAZARD_TYPES.map((t) => `<option value="${esc(t)}" ${r.hazard_type === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
                </select>
              </td>
            </tr>`).join('') || '<tr><td colspan="7" class="empty">未設定の農薬はありません。</td></tr>'}
        </tbody>
      </table>
    </div>
    <p class="hint">変更した項目だけを保存します。更新するのは <b>chemical_type と hazard_type</b> だけで、在庫量・状態・使用履歴・防除記録には触れません。</p>`}
  `;
  if (err) return;

  const $r = root;
  $r.querySelector('#chemQuery').addEventListener('change', (e) => { CHEM_UI.query = e.target.value; route(); });
  $r.querySelector('#chemToggle').addEventListener('click', () => { CHEM_UI.showAll = !CHEM_UI.showAll; route(); });
  $r.querySelector('#chemAll').addEventListener('change', (e) => {
    $r.querySelectorAll('.chem-pick').forEach((c) => { c.checked = e.target.checked; });
  });

  const markDirty = (id, field, value, before) => {
    const cur = CHEM_UI.dirty.get(id) || {};
    if (!value || typeKey(value) === typeKey(before)) delete cur[field];
    else cur[field] = value;
    if (Object.keys(cur).length) CHEM_UI.dirty.set(id, cur); else CHEM_UI.dirty.delete(id);
    const n = CHEM_UI.dirty.size;
    const btn = $r.querySelector('#chemSave');
    btn.disabled = n === 0;
    btn.textContent = n ? `まとめて保存（${n}件）` : 'まとめて保存';
  };
  $r.querySelectorAll('.chem-sel-chem').forEach((sel) => sel.addEventListener('change', () => {
    markDirty(sel.dataset.id, 'chemical_type', sel.value, sel.dataset.before || '');
  }));
  $r.querySelectorAll('.chem-sel-haz').forEach((sel) => sel.addEventListener('change', () => {
    markDirty(sel.dataset.id, 'hazard_type', sel.value, sel.dataset.before || '');
  }));
  $r.querySelector('#chemSave').addEventListener('click', () => saveChemicalTypes());
}

async function saveChemicalTypes() {
  if (CHEM_UI.busy || !CHEM_UI.dirty.size) return;
  CHEM_UI.busy = true;
  const btn = document.getElementById('chemSave');
  const pairs = [...CHEM_UI.dirty.entries()].map(([id, v]) => ({ id, ...v }));
  if (btn) { btn.disabled = true; btn.textContent = `保存中… 0/${pairs.length}`; }
  console.log('[chemical] BEFORE 一括保存', pairs);
  try {
    const res = await db.updateChemicalTypesBulk(pairs, (done, total) => {
      if (btn) btn.textContent = `保存中… ${done}/${total}`;
    });
    console.log('[chemical] AFTER 一括保存', { ok: res.done.length, failed: res.failed.length });
    toast(res.failed.length
      ? `${res.done.length}件を保存、${res.failed.length}件が失敗（${res.failed[0].error}）`
      : `${res.done.length}件を保存しました。`, res.failed.length ? 'err' : 'ok');
    CHEM_UI.busy = false;
    route();
  } catch (err) {
    CHEM_UI.busy = false;
    if (btn) { btn.disabled = false; btn.textContent = 'まとめて保存'; }
    toast(err.message, 'err');
  }
}

async function viewExport(root, params, id) {
  const period = { from: params.from || monthStart(), to: params.to || todayISO() };
  if (id !== state.renderId) return;

  const cards = [
    ['master', '品名・ロット・在庫・状態の一覧', false],
    ['usage', 'いつ・誰が・どこで・どれだけ使ったか', true],
    ['spray', '防除記録（記録番号・散布内容）', true],
    ['ledger', '期間で集計した使用台帳', true],
  ];

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>CSV・帳票出力</h2>
        <p>CSV は Excel でそのまま開けます。Excel は複数シート、PDF は印刷ダイアログから「PDF に保存」を選びます。</p>
      </div>
    </div>

    <form class="card filter-bar" id="exportPeriod">
      <label class="field"><span>期間（開始）</span><input type="date" name="from" value="${esc(period.from)}"></label>
      <label class="field"><span>期間（終了）</span><input type="date" name="to" value="${esc(period.to)}"></label>
      <div class="filter-actions"><button class="btn btn-sm" type="submit">期間を反映</button></div>
      <p class="hint" style="flex-basis:100%;margin:0">期間は「使用履歴」「防除記録」「農薬使用台帳」に適用されます（農薬マスターは全件）。</p>
    </form>

    <div class="export-grid">
      ${cards.map(([kind, description, hasPeriod]) => `
        <section class="card export-card">
          <h3>${LABELS[kind]}</h3>
          <p>${description}${hasPeriod ? `<span class="sub-mono">${dateJP(period.from)} 〜 ${dateJP(period.to)}</span>` : ''}</p>
          <div class="export-actions">
            <button class="btn btn-sm" type="button" data-export="csv" data-kind="${kind}">CSV</button>
            <button class="btn btn-sm" type="button" data-export="excel" data-kind="${kind}">Excel</button>
            <button class="btn btn-sm btn-primary" type="button" data-export="pdf" data-kind="${kind}">PDF</button>
          </div>
        </section>`).join('')}
    </div>

    <section class="card">
      <div class="card-head"><h3>一括出力（Excel 1ファイル）</h3><span class="hint">4シート</span></div>
      <p class="hint" style="margin-top:0">農薬マスター・使用履歴・防除記録・使用台帳を1つの Excel にまとめます。</p>
      <button class="btn btn-primary" type="button" data-export="excel-all" data-kind="all">まとめて Excel 出力</button>
    </section>

    <section class="card">
      <div class="card-head"><h3>PDF 出力の使い方</h3></div>
      <ol class="steps">
        <li>「PDF」ボタンを押すと印刷用のページが開きます。</li>
        <li>印刷先で「PDF に保存」を選び、保存します（A4 横向き推奨）。</li>
        <li>防除記録は「防除用薬剤希釈倍率計算記録書」のレイアウトで出力されます。</li>
      </ol>
    </section>
  `;

  const periodForm = $('#exportPeriod', root);
  periodForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const qs = new URLSearchParams({ from: periodForm.from.value, to: periodForm.to.value });
    location.hash = `#/export?${qs}`;
  });
  state.cache.exportPeriod = period;
}

/* ---------------------------------------------------------------- Excel 一括取込 */
const imp = { mod: null, parsed: null, busy: false };

async function openImport() {
  openModal('Excel一括取込', `
    <ol class="imp-steps" id="impSteps">
      <li class="is-on"><b>1</b>ファイル選択</li>
      <li><b>2</b>プレビュー</li>
      <li><b>3</b>登録結果</li>
    </ol>
    <div id="impBody"><div class="empty">読み込んでいます…</div></div>
  `, { wide: true });

  if (!imp.mod) {
    try {
      imp.mod = await import('./excel.js');
    } catch (err) {
      $('#impBody').innerHTML = `<div class="card empty"><strong>取込機能を読み込めませんでした</strong>${esc(err.message)}</div>`;
      return;
    }
  }
  renderImportPick();
}

function impStep(n) {
  $$('#impSteps li').forEach((li, i) => {
    li.classList.toggle('is-on', i === n - 1);
    li.classList.toggle('is-done', i < n - 1);
  });
}

function renderImportPick() {
  impStep(1);
  $('#impBody').innerHTML = `
    <div class="drop" id="impDrop">
      <strong>Excel ファイル（.xlsx / .xls）を選択</strong>
      <p>シート「<b>農薬リスト</b>」の<b>5行目</b>から読み込みます。ここへのドラッグ＆ドロップも使えます。<br><span class="imp-hint">.xlsx / .xls ・ 20MBまで ・ プレビューは先頭200行</span></p>
      <div class="drop-actions">
        <button class="btn btn-sm btn-primary" type="button" id="impPick">ファイルを選択</button>
        <button class="btn btn-sm btn-ghost" type="button" id="impTpl">テンプレートを保存</button>
      </div>
      <input type="file" id="impFile" accept=".xlsx,.xls" hidden>
    </div>
    <ul class="imp-legend">
      <li><span>農薬名</span><b>必須</b></li>
      <li><span>有効成分</span>任意</li>
      <li><span>所在①②③</span>連結して保管場所へ</li>
      <li><span>単位</span>保管容器へ</li>
      <li><span>購入年月日</span><b>必須</b></li>
      <li><span>有効期限</span><b>必須</b></li>
      <li><span>購入時重量</span><b>必須</b></li>
      <li><span>棚卸時重量</span>空欄なら購入時重量</li>
    </ul>
    <p class="form-error" id="impError" hidden></p>
  `;

  const drop = $('#impDrop');
  const input = $('#impFile');
  $('#impPick').addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (file) handleImportFile(file);
  });
  ['dragenter', 'dragover'].forEach((type) => drop.addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.add('is-over');
  }));
  ['dragleave', 'dragend'].forEach((type) => drop.addEventListener(type, () => drop.classList.remove('is-over')));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('is-over');
    const file = event.dataTransfer?.files?.[0];
    if (file) handleImportFile(file);
  });
  $('#impTpl').addEventListener('click', async () => {
    try {
      const XLSX = await imp.mod.loadXlsx();
      const bytes = imp.mod.buildTemplate(XLSX);
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = '農薬取込テンプレート.xlsx';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function handleImportFile(file) {
  if (imp.busy) return;
  const showError = (message) => {
    const el = $('#impError');
    if (el) { el.textContent = message; el.hidden = false; } else { toast(message, 'err'); }
  };
  if (!/\.(xlsx|xls)$/i.test(file.name)) { showError('Excel ファイル（.xlsx / .xls）を選択してください。'); return; }
  if (file.size > 20 * 1024 * 1024) { showError('ファイルサイズが20MBを超えています。'); return; }

  const xls = imp.mod;
  impStep(2);
  $('#impBody').innerHTML = '<div class="empty">シートを読み込んでいます…</div>';
  try {
    const parsed = await xls.parseFile(file);
    if (!parsed.totalRows) throw new Error(`シート「${parsed.sheetName}」の5行目以降にデータがありません。`);
    const dates = xls.arrivalDates(parsed.records);
    const seqMap = dates.length ? await db.fetchLotSeqMap(dates) : {};
    xls.applyLotIds(parsed.records, seqMap);
    imp.parsed = parsed;
    renderImportPreview();
  } catch (err) {
    renderImportPick();
    showError(err.message);
  }
}

function renderImportPreview() {
  impStep(2);
  const parsed = imp.parsed;
  const shown = parsed.records.slice(0, 200);
  const hidden = parsed.records.length - shown.length;

  const body = shown.map((record) => {
    const d = record.data;
    const verdict = record.valid
      ? `<span class="chip" data-s="${record.status}">${record.status}</span>`
      : '<span class="imp-badge">スキップ</span>';
    const why = record.errors.join(' / ');
    const note = record.warnings.map((w) => `※${w}`).join(' / ');
    return `
      <tr class="${record.valid ? '' : 'imp-row-err'}">
        <td data-label="行" class="num">${record.rowNo}</td>
        <td data-label="農薬名">${esc(d.product_name) || '<span class="muted">—</span>'}</td>
        <td data-label="所在">${esc(d.storage_location) || '<span class="muted">—</span>'}</td>
        <td data-label="単位">${esc(d.container_type) || '<span class="muted">—</span>'}</td>
        <td data-label="購入年月日" class="mono">${d.arrival_date || '—'}</td>
        <td data-label="有効期限" class="mono">${d.expiry_date || '—'}</td>
        <td data-label="購入時" class="num">${d.initial_weight === null ? '—' : num(d.initial_weight)}</td>
        <td data-label="棚卸時" class="num">${d.current_weight === null ? '—' : num(d.current_weight)}</td>
        <td data-label="ロットID" class="mono">${record.lot_id || '—'}</td>
        <td data-label="判定">${verdict}${why ? `<span class="imp-why">${esc(why)}</span>` : ''}${note ? `<span class="imp-warn">${esc(note)}</span>` : ''}</td>
      </tr>`;
  }).join('');

  $('#impBody').innerHTML = `
    <div class="imp-sum">
      <div><span>ファイル</span><strong style="font-size:11.5px">${esc(parsed.fileName || '')}</strong></div>
      <div><span>シート</span><strong style="font-size:12.5px">${esc(parsed.sheetName)}</strong></div>
      <div><span>読込行</span><strong>${parsed.totalRows}<em>行</em></strong></div>
      <div><span>登録対象</span><strong>${parsed.validCount}<em>件</em></strong></div>
      <div><span>スキップ</span><strong style="color:${parsed.errorCount ? 'var(--red)' : 'var(--ink-3)'}">${parsed.errorCount}<em>行</em></strong></div>
    </div>
    <div class="imp-scroll">
      <table class="data imp-table">
        <thead><tr><th>行</th><th>農薬名</th><th>所在</th><th>単位</th><th>購入年月日</th><th>有効期限</th><th>購入時</th><th>棚卸時</th><th>ロットID</th><th>判定</th></tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>
    ${hidden > 0 ? `<p class="imp-note">プレビューは先頭200行まで表示しています（残り ${hidden} 行も取り込み対象です）。</p>` : ''}
    <p class="imp-note">
      ${parsed.errorCount ? `エラー ${parsed.errorCount} 行はスキップします（赤い行）。` : 'すべての行を登録できます。'}
      ロットIDは入荷日ごとに <b>YYYYMMDD-001</b> の連番で採番します（既存分があれば続きの番号）。
      状態は棚卸時重量が0より大きければ「未使用」、0なら「使用済」で登録します。
    </p>
    <p class="form-error" id="impError2" hidden></p>
    <div class="form-actions">
      <button class="btn btn-primary" type="button" id="impRun" ${parsed.validCount ? '' : 'disabled'}>${parsed.validCount}件を登録する</button>
      <button class="btn btn-ghost" type="button" id="impBack">別のファイルを選ぶ</button>
    </div>
  `;

  $('#impBack').addEventListener('click', () => { imp.parsed = null; renderImportPick(); });
  $('#impRun').addEventListener('click', runImport);
}

async function runImport() {
  if (imp.busy) return;
  const payload = imp.mod.toPayload(imp.parsed.records);
  if (!payload.length) return;
  imp.busy = true;
  const button = $('#impRun');
  button.disabled = true;
  button.textContent = '登録しています…';
  const errEl = $('#impError2');
  if (errEl) errEl.hidden = true;
  try {
    try { await autoBackup('register'); } catch (e) { console.warn('[import] 事前バックアップを取得できませんでした', e); }
    const result = await db.upsertPesticidesBulk(payload);
    if (result.inserted.length || result.updated.length) autoBackup('register');
    imp.busy = false;
    renderImportResult(result);
  } catch (err) {
    imp.busy = false;
    button.disabled = false;
    button.textContent = `${payload.length}件を登録する`;
    if (errEl) { errEl.textContent = err.message; errEl.hidden = false; } else { toast(err.message, 'err'); }
  }
}

function renderImportResult(result) {
  impStep(3);
  const parsed = imp.parsed;
  const skipped = parsed ? parsed.records.filter((r) => !r.valid) : [];
  const reasons = [
    ...skipped.map((r) => ({ rowNo: r.rowNo, name: r.data.product_name, lot: '—', why: r.errors.join(' / ') })),
    ...result.failed.map((f) => ({ rowNo: '—', name: f.row.product_name, lot: f.row.lot_id || '—', why: f.message })),
  ];
  const errCount = reasons.length;
  $('#impBody').innerHTML = `
    <div class="imp-sum imp-sum5">
      <div><span>新規登録</span><strong style="color:var(--pine)">${result.inserted.length}<em>件</em></strong></div>
      <div><span>更新</span><strong>${result.updated.length}<em>件</em></strong></div>
      <div><span>在庫量更新</span><strong>${result.weightUpdated}<em>件</em></strong></div>
      <div><span>単位更新</span><strong>${result.unitUpdated}<em>件</em></strong></div>
      <div><span>エラー</span><strong style="color:${errCount ? 'var(--red)' : 'var(--ink-3)'}">${errCount}<em>件</em></strong></div>
    </div>
    <p class="imp-note">${result.inserted.length}件を新規登録し、${result.updated.length}件を更新しました（在庫量 ${result.weightUpdated}件 / 単位 ${result.unitUpdated}件${result.unchanged ? ` / 変更なし ${result.unchanged}件` : ''}）。</p>
    ${reasons.length ? `
      <div class="imp-scroll" style="margin-top:14px">
        <table class="data imp-table">
          <thead><tr><th>行</th><th>農薬名</th><th>ロットID</th><th>理由</th></tr></thead>
          <tbody>
            ${reasons.map((r) => `
              <tr class="imp-row-err">
                <td data-label="行" class="num">${r.rowNo}</td>
                <td data-label="農薬名">${esc(r.name) || '—'}</td>
                <td data-label="ロットID" class="mono">${esc(r.lot) || '—'}</td>
                <td data-label="理由" class="imp-why">${esc(r.why)}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>` : ''}
    <div class="form-actions">
      <a class="btn btn-primary" href="#/inventory">農薬一覧で確認する</a>
      <button class="btn btn-ghost" type="button" id="impAgain">続けて取り込む</button>
      <button class="btn btn-ghost" type="button" data-close>閉じる</button>
    </div>`;
  const again = $('#impAgain');
  if (again) again.addEventListener('click', () => { imp.parsed = null; renderImportPick(); });
}


/* ---------------------------------------------------------------- バックアップ管理 */
const KIND_LABEL = {
  auto: '操作時', daily: '日次', monthly: '月次', manual: '手動', pre_update: '更新前',
};
const ACTION_LABEL = { CREATE: '作成', DELETE: '削除', RESTORE: '復元', VERIFY: '検証', ROLLBACK: 'ロールバック' };

async function viewAdmin(root, params, id) {
  const [status, list, local, audits] = await Promise.all([
    backup.status().catch(() => null),
    backup.history(100).catch(() => []),
    Promise.resolve(backup.localBackups()),
    backup.auditLog(25).catch(() => []),
  ]);
  if (id !== state.renderId) return;

  if (!status) {
    root.innerHTML = '<div class="card empty"><strong>バックアップ情報を取得できませんでした</strong>管理者権限とデータベースの状態を確認してください。</div>';
    return;
  }

  const isAdmin = status.is_admin === true;
  const pw = await db.adminPasswordStatus().catch(() => null);

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>バックアップ・復旧</h2>
        <p>操作時・日次・月次に自動で作成します（最新100世代／月次は無期限）。復元は管理者のみ実行できます。</p>
      </div>
      <div class="spacer"></div>
      <button class="btn btn-primary" type="button" data-bk="now">バックアップ作成（JSON＋Excel）</button>
    </div>

    ${isAdmin ? '' : `<div class="notice">このアカウントは閲覧のみです。復元・更新保護の操作は管理者（role=admin）でログインしてください。</div>`}

    <section class="bk-cards">
      <div class="bk-card"><span>最終バックアップ</span><b>${fmtDateTime(status.last_backup_at)}</b><em>${esc(status.last_backup_name || '—')}</em></div>
      <div class="bk-card"><span>バックアップ件数</span><b>${status.backup_count}<em>件</em></b><em>月次 ${status.monthly_count} 件（無期限）</em></div>
      <div class="bk-card"><span>最終復元</span><b>${fmtDateTime(status.last_restore_at)}</b><em>${status.last_restore_at ? '復元を実行済み' : '復元履歴なし'}</em></div>
      <div class="bk-card"><span>バックアップ容量</span><b>${fmtBytes(status.total_size_bytes)}</b><em>自動削除 ${status.deleted_count} 件</em></div>
    </section>

    <section class="card">
      <div class="card-head"><h3>障害時の復旧</h3><span class="hint">目標復旧時間 5分以内</span></div>
      <div class="bk-actions">
        <button class="btn" type="button" data-bk="prevday" ${isAdmin ? '' : 'disabled'}>前日のバックアップへ復元</button>
        <button class="btn" type="button" data-bk="json-file" ${isAdmin ? '' : 'disabled'}>JSONファイルから復元</button>
        <input type="file" id="bkFile" accept=".json,application/json" hidden>
        <span class="hint">復元すると使用履歴・在庫・防除記録の集計が自動で再計算されます。</span>
      </div>
    </section>

    <section class="card">
      <div class="card-head"><h3>管理者設定</h3><span class="hint">システム設定へ移動</span></div>
      <p class="hint">管理者パスワードの設定・変更と削除監査ログは <a href="#/settings">システム設定 → 管理者設定</a> で行います。</p>
    </section>

    <section class="card">
      <div class="card-head"><h3>システム更新の保護</h3><span class="hint">更新前バックアップ → 件数検証 → 不一致なら自動ロールバック</span></div>
      <div class="bk-update">
        <label class="field"><span>更新後のバージョン</span><input id="bkVersion" value="1.7.6" style="max-width:160px"></label>
        <button class="btn" type="button" data-bk="pre-update" ${isAdmin ? '' : 'disabled'}>更新前バックアップを取得</button>
        <button class="btn" type="button" data-bk="verify-update" ${isAdmin ? '' : 'disabled'}>更新後の件数を検証</button>
      </div>
      <p class="hint" id="bkUpdateNote">${esc(status.last_pre_update_at ? `前回の更新前バックアップ：${fmtDateTime(status.last_pre_update_at)}` : '更新前バックアップはまだありません。')}</p>
    </section>

    <section class="card table-card">
      <div class="card-head"><h3>バックアップ履歴</h3><span class="hint">${list.length} 件</span></div>
      ${list.length ? `
        <div class="table-wrap">
          <table class="data">
            <thead><tr><th>バックアップ名</th><th>種別</th><th>作成日時</th><th class="ta-r">農薬</th><th class="ta-r">使用履歴</th><th class="ta-r">防除記録</th><th class="ta-r">容量</th><th>操作</th></tr></thead>
            <tbody>
              ${list.map((b) => `
                <tr>
                  <td data-label="バックアップ名" class="mono">${esc(b.backup_name)}${b.trigger_type ? `<span class="sub-mono">${esc(b.trigger_type)}</span>` : ''}</td>
                  <td data-label="種別"><span class="bk-kind" data-k="${esc(b.kind)}">${KIND_LABEL[b.kind] || b.kind}</span></td>
                  <td data-label="作成日時" class="mono">${fmtDateTime(b.created_at)}</td>
                  <td data-label="農薬" class="num">${b.master_count}</td>
                  <td data-label="使用履歴" class="num">${b.usage_count}</td>
                  <td data-label="防除記録" class="num">${b.spray_count}</td>
                  <td data-label="容量" class="num">${fmtBytes(b.size_bytes)}</td>
                  <td data-label="操作" class="bk-row-actions">
                    <button class="btn btn-xs" type="button" data-bk="download" data-id="${esc(b.id)}">JSON</button>
                    <button class="btn btn-xs" type="button" data-bk="excel" data-id="${esc(b.id)}">Excel</button>
                    <button class="btn btn-xs btn-ghost" type="button" data-bk="restore" data-id="${esc(b.id)}" data-name="${esc(b.backup_name)}" ${isAdmin ? '' : 'disabled'}>復元</button>
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>` : '<div class="empty">バックアップはまだありません。「バックアップ作成」から1件作成してください。</div>'}
    </section>

    <div class="grid-2">
      <section class="card">
        <div class="card-head"><h3>ローカルバックアップ</h3><span class="hint">このブラウザに保存（${local.length}件）</span></div>
        ${local.length ? `
          <table class="data compact">
            <thead><tr><th>名前</th><th>作成日時</th><th class="ta-r">農薬</th><th>操作</th></tr></thead>
            <tbody>
              ${local.map((m) => `
                <tr>
                  <td class="mono">${esc(m.name)}</td>
                  <td class="mono">${fmtDateTime(m.created_at)}</td>
                  <td class="num">${(m.counts && m.counts.pesticide_master) || 0}</td>
                  <td><button class="btn btn-xs btn-ghost" type="button" data-bk="local-restore" data-name="${esc(m.name)}" ${isAdmin ? '' : 'disabled'}>復元</button></td>
                </tr>`).join('')}
            </tbody>
          </table>` : '<div class="empty">このブラウザには控えがありません。</div>'}
      </section>

      <section class="card">
        <div class="card-head"><h3>バックアップ監査ログ</h3><span class="hint">直近25件</span></div>
        ${audits.length ? `
          <table class="data compact">
            <thead><tr><th>日時</th><th>操作</th><th>実施者</th><th>IP</th></tr></thead>
            <tbody>
              ${audits.map((a) => `
                <tr>
                  <td class="mono">${fmtDateTime(a.at)}<span class="sub-mono">${esc(a.backup_name || '')}</span></td>
                  <td><span class="bk-action" data-a="${esc(a.action)}">${ACTION_LABEL[a.action] || a.action}</span></td>
                  <td>${esc(a.performed_email || '—')}</td>
                  <td class="mono">${esc(a.performed_ip || '—')}</td>
                </tr>`).join('')}
            </tbody>
          </table>` : '<div class="empty">監査ログはありません。</div>'}
      </section>
    </div>
  `;

  const fileInput = $('#bkFile', root);
  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (file) restoreFromFile(file);
    });
  }
}

/** 復元前の件数比較 → 確認 → 実行 */
async function confirmRestore({ payload, source, name }) {
  if (!payload) { toast('バックアップの内容を取得できませんでした。', 'err'); return; }

  let compared;
  try {
    compared = await backup.compare(payload);
  } catch (err) {
    toast(err.message, 'err');
    return;
  }

  const rows = compared.rows.map((row) => `
    <tr>
      <td>${COUNT_LABEL[row.key] || row.key}</td>
      <td class="num">${row.current} 件</td>
      <td class="num">${row.target} 件</td>
      <td class="num ${row.current === row.target ? '' : 'bk-diff'}">${row.current === row.target ? '±0' : `${row.target - row.current > 0 ? '+' : ''}${row.target - row.current}`}</td>
    </tr>`).join('');

  openModal('復元の確認', `
    <p class="hint" style="margin-top:0">復元元：<b>${esc(name || source)}</b></p>
    <table class="data compact bk-compare">
      <thead><tr><th>データ</th><th class="ta-r">現在</th><th class="ta-r">バックアップ</th><th class="ta-r">差</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="bk-warn">復元すると、現在のデータはバックアップ時点に置き換わります（利用者は追加のみ反映）。</p>
    <div class="form-actions">
      <button class="btn btn-primary" type="button" id="bkDoRestore">復元しますか？</button>
      <button class="btn btn-ghost" type="button" data-close>中止</button>
    </div>
  `);

  const run = $('#bkDoRestore');
  run.addEventListener('click', async () => {
    run.disabled = true;
    run.textContent = '復元しています…';
    try {
      const result = source === 'supabase'
        ? await backup.restoreFromId(payload.__id)
        : await backup.restoreFromPayload(payload, source);
      closeModal();
      toast(`復元しました（農薬 ${result.counts_after.pesticide_master} 件／使用履歴 ${result.counts_after.pesticide_usage} 件）。`);
      route();
    } catch (err) {
      run.disabled = false;
      run.textContent = '復元しますか？';
      toast(err.message, 'err');
    }
  });
}

async function restoreFromFile(file) {
  try {
    const text = await file.text();
    const payload = JSON.parse(text);
    await confirmRestore({ payload, source: `json:${file.name}`, name: file.name });
  } catch (err) {
    toast(`JSONを読み込めませんでした：${err.message}`, 'err');
  }
}

document.addEventListener('click', async (event) => {
  const trigger = event.target.closest('[data-bk]');
  if (!trigger) return;
  const action = trigger.dataset.bk;

  if (action === 'json-file') {
    const input = $('#bkFile');
    if (input) input.click();
    return;
  }

  trigger.disabled = true;
  try {
    if (action === 'now') {
      const result = await backup.create('manual', 'manual', 'ワンクリックバックアップ');
      const payload = await backup.getPayload(result.id);
      backup.downloadJson(payload, result.name);
      await backup.downloadBackupExcel(payload, result.name.replace(/\.json$/, '.xlsx'));
      toast(`バックアップを作成しました（${result.name}／農薬 ${result.counts.pesticide_master} 件）。`);
      route();
    } else if (action === 'prevday') {
      const result = await backup.restorePreviousDay();
      toast(`前日のバックアップへ復元しました（農薬 ${result.counts_after.pesticide_master} 件）。`);
      route();
    } else if (action === 'download' || action === 'excel') {
      const payload = await backup.getPayload(trigger.dataset.id);
      if (!payload) throw new Error('バックアップを取得できませんでした。');
      if (action === 'download') {
        await backup.downloadBackupJson(trigger.dataset.id);
      } else {
        const { data } = await db.supabase.from('backup_history').select('backup_name').eq('id', trigger.dataset.id).single();
        await backup.downloadBackupExcel(payload, (data?.backup_name || 'backup').replace(/\.json$/, '.xlsx'));
      }
    } else if (action === 'restore') {
      const id = trigger.dataset.id;
      const { data } = await db.supabase.from('backup_history').select('payload').eq('id', id).single();
      await confirmRestore({ payload: { ...data.payload, __id: id }, source: 'supabase', name: trigger.dataset.name });
    } else if (action === 'local-restore') {
      const payload = backup.localBackupPayload(trigger.dataset.name);
      await confirmRestore({ payload, source: 'local', name: trigger.dataset.name });
    } else if (action === 'pre-update') {
      const version = $('#bkVersion')?.value.trim() || '1.7.6';
      const result = await backup.beginUpdate(version, `v${version} への更新前バックアップ`);
      toast(`更新前バックアップを取得しました（${result.name}）。更新後に件数検証を実行してください。`);
      route();
    } else if (action === 'verify-update') {
      const list = await backup.history(20);
      const pre = list.find((b) => b.kind === 'pre_update');
      if (!pre) throw new Error('更新前バックアップがありません。先に取得してください。');
      const result = await backup.verifyUpdate(pre.id);
      if (result.ok) {
        toast('件数検証OK（農薬・使用履歴・防除記録が一致）。');
      } else {
        toast('件数不一致を検出したため、更新前バックアップへ自動ロールバックしました。', 'err');
      }
      route();
    }
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    trigger.disabled = false;
  }
});

/* ---------------------------------------------------------------- バージョン表示（v1.8.5） */
/** 左上のバージョンを app_settings.system.version と同期する */
async function syncVersionLabel() {
  const set = (v) => {
    ['#appVersion', '#authVersion'].forEach((sel) => {
      const el = $(sel);
      if (el) el.textContent = `v${v}`;
    });
  };
  set(APP_VERSION); // まずはコードの版で表示（読み込み失敗時のフォールバック）
  try {
    const info = await db.fetchSystemVersion();
    if (!info.stored) {
      await db.updateSystemVersion(APP_VERSION);
      console.log('[version] system.version を', APP_VERSION, 'で登録しました');
    } else if (info.stored !== APP_VERSION) {
      await db.updateSystemVersion(APP_VERSION);
      console.log('[version] system.version を', info.stored, '→', APP_VERSION, 'へ更新しました');
    }
    set(APP_VERSION);
  } catch (err) {
    console.warn('[version] app_settings を読めませんでした:', err.message);
  }
}
syncVersionLabel();

/* ---------------------------------------------------------------- 操作（委譲） */
document.addEventListener('click', async (event) => {
  const importBtn = event.target.closest('[data-action="import"]');
  if (importBtn) { event.preventDefault(); openImport(); return; }

  const sprayDetail = event.target.closest('[data-spray-detail]');
  if (sprayDetail) { openSpray(sprayDetail.dataset.sprayDetail); return; }

  const sprayDetailNo = event.target.closest('[data-spray-detail-by-no]');
  if (sprayDetailNo) { openSprayByRecordNo(sprayDetailNo.dataset.sprayDetailByNo); return; }

  const usageOpen = event.target.closest('[data-usage-open]');
  if (usageOpen) { openUsage(usageOpen.dataset.usageOpen); return; }

  const lotRow = event.target.closest('[data-open-lot]');
  if (lotRow) { openLot(lotRow.dataset.openLot); return; }

  const sprayRow = event.target.closest('[data-open-spray]');
  if (sprayRow) { openSpray(sprayRow.dataset.openSpray); return; }

  const usageRow = event.target.closest('[data-open-usage]');
  if (usageRow) { openUsage(usageRow.dataset.openUsage); return; }

  const productOpen = event.target.closest('[data-product-open]');
  if (productOpen) { event.preventDefault(); openProduct(productOpen.dataset.productOpen); return; }

  const ledgerSpray = event.target.closest('[data-ledger-spray]');
  if (ledgerSpray) { openSprayByRecordNo(ledgerSpray.dataset.ledgerSpray); return; }

  if (event.target.closest('#modal [href^="#/"], [data-close]')) closeModal();

  const retire = event.target.closest('[data-action="retire-lot"]');
  if (retire) {
    if (!confirm('このロットを「廃棄」にします。よろしいですか？')) return;
    try {
      await backup.create('delete_before', 'auto', '農薬マスターの状態変更前');
      await db.setLotStatus(retire.dataset.id, '廃棄');
      toast('廃棄にしました。');
      closeModal();
      route();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  const printBtn = event.target.closest('[data-action="print-sheet"]');
  if (printBtn) {
    await printSpraySheetById(printBtn.dataset.id);
    return;
  }

  const printNoBtn = event.target.closest('[data-action="print-sheet-no"]');
  if (printNoBtn) {
    await printSpraySheetByRecordNo(printNoBtn.dataset.no);
    return;
  }

  const deleteSpray = event.target.closest('[data-action="delete-spray"]');
  if (deleteSpray) {
    if (!confirm(`防除記録 ${deleteSpray.dataset.no} を削除します。使用履歴も削除され、在庫は元に戻ります。よろしいですか？`)) return;
    try {
      await backup.create('delete_before', 'auto', '防除記録の削除前');
      await db.deleteSprayRecord(deleteSpray.dataset.id);
      toast('防除記録を削除しました。在庫を再計算しました。');
      closeModal();
      route();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  const deleteUsage = event.target.closest('[data-action="delete-usage"]');
  if (deleteUsage) {
    if (!confirm('この使用履歴を削除します。在庫は元に戻ります。よろしいですか？')) return;
    try {
      await backup.create('delete_before', 'auto', '使用履歴の削除前');
      await db.deleteUsage(deleteUsage.dataset.id);
      toast('使用履歴を削除しました。');
      closeModal();
      route();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  const exportBtn = event.target.closest('[data-export]');
  if (exportBtn) {
    const kind = exportBtn.dataset.kind;
    const mode = exportBtn.dataset.export;
    const period = state.cache.exportPeriod || { from: monthStart(), to: todayISO() };
    const filters = { from: period.from, to: period.to };
    exportBtn.disabled = true;
    try {
      if (mode === 'excel-all') {
        const [master, usage, spray, ledger] = await Promise.all([
          collectFor('master', filters), collectFor('usage', filters),
          collectFor('spray', filters), collectFor('ledger', filters),
        ]);
        await downloadExcel(`農薬在庫管理_${stamp()}.xlsx`, [
          { name: '農薬マスター', columns: COLUMNS.master, rows: master },
          { name: '使用履歴', columns: COLUMNS.usage, rows: usage },
          { name: '防除記録', columns: COLUMNS.spray, rows: spray },
          { name: '農薬使用台帳', columns: COLUMNS.ledger, rows: ledger },
        ]);
        toast('Excel（4シート）を出力しました。');
        return;
      }

      const rows = await collectFor(kind, filters);
      if (!rows.length) { toast('出力するデータがありません。', 'err'); return; }
      const columns = COLUMNS[kind];
      const label = LABELS[kind];

      if (mode === 'csv') {
        downloadCsv(`${label}_${stamp()}.csv`, columns, rows);
        toast(`${label}のCSVを出力しました。`);
      } else if (mode === 'excel') {
        await downloadExcel(`${label}_${stamp()}.xlsx`, [{ name: label, columns, rows }]);
        toast(`${label}のExcelを出力しました。`);
      } else {
        printDocument({
          title: label,
          subtitle: `全 ${rows.length} 件`,
          meta: kind === 'master' ? [['出力日', dateJP(todayISO())]] : [['対象期間', `${dateJP(filters.from)} 〜 ${dateJP(filters.to)}`], ['件数', `${rows.length} 件`]],
          columns, rows, landscape: true,
        });
      }
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      exportBtn.disabled = false;
    }
    return;
  }

  const ledgerAction = event.target.closest('[data-action^="ledger-"]');
  if (ledgerAction) {
    const cache = state.cache.ledger;
    if (!cache || !cache.list.length) { toast('出力するデータがありません。', 'err'); return; }
    const mode = ledgerAction.dataset.action.replace('ledger-', '');
    try {
      if (mode === 'csv') {
        downloadCsv(`農薬使用台帳_${stamp()}.csv`, COLUMNS.ledger, cache.list);
      } else if (mode === 'excel') {
        await downloadExcel(`農薬使用台帳_${stamp()}.xlsx`, [{ name: '農薬使用台帳', columns: COLUMNS.ledger, rows: cache.list }]);
      } else {
        printDocument({
          title: '農薬使用台帳',
          subtitle: `${dateJP(cache.filters.from)} 〜 ${dateJP(cache.filters.to)} ／ ${cache.list.length} 件`,
          columns: COLUMNS.ledger, rows: cache.list, landscape: true,
        });
      }
    } catch (err) { toast(err.message, 'err'); }
  }
});

/* ---------------------------------------------------------------- 起動 */
function showConnError(detail = '') {
  $('#boot').hidden = true;
  $('#auth').hidden = true;
  $('#app').hidden = true;
  const screen = $('#connError');
  screen.hidden = false;
  $('#connDetail').textContent = detail;
}

function showLogin() {
  $('#boot').hidden = true;
  $('#connError').hidden = true;
  $('#app').hidden = true;
  $('#auth').hidden = false;
  setAuthMode('signin');
}

async function boot() {
  $('#connError').hidden = true;
  $('#boot').hidden = false;
  $('#auth').hidden = true;

  // 接続確認 → 到達できた場合だけログイン画面へ
  const reachable = await db.ping();
  if (!reachable) {
    showConnError();
    return;
  }

  const session = await db.getSession();
  if (session) showApp(session);
  else showLogin();
}

$('#connRetry').addEventListener('click', () => {
  $('#connDetail').textContent = '';
  boot();
});

db.onAuthChange((next) => {
  if (next) {
    showApp(next);
    return;
  }
  state.session = null;
  if ($('#app') && !$('#app').hidden) showLogin();
});

boot();


/* ==================================================================
 * v1.7.6 薬剤種類の一括更新（Excel の「薬剤種類」列 → chemical_type。所在②は保管場所）
 * ・更新するのは chemical_type のみ
 * ・照合：① lot_id → ② product_name + lot_id
 * ・未一致は必須項目が揃っていれば新規登録、揃わなければ「未一致」
 * ================================================================== */
const TYPEIMP = { parsed: null, match: null, result: null, probe: null, backupRows: null, busy: false };
const LOT_NEW_RE = /^[0-9]{8}-[0-9]{3}$/;
const LOT_OLD_RE = /^LOT-[0-9]{8}-[0-9]{4}$/;

/** 種類の比較用キー（前後空白・全角空白・大小の差を無視） */
const typeKey = (v) => String(v === null || v === undefined ? '' : v)
  .normalize('NFKC').replace(/[\s\u3000]+/g, '').toLowerCase();

function typeImp() { return document.getElementById('typeImp'); }
function typeImpBody() { const el = typeImp(); return el ? el.querySelector('#typeImpBody') : null; }

function openTypeImport() {
  let el = typeImp();
  if (!el) {
    el = document.createElement('div');
    el.id = 'typeImp';
    el.className = 'typeimp';
    el.hidden = true;
    el.innerHTML = `
      <div class="typeimp-card" role="dialog" aria-modal="true" aria-label="薬剤種類の一括更新">
        <div class="typeimp-head">
          <strong>薬剤種類を Excel から更新</strong>
          <span class="typeimp-build">ビルド ${esc(APP_BUILD)}</span>
          <span class="spacer"></span>
          <button class="btn btn-sm btn-ghost" type="button" data-typeimp-close>閉じる</button>
        </div>
        <div class="typeimp-body" id="typeImpBody"></div>
      </div>`;
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target.closest('[data-typeimp-close]')) { closeTypeImport(); return; }
      if (e.target.closest('#typeImpAgain')) { TYPEIMP.parsed = null; TYPEIMP.result = null; renderTypeImportPick(); return; }
      if (e.target.closest('#typeImpRun')) { runTypeImport(); return; }
      if (e.target.closest('#typeImpDiagRun')) { runDbDiagnostics(); return; }
      if (e.target.closest('#typeImpDiagCopy')) {
        const txt = (TYPEIMP.diagLines || []).join('\n');
        if (!txt) { toast('先に「診断する」を押してください。'); return; }
        navigator.clipboard.writeText(txt).then(() => toast('診断結果をコピーしました。'))
          .catch(() => toast('コピーできませんでした。コンソールの [db-diag] 行をご確認ください。', 'err'));
        return;
      }
      if (e.target.closest('#typeImpBackupCsv')) {
        const rows = TYPEIMP.backupRows || [];
        const cols = rows.length ? Object.keys(rows[0]) : [];
        downloadCsv(cols, rows.map((r) => cols.map((c) => r[c])), 'pesticide_master_backup');
        return;
      }
      if (e.target.closest('#typeImpReload')) { window.location.reload(); }
    });
    el.addEventListener('change', (e) => {
      const input = e.target.closest('#typeImpFile');
      if (!input || !input.files || !input.files[0]) return;
      handleTypeImportFile(input.files[0]);
    });
    document.body.appendChild(el);
  }
  el.hidden = false;
  if (!TYPEIMP.parsed) renderTypeImportPick();
  runTypeProbe();
}

async function runDbDiagnostics() {
  const box = document.getElementById('typeImpDiag');
  if (!box) return;
  box.innerHTML = '<p class="typeimp-note">存在確認しています…</p>';
  try {
    const rep = await db.diagnoseDb('all');
    TYPEIMP.diagLines = rep.lines;
    const row = (i) => `<tr class="${i.ok === false ? 'is-bad' : ''}">
      <td class="mono">${i.ok === false ? 'NG' : (i.ok === null ? '?' : 'OK')}</td>
      <td class="mono">${esc(i.name)}</td><td>${esc(i.kind)}</td>
      <td>${i.status || ''}</td>
      <td class="typeimp-diag-msg">${esc(i.ok === false ? i.message : (i.note || ''))}</td></tr>`;
    box.innerHTML = `
      <p class="typeimp-note">${rep.ok ? '不足しているオブジェクトはありません（NG 0件）。' : `不足：${rep.ng.map((i) => i.name).join(', ')}`}</p>
      <div class="typeimp-cols-scroll">
        <table class="data typeimp-diag-table">
          <thead><tr><th>判定</th><th>名前</th><th>種別</th><th>HTTP</th><th>応答／備考</th></tr></thead>
          <tbody>${rep.items.map(row).join('')}</tbody>
        </table>
      </div>
      <pre class="typeimp-diag-lines">${esc(rep.lines.join('\n'))}</pre>`;
  } catch (err) {
    box.innerHTML = `<p class="form-error">診断に失敗しました：${esc(err.message)}</p>`;
  }
}

async function runTypeProbe() {
  const box = document.getElementById('typeImpProbe');
  if (!box) return;
  box.innerHTML = '<p class="typeimp-note">前提を確認しています…</p>';
  try {
    const probe = await db.probeTypeImport();
    TYPEIMP.probe = probe;
    console.log('[typeImport] 前提チェック', probe);
    const row = (label, st, extra = '') => `
      <tr class="${st.ok ? '' : 'is-bad'}">
        <td>${esc(label)}</td>
        <td class="mono">${esc(st.name)}</td>
        <td>${st.ok ? '<b class="ok">OK</b>' : '<b class="ng">不足</b>'}</td>
        <td class="typeimp-diag-msg">${esc(extra || (st.ok ? '' : (st.error || '')))}</td>
      </tr>`;
    box.innerHTML = `
      <div class="typeimp-diag">
        <p class="typeimp-diag-h">前提チェック（判定に使うのは chemical_type 列だけ）</p>
        <table class="data typeimp-diag-table">
          <thead><tr><th>項目</th><th>実名</th><th>状態</th><th>実際の応答</th></tr></thead>
          <tbody>
            ${row('薬剤種類の列', probe.column, probe.column.ok ? '' : probe.column.error)}
            ${row('取込前バックアップ表', probe.table, probe.table.ok ? '任意（無くても更新可）' : probe.table.error)}
            ${row('取込前バックアップ関数', probe.rpc, probe.rpc.ok ? '任意（無くても更新可）' : probe.rpc.error)}
            ${row('バージョン情報（参考）', { ok: true, name: probe.settings.name },
              probe.settings.ok ? `app_settings.system.version = ${JSON.stringify((probe.settings.value || {}).version ?? null)}／更新の可否には使いません` : `読めません：${probe.settings.error}`)}
          </tbody>
        </table>
        ${probe.ready
          ? `<p class="typeimp-diag-ok">${probe.columnUnknown ? '権限のため列の有無は確認できませんでしたが、実行できます（書き込み時に実際のエラーを表示します）。' : 'chemical_type 列を確認しました。薬剤種類の更新を実行できます。'}</p>
             ${probe.rpc.ok && probe.table.ok ? '' : '<p class="typeimp-note">DBバックアップは作成できませんが、更新前に全列を読み出して CSV で保存できます（更新自体は実行できます）。</p>'}`
          : `<p class="form-error">chemical_type 列が見つからないため実行できません。列：pesticide_master.chemical_type／実際の応答：${esc(probe.column.error || '')}</p>`}
        <p class="typeimp-note">判定ロジック：① chemical_type 列の SELECT が通るか（通れば実行可・バージョンは見ない）／② バックアップ表 pesticide_master_type_backup の有無／③ 関数 backup_before_type_import() の有無（HTTP 404 のときだけ「なし」）。②③は任意で、無くても更新できます。</p>
      </div>`;
  } catch (err) {
    box.innerHTML = `<p class="form-error">前提チェックに失敗しました：${esc(err.message)}</p>`;
  }
}

function closeTypeImport() {
  const el = typeImp();
  if (!el) return;
  el.hidden = true;
  TYPEIMP.parsed = null;
  TYPEIMP.match = null;
  TYPEIMP.result = null;
}

function renderTypeImportPick(message = '') {
  const body = typeImpBody();
  if (!body) return;
  body.innerHTML = `
    <p class="typeimp-lead">Excel の <b>「所在②」列（B列）</b> を <b>chemical_type</b> として取り込みます。</p>
    <ul class="typeimp-rules">
      <li>更新するのは <b>薬剤種類だけ</b>です（現在残量・状態・使用履歴・防除記録・在庫履歴は変更しません）。</li>
      <li>照合キー：① <b>ロットID</b> → ② <b>品名＋ロットID</b></li>
      <li>一致すれば上書き更新、一致しなければ新規登録（必須項目が揃っている行のみ）。</li>
      <li>「所在②」が空欄の行は <b>未分類</b> で保存します。</li>
      <li>取込時に <b>取得した列一覧</b>を画面とコンソールに表示します。</li>
      <li>実行の直前に <b>バックアップ</b>を自動作成します（全行を退避）。</li>
    </ul>
    ${message ? `<p class="form-error">${esc(message)}</p>` : ''}
    <details class="typeimp-diagwrap" id="typeImpDiagWrap">
      <summary>DB診断（存在確認した全オブジェクトを表示）</summary>
      <div id="typeImpDiag"><p class="typeimp-note">「診断する」を押すと存在確認を実行します。</p></div>
      <div class="typeimp-actions">
        <button class="btn btn-sm btn-ghost" type="button" id="typeImpDiagRun">診断する</button>
        <button class="btn btn-sm btn-ghost" type="button" id="typeImpDiagCopy">結果をコピー</button>
      </div>
    </details>
    <div id="typeImpProbe"></div>
    <div class="typeimp-actions">
      <label class="btn btn-primary" for="typeImpFile">Excelファイルを選択</label>
      <input type="file" id="typeImpFile" accept=".xlsx,.xls" hidden>
    </div>`;
}

async function handleTypeImportFile(file) {
  if (TYPEIMP.busy) return;
  if (!/\.(xlsx|xls)$/i.test(file.name)) { renderTypeImportPick('Excel ファイル（.xlsx / .xls）を選択してください。'); return; }
  if (file.size > 20 * 1024 * 1024) { renderTypeImportPick('ファイルサイズが20MBを超えています。'); return; }
  if (TYPEIMP.probe && !TYPEIMP.probe.ready) {
    renderTypeImportPick(`chemical_type 列が見つからないため実行できません（${TYPEIMP.probe.column.error || '不明'}）。`);
    return;
  }
  const body = typeImpBody();
  body.innerHTML = '<div class="empty">シートを読み込んでいます…</div>';
  try {
    const parsed = await parseTypeFile(file);
    if (!parsed.totalRows) throw new Error('「所在②」列にデータがありません。シートと列を確認してください。');
    TYPEIMP.parsed = parsed;
    await renderTypeImportPreview();
  } catch (err) {
    renderTypeImportPick(err.message);
  }
}

function matchTypeRows(records, lots) {
  const byLot = new Map();
  const byNameLot = new Map();
  const byName = new Map();
  for (const l of lots) {
    const lk = lotKey(l.lot_id);
    const nk = nameKey(l.product_name);
    if (lk) byLot.set(lk, l);
    if (lk && nk) byNameLot.set(`${nk}|${lk}`, l);
    if (nk) {
      if (!byName.has(nk)) byName.set(nk, []);
      byName.get(nk).push(l);
    }
  }

  const matched = [];
  const unmatched = [];
  const counts = new Map();

  for (const r of records) {
    counts.set(r.chemical_type, (counts.get(r.chemical_type) || 0) + 1);
    const lk = lotKey(r.lot_id);
    const nk = nameKey(r.product_name);
    const hits = [];

    // ① ロットID一致
    if (lk && byLot.has(lk)) hits.push({ row: byLot.get(lk), how: 'lot_id' });

    // ② 品名＋ロットID一致（①で採れなかった行だけ）
    if (lk && nk && byNameLot.has(`${nk}|${lk}`)) {
      const row = byNameLot.get(`${nk}|${lk}`);
      if (!hits.some((h) => h.row.id === row.id)) hits.push({ row, how: 'product_name+lot_id' });
    }

    // ③ 品名一致（同じ品名の全ロットを対象。ロットIDが食い違う場合も更新する）
    if (nk && byName.has(nk)) {
      for (const row of byName.get(nk)) {
        if (!hits.some((h) => h.row.id === row.id)) {
          hits.push({ row, how: lk ? 'product_name(ロット不一致)' : 'product_name' });
        }
      }
    }

    // ④ 類似一致（正規化しても一致しない表記ゆれ。0.85以上のみ）
    if (!hits.length && nk) {
      let best = null;
      for (const l of lots) {
        const sc = similarity(r.product_name, l.product_name);
        if (!best || sc > best.score) best = { row: l, score: sc };
      }
      if (best && best.score >= 0.85) hits.push({ row: best.row, how: `similar(${best.score.toFixed(2)})` });
    }

    if (hits.length) {
      for (const h of hits) {
        matched.push({ row: h.row, next: r.chemical_type, current: h.row.chemical_type, how: h.how, source: r });
      }
    } else {
      // 候補（DB側の近い名前）を最大3件つける
      const cands = lots
        .map((l) => ({ name: l.product_name, lot: l.lot_id, score: similarity(r.product_name, l.product_name) }))
        .filter((c) => c.score > 0.4)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
      unmatched.push({ ...r, insertable: !!typeInsertPayload(r), candidates: cands });
    }
  }

  return {
    matched,
    unmatched,
    counts,
    lotHits: new Set(matched.filter((x) => x.how === 'lot_id').map((x) => x.row.id)).size,
    nameLotHits: new Set(matched.filter((x) => x.how.startsWith('product_name+')).map((x) => x.row.id)).size,
    nameHits: new Set(matched.filter((x) => x.how.startsWith('product_name')).map((x) => x.row.id)).size,
    similarHits: new Set(matched.filter((x) => x.how.startsWith('similar')).map((x) => x.row.id)).size,
  };
}

function typeInsertPayload(r) {
  const lot = String(r.lot_id || '').trim();
  const isNew = LOT_NEW_RE.test(lot);
  const isOld = LOT_OLD_RE.test(lot);
  if (!r.product_name || (!isNew && !isOld)) return null;
  if (!r.arrival_date || !r.expiry_date) return null;
  if (!(Number(r.initial_weight) > 0)) return null;
  const seq = isNew ? Number(lot.slice(-3)) : Number(lot.slice(-4));
  return {
    lot_id: lot,
    arrival_seq: seq || 1,
    status: '未使用',
    product_name: r.product_name,
    ingredient: r.ingredient || '',
    chemical_type: r.chemical_type,
    storage_location: r.storage_location || '',
    container_type: r.container_type || '',
    arrival_date: r.arrival_date,
    expiry_date: r.expiry_date,
    initial_weight: Number(r.initial_weight),
    current_weight: Number(r.current_weight == null ? r.initial_weight : r.current_weight),
  };
}

async function renderTypeImportPreview() {
  const parsed = TYPEIMP.parsed;
  const body = typeImpBody();
  body.innerHTML = '<div class="empty">登録済みデータと照合しています…</div>';
  let lots = [];
  try {
    lots = await db.fetchAllLotsForTypeImport();
  } catch (err) {
    renderTypeImportPick(`登録済みデータを取得できませんでした：${err.message}`);
    return;
  }
  const m = matchTypeRows(parsed.records, lots);
  TYPEIMP.match = m;
  const values = [...m.counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const create = m.unmatched.filter((r) => r.insertable).length;
  const willChange = m.matched.filter((x) => typeKey(x.next) !== typeKey(x.current)).length;
  const willStay = m.matched.length - willChange;

  console.log('[typeImport] 取得した列一覧', parsed.columns.map((c) => `${c.letter}:${c.header || '(見出しなし)'} 例=${c.sample}`).join(' | '));
  console.table(parsed.columns.map((c) => ({ 列: c.letter, 見出し: c.header, 例: c.sample })));
  console.log('[typeImport] 取込列', parsed.typeLabel, '/ 見出し行', parsed.headerRow, '/ 読込行', parsed.totalRows,
    '/ 種類更新予定', willChange, '/ 未一致', m.unmatched.length);

  body.innerHTML = `
    <div class="typeimp-sum">
      <div><span>ファイル</span><strong>${esc(parsed.fileName || '')}</strong></div>
      <div><span>シート</span><strong>${esc(parsed.sheetName)}</strong></div>
      <div><span>読込行</span><strong>${parsed.totalRows}<em>行</em></strong></div>
      <div><span>ロットID一致</span><strong>${m.lotHits}<em>件</em></strong></div>
      <div><span>品名＋ロット一致</span><strong>${m.nameLotHits}<em>件</em></strong></div>
      <div><span>品名一致（一意）</span><strong>${m.nameHits}<em>件</em></strong></div>
      <div class="is-lead"><span>種類更新予定</span><strong class="is-ok">${willChange}<em>件</em></strong></div>
      <div><span>変更なし</span><strong>${willStay}<em>件</em></strong></div>
      <div><span>未一致</span><strong class="${m.unmatched.length ? 'is-error' : ''}">${m.unmatched.length}<em>件</em></strong></div>
    </div>
    <p class="typeimp-note">
      取込列：${esc(parsed.typeLabel)} ／ 見出し行：${parsed.headerRow}行目<br>
      保管場所（所在②）：${parsed.storageLabel ? esc(parsed.storageLabel) + ' を新規登録時のみ保存' : '列なし（既存行は変更しません）'}<br>
      取込値の内訳：${values.map(([v, n]) => `<b>${esc(v)}</b> ${n}件`).join(' ／ ') || '—'}<br>
      新規登録予定：<b>${create}</b>件（未一致のうち必須項目が揃う行のみ）
    </p>
    <div class="typeimp-cols">
      <p class="typeimp-cols-h">取得した列一覧（${parsed.columns.length}列）</p>
      <div class="typeimp-cols-scroll">
        <table class="data">
          <thead><tr><th>列</th><th>見出し</th><th>先頭データの例</th><th>用途</th></tr></thead>
          <tbody>${parsed.columns.map((c) => {
            const used = [];
            if (c.index === parsed.typeCol) used.push('<b>種類</b>');
            if (c.index === parsed.lotCol) used.push('ロットID');
            if (c.index === parsed.nameCol) used.push('品名');
            return `<tr><td class="mono">${c.letter}</td><td>${esc(c.header) || '<span class="muted">（空）</span>'}</td>
              <td>${esc(c.sample)}</td><td>${used.join(' / ') || ''}</td></tr>`;
          }).join('')}</tbody>
        </table>
      </div>
    </div>
    <p class="form-error" id="typeImpErr" hidden></p>
    <div class="typeimp-actions">
      <button class="btn btn-primary" type="button" id="typeImpRun">バックアップして実行する</button>
      <button class="btn btn-ghost" type="button" id="typeImpAgain">別のファイルを選ぶ</button>
    </div>`;
}

async function runTypeImport() {
  if (TYPEIMP.busy || !TYPEIMP.parsed) return;
  TYPEIMP.busy = true;
  const body = typeImpBody();
  const btn = body.querySelector('#typeImpRun');
  if (btn) { btn.disabled = true; btn.textContent = '処理しています…'; }
  const errEl = body.querySelector('#typeImpErr');
  if (errEl) errEl.hidden = true;

  try {
    const probe = TYPEIMP.probe || await db.probeTypeImport();
    TYPEIMP.probe = probe;
    console.log('[typeImport] 停止判定の直前', {
      build: APP_BUILD, ready: probe.ready,
      column: probe.column, backupTable: probe.table, backupRpc: probe.rpc,
      appSettings: probe.settings, version: (probe.settings.value || {}).version,
    });
    if (!probe.ready) {
      console.error('[typeImport] 停止理由：chemical_type 列を確認できないため', probe.column);
      await db.diagnoseDb('typeImport');
      throw new Error(`chemical_type 列が見つかりません（${probe.column.error || ''}）`);
    }

    let snap = null;
    let backupNote = '';
    if (probe.rpc.ok && probe.table.ok) {
      try {
        snap = await db.backupBeforeTypeImport();
        backupNote = 'DBバックアップを作成しました。';
        console.log('[typeImport] BEFORE バックアップ', { snap });
      } catch (err) {
        backupNote = `DBバックアップに失敗（${err.message}）。CSVバックアップで代替します。`;
        console.warn('[typeImport] バックアップ失敗', err.message);
      }
    } else {
      backupNote = 'DBバックアップ関数／表が無いため、CSVバックアップで代替します。';
    }

    const lots = await db.fetchAllLotsForTypeImport();
    console.log('[typeImport] BEFORE 現在の種類分布', await db.fetchChemicalTypeCounts().catch(() => null));
    const m = matchTypeRows(TYPEIMP.parsed.records, lots);

    if (!snap) {
      try {
        TYPEIMP.backupRows = await db.fetchRowsForBackup(m.matched.map((x) => x.row.id));
        console.log('[typeImport] CSVバックアップ行数', TYPEIMP.backupRows.length);
      } catch (err) {
        console.warn('[typeImport] CSVバックアップの取得に失敗', err.message);
      }
    }

    console.log('[typeImport] 使用オブジェクト', db.TYPE_IMPORT_OBJECTS.map((o) => `${o.kind}:${o.name}`));
    console.log('[typeImport] BEFORE 更新対象', m.matched.length, '件 / 未一致', m.unmatched.length, '件');

    let updated = 0;
    let unchanged = 0;
    let inserted = 0;
    const errors = [];
    const changes = [];

    // 同じ DB 行が複数の Excel 行に当たった場合は1回だけ更新する
    const planById = new Map();
    for (const plan of m.matched) if (!planById.has(plan.row.id)) planById.set(plan.row.id, plan);
    const plans = [...planById.values()];
    console.log('[typeImport] 更新対象（重複排除後）', plans.length, '行 / 照合内訳',
      { lot_id: m.lotHits, 品名ロット: m.nameLotHits, 品名: m.nameHits, 類似: m.similarHits });

    for (const plan of plans) {
      try {
        if (typeKey(plan.next) === typeKey(plan.current)) { unchanged += 1; continue; }
        await db.updateChemicalType(plan.row.id, plan.next);
        updated += 1;
        changes.push({ lot: plan.row.lot_id, name: plan.row.product_name, before: plan.current, after: plan.next });
      } catch (err) {
        errors.push({ lot: plan.row.lot_id, name: plan.row.product_name, why: err.message });
      }
    }

    const createList = m.unmatched.filter((r) => r.insertable).map((r) => typeInsertPayload(r));
    if (createList.length) {
      const res = await db.createPesticidesBulk(createList);
      inserted = (res.done || []).length;
      (res.failed || []).forEach((f) => errors.push({ lot: f.row.lot_id, name: f.row.product_name, why: f.message }));
    }

    let unclassified = [];
    try {
      unclassified = await db.fetchUnclassified();
      console.log('[typeImport] 未分類のまま残った行', unclassified.length, unclassified);
    } catch (err) {
      console.warn('[typeImport] 未分類一覧の取得に失敗', err.message);
    }

    let dist = null;
    try {
      dist = await db.fetchChemicalTypeCounts();
    } catch (err) {
      console.error('[typeImport] 分布の集計に失敗:', err.message);
    }

    TYPEIMP.result = {
      snap, updated, unchanged, inserted, dist,
      unmatched: m.unmatched.length,
      notCreated: m.unmatched.filter((r) => !r.insertable).length,
      errors, changes, fileName: TYPEIMP.parsed.fileName,
    };
    TYPEIMP.busy = false;
    renderTypeImportResult();
    toast(`薬剤種類を更新しました（種類更新 ${updated}件 / 新規登録 ${inserted}件）`);
  } catch (err) {
    TYPEIMP.busy = false;
    if (btn) { btn.disabled = false; btn.textContent = 'バックアップして実行する'; }
    if (errEl) { errEl.textContent = err.message; errEl.hidden = false; } else { toast(err.message, 'err'); }
  }
}

function renderTypeImportResult() {
  const r = TYPEIMP.result;
  const body = typeImpBody();
  if (!r || !body) return;
  const shown = r.changes.slice(0, 100);
  body.innerHTML = `
    <div class="typeimp-sum">
      <div><span>新規登録</span><strong>${r.inserted}<em>件</em></strong></div>
      <div><span>種類更新</span><strong style="color:var(--pine)">${r.updated}<em>件</em></strong></div>
      <div><span>変更なし</span><strong>${r.unchanged}<em>件</em></strong></div>
      <div><span>未一致</span><strong class="${r.unmatched ? 'is-error' : ''}">${r.unmatched}<em>件</em></strong></div>
    </div>
    <p class="typeimp-note">
      バックアップ：${r.snap ? `DB（ID <span class="mono">${esc(String(r.snap))}</span>）` : 'CSV（下のボタンで保存）'}／${esc(r.backupNote || '')}<br>
      現在残量・状態・使用履歴・防除記録・在庫履歴は変更していません。<br>
      未一致 ${r.unmatched}件のうち、必須項目が揃わず登録しなかった行：${r.notCreated}件
    </p>
    <div class="typeimp-dist">
      <p class="typeimp-sql">select chemical_type, count(*) from pesticide_master group by chemical_type;</p>
      ${r.dist ? `
        <table class="data typeimp-dist-table">
          <thead><tr><th>chemical_type</th><th class="ta-r">count</th></tr></thead>
          <tbody>
            ${r.dist.rows.map((d) => `<tr><td>${esc(d.chemical_type)}</td><td class="num ta-r">${d.count}</td></tr>`).join('')}
          </tbody>
          <tfoot><tr><th>合計</th><th class="ta-r">${r.dist.total}</th></tr></tfoot>
        </table>` : '<p class="typeimp-note">分布を取得できませんでした（コンソールを確認してください）。</p>'}
    </div>
    ${shown.length ? `
      <div class="typeimp-scroll">
        <table class="data">
          <thead><tr><th>ロットID</th><th>品名</th><th>更新前</th><th>更新後</th></tr></thead>
          <tbody>${shown.map((c) => `
            <tr><td class="mono">${esc(c.lot)}</td><td>${esc(c.name)}</td>
            <td>${esc(c.before || '未分類')}</td><td><strong>${esc(c.after)}</strong></td></tr>`).join('')}
          </tbody>
        </table>
      </div>
      ${r.changes.length > shown.length ? `<p class="typeimp-note">更新内容は先頭100件を表示しています（全${r.changes.length}件）。</p>` : ''}` : ''}
    ${r.errors.length ? `
      <p class="form-error">${r.errors.length}件でエラーが発生しました。</p>
      <ul class="typeimp-errs">${r.errors.slice(0, 20).map((e) => `<li>${esc(e.lot)} / ${esc(e.name)}：${esc(e.why)}</li>`).join('')}</ul>` : ''}
    <div class="typeimp-actions">
      ${!r.snap && TYPEIMP.backupRows && TYPEIMP.backupRows.length ? '<button class="btn btn-ghost" type="button" id="typeImpBackupCsv">更新前データをCSV保存</button>' : ''}
      <button class="btn btn-primary" type="button" id="typeImpReload">農薬一覧を再読み込み</button>
      <button class="btn btn-ghost" type="button" data-typeimp-close>閉じる</button>
    </div>`;
}

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-type-import]')) {
    e.preventDefault();
    openTypeImport();
  }
});

/* ---------------------------------------------------------------- システム設定（v1.8.1） */
async function viewSettings(root, params, id) {
  const [pw, logs] = await Promise.all([
    db.adminPasswordStatus().catch(() => null),
    db.fetchDeleteLog(20).catch(() => []),
  ]);
  if (id !== state.renderId) return;

  const cfg = pw || { configured: false };
  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>システム設定</h2>
        <p>管理者パスワードの管理と、使用履歴・防除記録の削除監査ログ。</p>
      </div>
    </div>

    <section class="card" id="adminSecurity">
      <div class="card-head"><h3>管理者設定 — 管理者パスワード</h3><span class="hint">削除の実行に必要</span></div>
      <p class="hint" id="adminPwStatus">${cfg.configured
      ? `設定済み${cfg.updated_at ? `（更新 ${esc(fmtDateTime(cfg.updated_at))}）` : ''}`
      : '未設定です（初回は tom が自動登録されます）。'}</p>
      ${cfg.is_default ? '<p class="notice">初期パスワード（tom）のままです。変更してください。</p>' : ''}
      <div class="admin-grid">
        <label class="field"><span>現在のパスワード</span>
          <input type="password" id="adminPwCurrent" autocomplete="current-password" placeholder="現在のパスワード">
        </label>
        <label class="field"><span>新しいパスワード（3文字以上）</span>
          <input type="password" id="adminPwNext" autocomplete="new-password" placeholder="3文字以上">
        </label>
        <label class="field"><span>新しいパスワード（確認）</span>
          <input type="password" id="adminPwConfirm" autocomplete="new-password" placeholder="もう一度入力">
        </label>
      </div>
      <div class="bk-actions">
        <button class="btn btn-primary" type="button" data-admin-pw-save>管理者パスワードを変更</button>
        <span class="hint">bcrypt でハッシュ化して保存します（平文は保存しません）。</span>
      </div>
      <p class="form-error" id="adminPwError" hidden></p>
      <p class="form-ok" id="adminPwOk" hidden></p>
    </section>

    <section class="card table-card">
      <div class="card-head"><h3>削除の監査ログ</h3><span class="hint">最新 ${logs.length} 件</span></div>
      ${logs.length ? `
        <div class="table-wrap">
          <table class="data">
            <thead><tr><th>日時</th><th>実施者</th><th>種別</th><th>防除記録番号</th><th>対象使用履歴ID</th><th>復元在庫量</th><th>IP</th></tr></thead>
            <tbody>
              ${logs.map((l) => {
                const rest = Array.isArray(l.restored) ? l.restored : [];
                const qty = rest.map((r) => `${esc(r.product_name || '')} +${num(r.restored, 3)}${esc(r.unit || '')}`).join('<br>');
                return `<tr>
                  <td class="mono">${fmtDateTime(l.performed_at)}</td>
                  <td>${esc(l.performed_email || '—')}</td>
                  <td>${l.kind === 'spray_record' ? '防除記録' : '使用履歴'}</td>
                  <td class="mono">${esc(l.record_no || '—')}</td>
                  <td class="mono">${esc(l.target_id || '—')}</td>
                  <td>${qty || '—'}</td>
                  <td class="mono">${esc(l.performed_ip || '—')}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>` : '<p class="empty">削除の履歴はまだありません。</p>'}
    </section>`;
}

