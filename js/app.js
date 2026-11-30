/* ==========================================================================
   農薬在庫管理システム v1.0.0 — 画面ロジック
   依存: ./db.js（Supabase）、./config.js
   ========================================================================== */
import * as db from './db.js';
import { APP_VERSION } from './config.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const STATUSES = ['未使用', '使用中', '使用済', '期限切れ', '廃棄'];
const TITLES = {
  dashboard: ['ダッシュボード', '在庫と期限の全体像'],
  inventory: ['農薬一覧', '容器単位のロット一覧'],
  register: ['農薬登録', '入荷した容器を登録'],
  'usage-new': ['使用履歴入力', '使用量を記録'],
  usage: ['使用履歴一覧', '誰がいつ何を使ったか'],
  export: ['CSV出力', '帳簿・報告用のデータ出力'],
};

const state = { session: null, route: 'dashboard', params: {}, renderId: 0, cache: {} };

/* ---------------------------------------------------------------- utility */
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const num = (v, digits = 3) => {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return esc(v);
  return n.toLocaleString('ja-JP', { maximumFractionDigits: digits });
};

const dateJP = (iso) => {
  if (!iso) return '—';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return `${y}/${m}/${d}`;
};

const todayISO = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const levelOf = (days) => {
  const n = Number(days);
  if (n < 30) return 'red';
  if (n < 90) return 'orange';
  if (n < 180) return 'yellow';
  return 'green';
};

const levelLabel = { green: '180日以上', yellow: '180日未満', orange: '90日未満', red: '30日未満' };

const daysCell = (days) => {
  const n = Number(days);
  const level = levelOf(n);
  const width = Math.max(4, Math.min(100, (Math.max(0, Math.min(180, n)) / 180) * 100));
  const text = n < 0 ? `${Math.abs(n)}日超過` : `あと${n}日`;
  return `<div class="days" data-level="${level}">
    <span class="meter"><i style="width:${width.toFixed(1)}%"></i></span>
    <em>${text}</em>
  </div>`;
};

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

/* ---------------------------------------------------------------- CSV */
function toCsv(columns, rows) {
  const quote = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [columns.map((c) => quote(c.label)).join(',')];
  for (const row of rows) {
    lines.push(columns.map((c) => quote(typeof c.value === 'function' ? c.value(row) : row[c.value])).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function downloadCsv(filename, content) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ---------------------------------------------------------------- 認証 */
let authMode = 'signin';

function renderAuth() {
  $('#boot').hidden = true;
  $('#app').hidden = true;
  $('#auth').hidden = false;
  $('#authForm').password.autocomplete = authMode === 'signin' ? 'current-password' : 'new-password';
  $('#authTitle').textContent = authMode === 'signin' ? 'ログイン' : 'アカウント登録';
  $('#authSubmit').textContent = authMode === 'signin' ? 'ログイン' : '登録する';
  $('#tabSignIn').setAttribute('aria-selected', String(authMode === 'signin'));
  $('#tabSignUp').setAttribute('aria-selected', String(authMode === 'signup'));
  $('#authError').hidden = true;
  $('#authInfo').hidden = true;
}

function showApp() {
  $('#boot').hidden = true;
  $('#auth').hidden = true;
  $('#setupNotice').hidden = true;
  $('#app').hidden = false;
  $('#railEmail').textContent = state.session?.user?.email || '—';
  $('#railEmail').title = state.session?.user?.email || '';
}

$('#tabSignIn').addEventListener('click', () => { authMode = 'signin'; renderAuth(); });
$('#tabSignUp').addEventListener('click', () => { authMode = 'signup'; renderAuth(); });

$('#authForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const errEl = $('#authError');
  const infoEl = $('#authInfo');
  const submit = $('#authSubmit');
  errEl.hidden = true;
  infoEl.hidden = true;
  submit.disabled = true;
  submit.textContent = authMode === 'signin' ? 'ログイン中…' : '登録中…';
  try {
    if (authMode === 'signin') {
      state.session = await db.signIn(form.email.value.trim(), form.password.value);
      showApp();
      if (!location.hash) location.hash = '#/dashboard';
      await route();
    } else {
      const data = await db.signUp(form.email.value.trim(), form.password.value);
      if (data.session) {
        state.session = data.session;
        showApp();
        location.hash = '#/dashboard';
        await route();
      } else {
        infoEl.textContent = '確認メールを送信しました。メール内のリンクを開いてからログインしてください。';
        infoEl.hidden = false;
      }
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    submit.disabled = false;
    submit.textContent = authMode === 'signin' ? 'ログイン' : '登録する';
  }
});

$('#signOutBtn').addEventListener('click', async () => {
  await db.signOut();
  state.session = null;
  location.hash = '';
  renderAuth();
});

/* ---------------------------------------------------------------- ルーティング */
function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [name, qs] = raw.split('?');
  const params = {};
  new URLSearchParams(qs || '').forEach((v, k) => { params[k] = v; });
  return { name: name || 'dashboard', params };
}

const ROUTES = {
  dashboard: viewDashboard,
  inventory: viewInventory,
  register: viewRegister,
  'usage-new': viewUsageNew,
  usage: viewUsage,
  export: viewExport,
};

async function route() {
  if (!state.session) return;
  const { name, params } = parseRoute();
  const view = ROUTES[name] ? name : 'dashboard';
  state.route = view;
  state.params = params;
  const [title, sub] = TITLES[view];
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
async function viewDashboard(root, params, id) {
  const { metrics: m, alerts, recent } = await db.fetchDashboard();
  if (id !== state.renderId) return;

  const signals = [
    ['登録農薬数', m.total_count, 'ロット', '', '#/inventory', 'pine'],
    ['使用中農薬数', m.in_use_count, '件', '在庫が残っている', '#/inventory?status=' + encodeURIComponent('使用中'), 'green'],
    ['期限180日以内', m.expiring_180, '件', 'うち90日以内 ' + m.expiring_90, '#/inventory?level=d180', 'yellow'],
    ['期限90日以内', m.expiring_90, '件', 'うち30日以内 ' + m.expiring_30, '#/inventory?level=d90', 'orange'],
    ['期限30日以内', m.expiring_30, '件', '早めに使い切る', '#/inventory?level=d30', 'red'],
    ['在庫不足', m.low_stock_count, '件', '初期重量の20%以下', '#/inventory?level=low', 'red'],
  ];

  const low = alerts.filter((a) => a.is_low_stock && a.status !== '廃棄').slice(0, 5);
  const expiring = alerts.slice(0, 6);

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>ダッシュボード</h2>
        <p>${dateJP(todayISO())} 現在 ／ 期限切れ ${m.expired_count} 件 ／ 残量合計 ${num(m.total_remaining)}</p>
      </div>
    </div>

    <div class="signal-strip">
      ${signals.map(([label, value, unit, foot, href, tone]) => `
        <a class="signal" href="${href}" data-tone="${tone}">
          <i></i>
          <b>${num(value, 0)}<small>${unit}</small></b>
          <span>${esc(label)}</span>
          ${foot ? `<div style="font-size:10px;color:var(--ink-3)">${esc(foot)}</div>` : ''}
        </a>`).join('')}
    </div>

    <div class="grid-2">
      <div style="display:grid;gap:18px">
        <section class="panel">
          <div class="panel-head">
            <h3>有効期限の地平線</h3>
            <span class="hint">今日 → 180日先</span>
          </div>
          <div class="panel-body">
            ${horizon(alerts)}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h3>期限が近いロット</h3>
            <span class="hint">${expiring.length} 件</span>
          </div>
          ${expiring.length ? tableInventory(expiring, false, true) : '<div class="empty"><strong>該当なし</strong>180日以内に期限を迎えるロットはありません。</div>'}
        </section>
      </div>

      <div style="display:grid;gap:18px">
        <section class="panel">
          <div class="panel-head">
            <h3>最近の使用</h3>
            <span class="hint">直近6件</span>
          </div>
          ${recent.length ? `<ul class="recent">${recent.map((u) => `
            <li>
              <div class="r-date">${dateJP(u.usage_date)}</div>
              <div class="r-main"><strong>${esc(u.product_name)}</strong><span class="mono">${esc(u.lot_id)}</span></div>
              <div class="r-sub">${esc(u.worker)} ／ 使用 ${num(u.used_weight)} ／ 残 ${num(u.stock_weight)}</div>
            </li>`).join('')}</ul>`
            : '<div class="empty"><strong>まだ記録がありません</strong>使用履歴を登録すると、ここに表示されます。</div>'}
        </section>

        <section class="panel">
          <div class="panel-head">
            <h3>在庫が少ないロット</h3>
            <span class="hint">${low.length} 件</span>
          </div>
          ${low.length ? `<ul class="recent">${low.map((l) => `
            <li>
              <div class="r-main"><strong>${esc(l.product_name)}</strong><span class="mono">${esc(l.lot_id)}</span></div>
              <div class="r-sub">残 ${num(l.current_weight)} / 入荷 ${num(l.initial_weight)} ／ ${esc(l.storage_location || '保管場所未設定')}</div>
            </li>`).join('')}</ul>`
            : '<div class="empty"><strong>在庫不足はありません</strong>すべて初期重量の20%を超えています。</div>'}
        </section>
      </div>
    </div>

    <section class="panel" style="margin-top:18px">
      <div class="panel-head"><h3>期限の色分け</h3><span class="hint">一覧・アラート共通</span></div>
      <div class="panel-body legend">
        <span><i style="background:var(--green)"></i>緑：180日以上</span>
        <span><i style="background:var(--yellow)"></i>黄：180日未満</span>
        <span><i style="background:var(--orange)"></i>橙：90日未満</span>
        <span><i style="background:var(--red)"></i>赤：30日未満・期限切れ</span>
      </div>
    </section>
  `;

  $$('.horizon-dot', root).forEach((dot) => {
    dot.addEventListener('click', () => openLot(dot.dataset.id));
  });
  $$('[data-open-lot]', root).forEach((el) => {
    el.addEventListener('click', () => openLot(el.dataset.openLot));
  });
}

function horizon(alerts) {
  const pos = (days) => ((Math.max(-20, Math.min(200, days)) + 20) / 220) * 100;
  const ticks = [[0, '今日'], [30, '30'], [90, '90'], [180, '180']];
  const dots = alerts.map((a) => `
    <button class="horizon-dot" data-level="${levelOf(a.days_left)}" data-id="${esc(a.id)}"
      style="left:${pos(a.days_left).toFixed(2)}%"
      title="${esc(a.product_name)} ${esc(a.lot_id)} ／ ${a.days_left < 0 ? `${Math.abs(a.days_left)}日超過` : `あと${a.days_left}日`}"></button>`).join('');
  return `
    <div class="horizon">
      <div class="horizon-track"></div>
      ${ticks.map(([d, label]) => `
        <span class="horizon-tick" style="left:${pos(d).toFixed(2)}%"><span>${label}</span></span>`).join('')}
      ${dots}
    </div>
    <div class="legend">
      <span><i style="background:var(--green)"></i>180日以上 ${alerts.filter((a) => levelOf(a.days_left) === 'green').length}</span>
      <span><i style="background:var(--yellow)"></i>180日未満 ${alerts.filter((a) => levelOf(a.days_left) === 'yellow').length}</span>
      <span><i style="background:var(--orange)"></i>90日未満 ${alerts.filter((a) => levelOf(a.days_left) === 'orange').length}</span>
      <span><i style="background:var(--red)"></i>30日未満 ${alerts.filter((a) => levelOf(a.days_left) === 'red').length}</span>
      <span style="color:var(--ink-3)">点を押すとロットの詳細が開きます</span>
    </div>`;
}

/* ---------------------------------------------------------------- 一覧テーブル */
function tableInventory(items, clickable = true, compact = false) {
  return `<div class="table-wrap"><table class="data"${compact ? ' style="min-width:0"' : ''}>
    <thead><tr>
      <th class="lvl">品名</th><th>ロットID</th>${compact ? '' : '<th>保管場所</th>'}
      <th>有効期限</th><th>残日数</th><th style="text-align:right">現在在庫量</th><th>状態</th>
    </tr></thead>
    <tbody>${items.map((l) => `
      <tr class="${clickable ? 'is-click' : ''}" data-level="${levelOf(l.days_left)}" ${clickable ? `data-open-lot="${esc(l.id)}"` : ''}>
        <td class="lvl strong" data-label="品名">${esc(l.product_name)}</td>
        <td class="mono" data-label="ロットID">${esc(l.lot_id)}</td>
        ${compact ? '' : `<td class="muted" data-label="保管場所">${esc(l.storage_location || '—')}</td>`}
        <td class="mono" data-label="有効期限">${dateJP(l.expiry_date)}</td>
        <td data-label="残日数">${daysCell(l.days_left)}</td>
        <td class="num" data-label="現在在庫量">${num(l.current_weight)}<span class="muted"> / ${num(l.initial_weight)}</span></td>
        <td data-label="状態">${statusChip(l.status)}${l.is_low_stock && l.status !== '使用済' && l.status !== '廃棄' ? ' <span class="chip" data-flag="low">在庫少</span>' : ''}</td>
      </tr>`).join('')}</tbody>
  </table></div>`;
}

/* ---------------------------------------------------------------- 農薬一覧 */
async function viewInventory(root, params, id) {
  const filters = {
    product: params.product || '',
    lot: params.lot || '',
    location: params.location || '',
    status: params.status || '',
    level: params.level || '',
  };
  const items = await db.fetchInventory(filters);
  if (id !== state.renderId) return;
  state.cache.inventory = items;

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>農薬一覧</h2>
        <p>1本・1袋＝1ロットとして管理しています。行を押すと詳細と使用履歴が開きます。</p>
      </div>
      <div class="spacer"></div>
      <button class="btn" type="button" data-action="import">Excel取込</button>
      <a class="btn btn-primary" href="#/register">農薬を登録</a>
    </div>

    <form class="filters" id="invFilters">
      <label class="field grow"><span>品名</span>
        <input type="search" name="product" value="${esc(filters.product)}" placeholder="例：ダコニール">
      </label>
      <label class="field"><span>ロットID</span>
        <input type="search" name="lot" value="${esc(filters.lot)}" placeholder="例：20261129">
      </label>
      <label class="field"><span>保管場所</span>
        <input type="search" name="location" value="${esc(filters.location)}" placeholder="例：第1倉庫">
      </label>
      <label class="field"><span>状態</span>
        <select name="status">
          <option value="">すべて</option>
          ${STATUSES.map((s) => `<option value="${s}"${s === filters.status ? ' selected' : ''}>${s}</option>`).join('')}
        </select>
      </label>
      <label class="field"><span>有効期限</span>
        <select name="level">
          <option value="">すべて</option>
          <option value="d30"${filters.level === 'd30' ? ' selected' : ''}>30日以内</option>
          <option value="d90"${filters.level === 'd90' ? ' selected' : ''}>90日以内</option>
          <option value="d180"${filters.level === 'd180' ? ' selected' : ''}>180日以内</option>
          <option value="expired"${filters.level === 'expired' ? ' selected' : ''}>期限切れ</option>
          <option value="low"${filters.level === 'low' ? ' selected' : ''}>在庫不足</option>
        </select>
      </label>
      <div class="actions">
        <button class="btn btn-sm btn-primary" type="submit">検索</button>
        <a class="btn btn-sm btn-ghost" href="#/inventory">解除</a>
      </div>
    </form>

    <p class="count-line">${items.length} 件</p>
    ${items.length ? tableInventory(items) : '<div class="card empty"><strong>該当するロットがありません</strong>検索条件を変えるか、農薬を登録してください。</div>'}
  `;

  $('#invFilters', root).addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const query = new URLSearchParams();
    ['product', 'lot', 'location', 'status', 'level'].forEach((key) => {
      const value = form[key].value.trim();
      if (value) query.set(key, value);
    });
    const qs = query.toString();
    location.hash = `#/inventory${qs ? `?${qs}` : ''}`;
  });

  $$('[data-open-lot]', root).forEach((el) => {
    el.addEventListener('click', () => openLot(el.dataset.openLot));
  });
}

/* ---------------------------------------------------------------- ロット詳細 */
async function openLot(lotId) {
  try {
    const { lot, usages } = await db.fetchLot(lotId);
    const canDiscard = lot.status !== '廃棄';
    openModal(`ロット ${lot.lot_id}`, `
      <div class="lot-preview">
        <span class="mono">${esc(lot.lot_id)}</span>
        <strong>${esc(lot.product_name)}</strong>
        ${statusChip(lot.status)}
        ${lot.is_low_stock && lot.status !== '使用済' ? '<span class="chip" data-flag="low">在庫少</span>' : ''}
        <span class="spacer"></span>
        ${daysCell(lot.days_left)}
      </div>

      <dl class="detail">
        <div><dt>品名</dt><dd>${esc(lot.product_name)}</dd></div>
        <div><dt>成分／濃度</dt><dd>${esc(lot.ingredient || '—')}</dd></div>
        <div><dt>保管場所</dt><dd>${esc(lot.storage_location || '—')}</dd></div>
        <div><dt>保管容器</dt><dd>${esc(lot.container_type || '—')}</dd></div>
        <div><dt>入荷年月日（枝番）</dt><dd class="mono">${dateJP(lot.arrival_date)}（${String(lot.arrival_seq).padStart(3, '0')}）</dd></div>
        <div><dt>有効期限</dt><dd class="mono">${dateJP(lot.expiry_date)}</dd></div>
        <div><dt>入荷重量 → 現在重量</dt><dd class="mono">${num(lot.initial_weight)} → ${num(lot.current_weight)}</dd></div>
        <div><dt>登録 / 更新</dt><dd class="mono" style="font-size:11.5px">${esc(String(lot.created_at).slice(0, 16).replace('T', ' '))} / ${esc(String(lot.updated_at).slice(0, 16).replace('T', ' '))}</dd></div>
      </dl>

      <h3 style="font-size:13px;margin:18px 0 8px">この容器の使用履歴（${usages.length} 件）</h3>
      ${usages.length ? `<div class="table-wrap"><table class="data" style="min-width:0">
        <thead><tr><th>使用年月日</th><th>作業者</th><th style="text-align:right">使用量</th><th style="text-align:right">在庫量</th><th>確認者</th><th>備考</th></tr></thead>
        <tbody>${usages.map((u) => `<tr>
          <td class="mono" data-label="使用年月日">${dateJP(u.usage_date)}</td>
          <td data-label="作業者">${esc(u.worker)}</td>
          <td class="num" data-label="使用量">${num(u.used_weight)}</td>
          <td class="num" data-label="在庫量">${num(u.stock_weight)}</td>
          <td data-label="確認者">${esc(u.checker || '—')}</td>
          <td class="muted" data-label="備考">${esc(u.remarks || '—')}</td>
        </tr>`).join('')}</tbody></table></div>`
        : '<div class="empty" style="padding:22px"><strong>使用履歴はまだありません</strong>この容器を使ったら「使用履歴入力」から記録してください。</div>'}

      <div class="form-actions">
        <a class="btn btn-primary" href="#/usage/new?lot=${encodeURIComponent(lot.id)}" id="useThisLot">この容器を使う</a>
        <a class="btn" href="#/usage?product=${encodeURIComponent(lot.product_name)}" id="historyLink">使用履歴を見る</a>
        <span class="spacer"></span>
        ${canDiscard ? '<button class="btn btn-danger" id="discardLot" type="button">廃棄にする</button>' : '<button class="btn" id="restoreLot" type="button">使用中に戻す</button>'}
      </div>
    `);

    $('#useThisLot').addEventListener('click', closeModal);
    $('#historyLink').addEventListener('click', closeModal);

    const discard = $('#discardLot');
    if (discard) {
      discard.addEventListener('click', async () => {
        if (!window.confirm(`${lot.lot_id}（${lot.product_name}）を「廃棄」にします。よろしいですか？`)) return;
        try {
          await db.setLotStatus(lot.id, '廃棄');
          closeModal();
          toast('廃棄にしました。');
          route();
        } catch (err) { toast(err.message, 'error'); }
      });
    }
    const restore = $('#restoreLot');
    if (restore) {
      restore.addEventListener('click', async () => {
        try {
          await db.setLotStatus(lot.id, '使用中');
          closeModal();
          toast('使用中に戻しました。');
          route();
        } catch (err) { toast(err.message, 'error'); }
      });
    }
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ---------------------------------------------------------------- 農薬登録 */
async function viewRegister(root, params, id) {
  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>農薬登録</h2>
        <p>入荷した容器ごとに1件登録します。ロットIDは入荷年月日から自動で採番されます。既存のExcelがあればまとめて取り込めます。</p>
      </div>
      <div class="spacer"></div>
      <button class="btn" type="button" data-action="import">Excel取込</button>
    </div>

    <div class="card form-card">
      <form id="registerForm" novalidate>
        <div id="regResult" class="form-ok" hidden></div>
        <p class="form-error" id="regError" hidden></p>

        <div class="form-grid">
          <label class="field span-2"><span>品名<span class="req">必須</span></span>
            <input name="product_name" required maxlength="120" placeholder="例：ダコニール1000">
          </label>
          <label class="field span-2"><span>成分／濃度</span>
            <input name="ingredient" maxlength="120" placeholder="例：TPN（ジクロフルアニド）40%">
          </label>
          <label class="field"><span>保管場所</span>
            <input name="storage_location" maxlength="80" placeholder="例：第1倉庫 B-2棚">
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
            <span class="help">kg / L は拠点で統一してください。この値が現在在庫量の初期値になります。</span>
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
      storage_location: form.storage_location.value.trim(),
      container_type: form.container_type.value.trim(),
      arrival_date: form.arrival_date.value,
      expiry_date: form.expiry_date.value,
      initial_weight: Number(form.initial_weight.value),
      current_weight: Number(form.initial_weight.value),
    };

    if (!payload.product_name) { errEl.textContent = '品名を入力してください。'; errEl.hidden = false; return; }
    if (!payload.arrival_date || !payload.expiry_date) { errEl.textContent = '入荷年月日と有効期限を入力してください。'; errEl.hidden = false; return; }
    if (payload.expiry_date < payload.arrival_date) { errEl.textContent = '有効期限は入荷年月日以降にしてください。'; errEl.hidden = false; return; }
    if (!(payload.initial_weight > 0)) { errEl.textContent = '入荷重量は0より大きい値を入力してください。'; errEl.hidden = false; return; }

    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const lot = await db.createPesticide(payload);
      okEl.innerHTML = `ロットID「<strong>${esc(lot.lot_id)}</strong>」で登録しました（現在重量 ${num(lot.current_weight)}）。<a href="#/inventory">一覧で確認する</a>`;
      okEl.hidden = false;
      toast(`ロットID ${lot.lot_id} で登録しました。`);
      form.reset();
      form.arrival_date.value = todayISO();
      form.arrival_seq.value = '自動採番';
      form.product_name.focus();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      button.disabled = false;
    }
  });
}

/* ---------------------------------------------------------------- 使用履歴入力 */
async function viewUsageNew(root, params, id) {
  const lots = await db.fetchLotsForUsage();
  if (id !== state.renderId) return;
  state.cache.lots = lots;

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>使用履歴入力</h2>
        <p>作業前後の重量を入れると使用量が自動計算され、在庫がその場で更新されます。</p>
      </div>
      <div class="spacer"></div>
      <a class="btn" href="#/usage">使用履歴一覧</a>
    </div>

    ${lots.length ? '' : '<div class="card empty"><strong>選択できるロットがありません</strong>先に農薬を登録してください。</div>'}

    <div class="card form-card">
      <form id="usageForm" novalidate>
        <div id="usageResult" class="form-ok" hidden></div>
        <p class="form-error" id="usageError" hidden></p>

        <label class="field" style="margin-bottom:14px"><span>ロットID<span class="req">必須</span></span>
          <select name="pesticide_id" required>
            <option value="">— 選択してください —</option>
            ${lots.map((l) => `<option value="${esc(l.id)}"${l.id === params.lot ? ' selected' : ''}>
              ${esc(l.lot_id)} ｜ ${esc(l.product_name)}（残 ${num(l.current_weight)} / 期限 ${dateJP(l.expiry_date)}）
            </option>`).join('')}
          </select>
        </label>
        <div id="lotPreview" class="lot-preview" hidden></div>

        <div class="form-grid">
          <label class="field"><span>使用年月日<span class="req">必須</span></span>
            <input type="date" name="usage_date" required value="${todayISO()}" max="${todayISO()}">
          </label>
          <label class="field"><span>作業者<span class="req">必須</span></span>
            <input name="worker" required maxlength="60" placeholder="例：佐藤 健一">
          </label>
          <label class="field"><span>作業前重量<span class="req">必須</span></span>
            <input type="number" name="weight_before" required min="0.001" step="0.001" placeholder="例：1.000">
          </label>
          <label class="field"><span>作業後重量<span class="req">必須</span></span>
            <input type="number" name="weight_after" required min="0" step="0.001" placeholder="例：0.700">
          </label>
          <label class="field"><span>確認者</span>
            <input name="checker" maxlength="60" placeholder="例：山田 正">
          </label>
          <label class="field"><span>使用量（自動計算）</span>
            <input name="used_display" readonly value="—">
          </label>
          <label class="field span-2"><span>備考</span>
            <textarea name="remarks" maxlength="500" placeholder="圃場・作物・希釈倍率など"></textarea>
          </label>
        </div>

        <div class="form-actions">
          <button class="btn btn-primary" type="submit"${lots.length ? '' : ' disabled'}>記録する</button>
          <a class="btn btn-ghost" href="#/inventory">一覧を見る</a>
        </div>
      </form>
    </div>
  `;

  const form = $('#usageForm', root);
  const preview = $('#lotPreview', root);
  const currentLot = () => lots.find((l) => l.id === form.pesticide_id.value);

  function refreshPreview() {
    const lot = currentLot();
    if (!lot) { preview.hidden = true; return; }
    preview.hidden = false;
    preview.innerHTML = `<span class="mono">${esc(lot.lot_id)}</span>
      <strong>${esc(lot.product_name)}</strong>
      <span class="muted">現在重量 ${num(lot.current_weight)}</span>
      <span class="spacer"></span>
      ${daysCell(lot.days_left)}`;
    if (!form.weight_before.value) form.weight_before.value = Number(lot.current_weight).toFixed(3);
    recalc();
  }

  function recalc() {
    const before = Number(form.weight_before.value);
    const after = Number(form.weight_after.value);
    const ready = form.weight_before.value !== '' && form.weight_after.value !== '';
    const used = ready ? before - after : NaN;
    form.used_display.value = Number.isFinite(used) ? used.toFixed(3) : '—';
    form.used_display.style.color = Number.isFinite(used) && used < 0 ? 'var(--red)' : '';
  }

  form.pesticide_id.addEventListener('change', refreshPreview);
  form.weight_before.addEventListener('input', recalc);
  form.weight_after.addEventListener('input', recalc);
  refreshPreview();

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errEl = $('#usageError');
    const okEl = $('#usageResult');
    errEl.hidden = true;
    okEl.hidden = true;

    const lot = currentLot();
    if (!lot) { errEl.textContent = 'ロットIDを選択してください。'; errEl.hidden = false; return; }

    const before = Number(form.weight_before.value);
    const after = Number(form.weight_after.value);
    if (!form.worker.value.trim()) { errEl.textContent = '作業者を入力してください。'; errEl.hidden = false; return; }
    if (!(before > 0)) { errEl.textContent = '作業前重量は0より大きい値を入力してください。'; errEl.hidden = false; return; }
    if (after > before) { errEl.textContent = '作業後重量が作業前重量を上回っています。重量を確認してください。'; errEl.hidden = false; return; }
    if (after > Number(lot.current_weight)) {
      errEl.textContent = `作業後重量が現在重量（${num(lot.current_weight)}）を上回っています。`;
      errEl.hidden = false;
      return;
    }

    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const result = await db.createUsage({
        pesticide_id: lot.id,
        usage_date: form.usage_date.value,
        worker: form.worker.value.trim(),
        checker: form.checker.value.trim(),
        weight_before: before,
        weight_after: after,
        remarks: form.remarks.value.trim(),
      });
      okEl.innerHTML = `記録しました。使用量 <strong>${num(result.used_weight)}</strong> ／ ${esc(lot.lot_id)} の在庫は <strong>${num(result.weight_after)}</strong> になりました。`;
      okEl.hidden = false;
      toast('使用履歴を記録しました。');
      form.remarks.value = '';
      form.checker.value = '';
      form.weight_after.value = '';
      form.used_display.value = '—';
      const refreshed = await db.fetchLotsForUsage();
      const updated = refreshed.find((l) => l.id === lot.id);
      if (updated) {
        form.weight_before.value = Number(updated.current_weight).toFixed(3);
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      button.disabled = false;
    }
  });
}

/* ---------------------------------------------------------------- 使用履歴一覧 */
async function viewUsage(root, params, id) {
  const filters = { from: params.from || '', to: params.to || '', worker: params.worker || '', product: params.product || '' };
  const items = await db.fetchUsage(filters);
  if (id !== state.renderId) return;
  state.cache.usage = items;

  const totalUsed = items.reduce((sum, u) => sum + Number(u.used_weight || 0), 0);

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>使用履歴一覧</h2>
        <p>期間・作業者・品名で絞り込めます。使用量は「作業前重量 − 作業後重量」です。</p>
      </div>
      <div class="spacer"></div>
      <a class="btn btn-primary" href="#/usage/new">使用を記録</a>
    </div>

    <form class="filters" id="usageFilters">
      <label class="field"><span>開始日</span><input type="date" name="from" value="${esc(filters.from)}"></label>
      <label class="field"><span>終了日</span><input type="date" name="to" value="${esc(filters.to)}"></label>
      <label class="field"><span>作業者</span><input type="search" name="worker" value="${esc(filters.worker)}" placeholder="部分一致"></label>
      <label class="field grow"><span>品名</span><input type="search" name="product" value="${esc(filters.product)}" placeholder="部分一致"></label>
      <div class="actions">
        <button class="btn btn-sm btn-primary" type="submit">検索</button>
        <a class="btn btn-sm btn-ghost" href="#/usage">解除</a>
      </div>
    </form>

    <p class="count-line">${items.length} 件 ／ 使用量合計 ${num(totalUsed)}</p>

    ${items.length ? `<div class="table-wrap"><table class="data">
      <thead><tr>
        <th>使用年月日</th><th>ロットID</th><th>品名</th><th>作業者</th>
        <th style="text-align:right">使用量</th><th style="text-align:right">在庫量</th>
        <th>確認者</th><th style="width:64px"></th>
      </tr></thead>
      <tbody>${items.map((u) => `
        <tr>
          <td class="mono" data-label="使用年月日">${dateJP(u.usage_date)}</td>
          <td class="mono" data-label="ロットID">${esc(u.lot_id)}</td>
          <td class="strong" data-label="品名">${esc(u.product_name)}</td>
          <td data-label="作業者">${esc(u.worker)}</td>
          <td class="num" data-label="使用量">${num(u.used_weight)}</td>
          <td class="num" data-label="在庫量">${num(u.stock_weight)}</td>
          <td data-label="確認者">${esc(u.checker || '—')}</td>
          <td style="text-align:right"><button class="btn btn-sm btn-ghost" data-edit="${esc(u.id)}" type="button">修正</button></td>
        </tr>`).join('')}</tbody></table></div>`
      : '<div class="card empty"><strong>該当する使用履歴がありません</strong>条件を変えるか、使用を記録してください。</div>'}
  `;

  $('#usageFilters', root).addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const query = new URLSearchParams();
    ['from', 'to', 'worker', 'product'].forEach((key) => {
      const value = form[key].value.trim();
      if (value) query.set(key, value);
    });
    const qs = query.toString();
    location.hash = `#/usage${qs ? `?${qs}` : ''}`;
  });

  $$('[data-edit]', root).forEach((btn) => {
    btn.addEventListener('click', () => {
      const usage = items.find((u) => u.id === btn.dataset.edit);
      if (usage) openUsageEdit(usage);
    });
  });
}

function openUsageEdit(usage) {
  openModal(`使用履歴を修正（${usage.lot_id}）`, `
    <form id="usageEditForm" novalidate>
      <div class="lot-preview">
        <span class="mono">${esc(usage.lot_id)}</span>
        <strong>${esc(usage.product_name)}</strong>
        <span class="muted">入荷重量 ${num(usage.initial_weight)}</span>
      </div>
      <p class="form-error" id="usageEditError" hidden></p>
      <div class="form-grid">
        <label class="field"><span>使用年月日</span><input type="date" name="usage_date" value="${esc(usage.usage_date)}" max="${todayISO()}"></label>
        <label class="field"><span>作業者</span><input name="worker" value="${esc(usage.worker)}" maxlength="60"></label>
        <label class="field"><span>作業前重量</span><input type="number" step="0.001" min="0.001" name="weight_before" value="${esc(usage.weight_before)}"></label>
        <label class="field"><span>作業後重量</span><input type="number" step="0.001" min="0" name="weight_after" value="${esc(usage.weight_after)}"></label>
        <label class="field"><span>確認者</span><input name="checker" value="${esc(usage.checker)}" maxlength="60"></label>
        <label class="field"><span>使用量（自動）</span><input readonly value="${num(usage.used_weight)}"></label>
        <label class="field span-2"><span>備考</span><textarea name="remarks" maxlength="500">${esc(usage.remarks)}</textarea></label>
      </div>
      <p style="font-size:11px;color:var(--ink-3);margin:0 0 12px">保存すると、このロットの現在重量と状態が自動で再計算されます。</p>
      <div class="form-actions">
        <button class="btn btn-primary" type="submit">保存する</button>
        <button class="btn btn-ghost" type="button" id="usageEditCancel">取消</button>
      </div>
    </form>
  `);

  $('#usageEditCancel').addEventListener('click', closeModal);
  $('#usageEditForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const errEl = $('#usageEditError');
    errEl.hidden = true;
    try {
      await db.updateUsage(usage.id, {
        usage_date: form.usage_date.value,
        worker: form.worker.value.trim(),
        checker: form.checker.value.trim(),
        weight_before: Number(form.weight_before.value),
        weight_after: Number(form.weight_after.value),
        remarks: form.remarks.value.trim(),
      });
      closeModal();
      toast('使用履歴を修正しました。在庫を再計算しました。');
      route();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });
}

/* ---------------------------------------------------------------- CSV出力 */
async function viewExport(root, params, id) {
  const { master, usage } = await db.fetchAllForExport();
  if (id !== state.renderId) return;
  state.cache.export = { master, usage };

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>CSV出力</h2>
        <p>Excel でそのまま開ける形式（UTF-8 BOM付き）で保存します。</p>
      </div>
    </div>

    <div class="tile-grid">
      <section class="card tile">
        <h3>農薬マスター</h3>
        <p>${master.length} 件 ／ 品名・成分／濃度・保管場所・保管容器・入荷年月日・枝番・ロットID・有効期限・入荷重量・現在重量・状態</p>
        <div class="row">
          <button class="btn" data-export="master" type="button">CSVを保存</button>
        </div>
      </section>

      <section class="card tile">
        <h3>使用履歴</h3>
        <p>${usage.length} 件 ／ 使用年月日・ロットID・品名・作業者・作業前重量・作業後重量・使用量・在庫量・確認者・備考</p>
        <div class="row">
          <button class="btn" data-export="usage" type="button">CSVを保存</button>
        </div>
      </section>
    </div>

    <section class="panel" style="margin-top:18px">
      <div class="panel-head"><h3>出力される内容</h3><span class="hint">先頭3行のプレビュー</span></div>
      <div class="panel-body">
        <p style="font-size:12px;color:var(--ink-2);margin:0 0 8px">農薬マスター</p>
        ${preview(masterExport(master).slice(0, 3))}
        <p style="font-size:12px;color:var(--ink-2);margin:16px 0 8px">使用履歴</p>
        ${preview(usageExport(usage).slice(0, 3))}
      </div>
    </section>

    <section class="panel" style="margin-top:18px">
      <div class="panel-head"><h3>バックアップについて</h3></div>
      <div class="panel-body" style="font-size:12.5px;color:var(--ink-2)">
        <p style="margin:0 0 6px">CSV は帳簿・報告用です。システム全体のバックアップは Supabase 側で取得します。</p>
        <p style="margin:0">Supabase ダッシュボード → <strong>Database</strong> → <strong>Backups</strong> で日次バックアップを確認できます（有料プラン）。無料プランでは <code>pg_dump</code> を手元で実行してください。手順は README の「バックアップ方法」に記載しています。</p>
      </div>
    </section>
  `;

  $$('[data-export]', root).forEach((btn) => {
    btn.addEventListener('click', () => {
      const stamp = todayISO().replace(/-/g, '');
      if (btn.dataset.export === 'master') {
        downloadCsv(`pesticide_master_${stamp}.csv`, toCsv(masterExport(master).columns ? masterColumns() : [], master));
      } else {
        downloadCsv(`pesticide_usage_${stamp}.csv`, toCsv(usageColumns(), usage));
      }
      toast('CSVを保存しました。');
    });
  });
}

function masterColumns() {
  return [
    { label: 'ロットID', value: 'lot_id' },
    { label: '品名', value: 'product_name' },
    { label: '成分／濃度', value: 'ingredient' },
    { label: '保管場所', value: 'storage_location' },
    { label: '保管容器', value: 'container_type' },
    { label: '入荷年月日', value: 'arrival_date' },
    { label: '枝番', value: (r) => String(r.arrival_seq).padStart(3, '0') },
    { label: '有効期限', value: 'expiry_date' },
    { label: '入荷重量', value: 'initial_weight' },
    { label: '現在重量', value: 'current_weight' },
    { label: '状態', value: 'status' },
    { label: '残日数', value: 'days_left' },
    { label: '登録日時', value: (r) => String(r.created_at).slice(0, 19).replace('T', ' ') },
    { label: '更新日時', value: (r) => String(r.updated_at).slice(0, 19).replace('T', ' ') },
  ];
}

function usageColumns() {
  return [
    { label: '使用年月日', value: 'usage_date' },
    { label: 'ロットID', value: 'lot_id' },
    { label: '品名', value: 'product_name' },
    { label: '作業者', value: 'worker' },
    { label: '作業前重量', value: 'weight_before' },
    { label: '作業後重量', value: 'weight_after' },
    { label: '使用量', value: 'used_weight' },
    { label: '在庫量', value: 'stock_weight' },
    { label: '確認者', value: 'checker' },
    { label: '備考', value: 'remarks' },
    { label: '登録日時', value: (r) => String(r.created_at).slice(0, 19).replace('T', ' ') },
  ];
}

function masterExport(rows) { return rows; }
function usageExport(rows) { return rows; }

function preview(rows) {
  if (!rows.length) return '<div class="empty" style="padding:16px">データがありません。</div>';
  const columns = rows === state.cache.export.master ? masterColumns() : usageColumns();
  return `<div class="table-wrap"><table class="data" style="min-width:0">
    <thead><tr>${columns.slice(0, 6).map((c) => `<th>${esc(c.label)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${columns.slice(0, 6).map((c) => `<td>${esc(typeof c.value === 'function' ? c.value(r) : r[c.value])}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>`;
}

/* ---------------------------------------------------------------- 初期化 */
$('#modalClose').addEventListener('click', closeModal);
$('#modal').addEventListener('click', (event) => { if (event.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeModal(); });

async function boot() {
  if (!db.isConfigured) {
    $('#boot').hidden = true;
    $('#setupNotice').hidden = false;
    return;
  }
  try {
    const session = await db.getSession();
    if (session) {
      state.session = session;
      showApp();
      if (!location.hash) location.hash = '#/dashboard';
      await route();
    } else {
      renderAuth();
    }
  } catch (err) {
    renderAuth();
    $('#authError').textContent = err.message;
    $('#authError').hidden = false;
  }

  db.onAuthChange((session) => {
    state.session = session;
    if (!session) {
      $('#app').hidden = true;
      renderAuth();
    }
  });
}

console.info(`農薬在庫管理システム v${APP_VERSION}`);
boot();

/* ---------------------------------------------------------------- Excel一括取込 */
const impState = { mod: null, parsed: null, busy: false };

async function openImport() {
  openModal('Excel一括取込', `
    <ol class="imp-steps" id="impSteps">
      <li class="is-on"><b>1</b>ファイル選択</li>
      <li><b>2</b>プレビュー</li>
      <li><b>3</b>登録結果</li>
    </ol>
    <div id="impBody"><div class="empty">読み込んでいます…</div></div>
  `, { wide: true });

  if (!impState.mod) {
    try {
      impState.mod = await import('./excel.js');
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
  const startRow = impState.mod ? impState.mod.DATA_START_ROW : 5;
  $('#impBody').innerHTML = `
    <div class="drop" id="impDrop">
      <strong>Excel ファイル（.xlsx / .xls）を選択</strong>
      <p>シート「<b>農薬リスト</b>」の<b>${startRow}行目</b>から読み込みます。ここへのドラッグ＆ドロップも使えます。<br><span class="imp-hint">.xlsx / .xls ・ 20MBまで ・ プレビューは先頭200行</span></p>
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
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) handleImportFile(file);
  });
  $('#impTpl').addEventListener('click', downloadImportTemplate);
}

async function handleImportFile(file) {
  if (!file || impState.busy) return;
  const showError = (message) => {
    const el = $('#impError');
    if (!el) { toast(message, 'err'); return; }
    el.textContent = message;
    el.hidden = false;
  };
  if (!/\.(xlsx|xls)$/i.test(file.name)) { showError('Excel ファイル（.xlsx / .xls）を選択してください。'); return; }
  if (file.size > 20 * 1024 * 1024) { showError('ファイルサイズが20MBを超えています。'); return; }

  const xls = impState.mod;
  const errEl = $('#impError');
  if (errEl) errEl.hidden = true;
  impStep(2);
  $('#impBody').innerHTML = '<div class="empty">シートを読み込んでいます…</div>';

  try {
    const parsed = await xls.parseFile(file);
    if (!parsed.totalRows) throw new Error(`シート「${parsed.sheetName}」の${xls.DATA_START_ROW}行目以降にデータがありません。`);
    const dates = xls.arrivalDates(parsed.records);
    const seqMap = dates.length ? await db.fetchLotSeqMap(dates) : {};
    xls.applyLotIds(parsed.records, seqMap);
    impState.parsed = parsed;
    renderImportPreview();
  } catch (err) {
    renderImportPick();
    impStep(1);
    showError(err.message);
  }
}

function renderImportPreview() {
  impStep(2);
  const parsed = impState.parsed;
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

  const skipNote = parsed.errorCount
    ? `エラー ${parsed.errorCount} 行はスキップします（赤い行）。`
    : 'すべての行を登録できます。';

  $('#impBody').innerHTML = `
    <div class="imp-sum">
      <div><span>ファイル</span><strong style="font-family:var(--mono);font-size:11.5px">${esc(parsed.fileName || '')}</strong></div>
      <div><span>シート</span><strong style="font-size:12.5px">${esc(parsed.sheetName)}</strong></div>
      <div><span>読込行</span><strong>${parsed.totalRows}<em>行</em></strong></div>
      <div><span>登録対象</span><strong>${parsed.validCount}<em>件</em></strong></div>
      <div><span>スキップ</span><strong style="color:${parsed.errorCount ? 'var(--red)' : 'var(--ink-3)'}">${parsed.errorCount}<em>行</em></strong></div>
    </div>

    <div class="imp-scroll">
      <table class="data imp-table">
        <thead>
          <tr><th>行</th><th>農薬名</th><th>所在</th><th>単位</th><th>購入年月日</th><th>有効期限</th><th>購入時</th><th>棚卸時</th><th>ロットID</th><th>判定</th></tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
    </div>
    ${hidden > 0 ? `<p class="imp-note">プレビューは先頭200行まで表示しています（残り ${hidden} 行も取り込み対象です）。</p>` : ''}
    <p class="imp-note">
      ${skipNote}
      ロットIDは入荷日ごとに <b>LOT-YYYYMMDD-0001</b> の連番で採番します（既存の取込分があれば続きの番号）。
      状態は棚卸時重量が0より大きければ「未使用」、0なら「使用済」で登録します。
    </p>
    <p class="form-error" id="impError2" hidden></p>
    <div class="form-actions">
      <button class="btn btn-primary" type="button" id="impRun" ${parsed.validCount ? '' : 'disabled'}>${parsed.validCount}件を登録する</button>
      <button class="btn btn-ghost" type="button" id="impBack">別のファイルを選ぶ</button>
    </div>
  `;

  $('#impBack').addEventListener('click', () => { impState.parsed = null; renderImportPick(); });
  $('#impRun').addEventListener('click', runImport);
}

async function runImport() {
  if (impState.busy) return;
  const xls = impState.mod;
  const payload = xls.toPayload(impState.parsed.records);
  if (!payload.length) return;
  impState.busy = true;
  const button = $('#impRun');
  button.disabled = true;
  button.textContent = '登録しています…';
  const errEl = $('#impError2');
  if (errEl) errEl.hidden = true;
  try {
    const result = await db.createPesticidesBulk(payload);
    impState.busy = false;
    renderImportResult(result.done, result.failed);
  } catch (err) {
    impState.busy = false;
    button.disabled = false;
    button.textContent = `${payload.length}件を登録する`;
    if (errEl) { errEl.textContent = err.message; errEl.hidden = false; } else { toast(err.message, 'err'); }
  }
}

function renderImportResult(done, failed) {
  impStep(3);
  const parsed = impState.parsed;
  const skipped = parsed ? parsed.records.filter((record) => !record.valid) : [];
  const skipTotal = skipped.length + failed.length;

  const failedByLot = new Map(failed.map((item) => [item.row.lot_id, item.message]));
  const reasons = [
    ...skipped.map((record) => ({
      rowNo: record.rowNo,
      name: record.data.product_name,
      lot: '—',
      why: record.errors.join(' / '),
    })),
    ...failed.map((item) => ({
      rowNo: '—',
      name: item.row.product_name,
      lot: item.row.lot_id,
      why: item.message,
    })),
  ];

  const reasonTable = reasons.length ? `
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
    </div>` : '';

  $('#impBody').innerHTML = `
    <div class="imp-sum">
      <div><span>登録できた件数</span><strong style="color:var(--pine)">${done.length}<em>件</em></strong></div>
      <div><span>スキップ</span><strong style="color:${skipTotal ? 'var(--red)' : 'var(--ink-3)'}">${skipTotal}<em>行</em></strong></div>
      <div><span>ファイル</span><strong style="font-size:11.5px">${esc(parsed ? parsed.fileName : '')}</strong></div>
    </div>
    <p class="imp-note">${done.length}件を登録しました。${failedByLot.size ? 'データベース側で受け付けられなかった行は下に表示しています。' : ''}</p>
    ${reasonTable}
    <div class="form-actions">
      <a class="btn btn-primary" href="#/inventory">農薬一覧で確認する</a>
      <button class="btn btn-ghost" type="button" id="impAgain">続けて取り込む</button>
    </div>
  `;

  const again = $('#impAgain');
  if (again) again.addEventListener('click', () => { impState.parsed = null; renderImportPick(); });
  if (done.length) toast(`${done.length}件を取り込みました。`);
}

async function downloadImportTemplate() {
  try {
    const xls = impState.mod;
    const XLSX = await xls.loadXlsx();
    const bytes = xls.buildTemplate(XLSX);
    const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = '農薬取込テンプレート.xlsx';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  } catch (err) {
    toast(err.message, 'err');
  }
}

document.addEventListener('click', (event) => {
  const trigger = event.target.closest('[data-action="import"]');
  if (trigger) {
    event.preventDefault();
    openImport();
    return;
  }
  if (event.target.closest('#modal [href^="#/"]')) closeModal();
});
