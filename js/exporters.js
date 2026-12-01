/**
 * 出力（CSV / Excel / PDF）
 *
 * CSV  : BOM 付き UTF-8（Excel でそのまま開ける）
 * Excel: 同梱の SheetJS で .xlsx を生成（複数シート可）
 * PDF  : 印刷用レイアウトを組み立ててブラウザの印刷（PDFとして保存）を呼ぶ
 */
import { loadXlsx } from './excel.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const pad = (n) => String(n).padStart(2, '0');
export const stamp = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
const dateJP = (d = new Date()) => `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;

function valueOf(column, row) {
  if (typeof column.value === 'function') return column.value(row);
  return row[column.value];
}

/* ------------------------------------------------------------------ CSV */
export function toCsv(columns, rows) {
  const quote = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [columns.map((c) => quote(c.label)).join(',')];
  for (const row of rows) {
    lines.push(columns.map((c) => quote(valueOf(c, row))).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadCsv(filename, columns, rows) {
  downloadBlob(filename, new Blob([toCsv(columns, rows)], { type: 'text/csv;charset=utf-8' }));
}

/* ------------------------------------------------------------------ Excel */
export async function downloadExcel(filename, sheets) {
  const XLSX = await loadXlsx();
  const wb = XLSX.utils.book_new();

  for (const sheet of sheets) {
    const header = sheet.columns.map((c) => c.label);
    const body = sheet.rows.map((row) => sheet.columns.map((c) => {
      const v = valueOf(c, row);
      if (v === null || v === undefined || v === '') return '';
      if (c.type === 'number') {
        const n = Number(v);
        return Number.isFinite(n) ? n : '';
      }
      return String(v);
    }));
    const ws = XLSX.utils.aoa_to_sheet([header, ...body]);
    ws['!cols'] = sheet.columns.map((c) => ({ wch: c.width || Math.min(30, Math.max(10, c.label.length * 2 + 2)) }));
    if (sheet.rows.length) ws['!autofilter'] = { ref: `A1:${XLSX.utils.encode_col(sheet.columns.length - 1)}${body.length + 1}` };
    XLSX.utils.book_append_sheet(wb, ws, sheet.name.slice(0, 31));
  }

  if (sheets.length > 1) {
    const info = XLSX.utils.aoa_to_sheet([
      ['農薬在庫管理システム', '帳票出力'],
      ['出力日', dateJP()],
      ['シート', sheets.map((s) => s.name).join(' / ')],
    ]);
    info['!cols'] = [{ wch: 18 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(wb, info, '出力情報');
  }

  const bytes = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  downloadBlob(filename, new Blob([bytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }));
}

/* ------------------------------------------------------------------ PDF（印刷） */
function tableHtml(columns, rows, { align = [] } = {}) {
  const head = columns.map((c, i) => `<th class="${align[i] === 'right' ? 'ta-r' : ''}">${esc(c.label)}</th>`).join('');
  const body = rows.map((row) => `<tr>${columns.map((c, i) => {
    const v = valueOf(c, row);
    return `<td class="${align[i] === 'right' ? 'ta-r' : ''}">${esc(v === null || v === undefined ? '' : v)}</td>`;
  }).join('')}</tr>`).join('');
  return `<table class="print-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/**
 * 印刷（= PDF保存）用のドキュメントを組み立てて印刷ダイアログを開く。
 * html を渡すとその HTML をそのまま刷る（防除記録の記録書など）。
 */
export function printDocument({
  title, subtitle = '', meta = [], columns = [], rows = [], html = '',
  landscape = false, align = [], note = '',
}) {
  const doc = document.getElementById('printDoc');
  if (!doc) return;

  const metaHtml = meta.length
    ? `<div class="print-meta">${meta.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>`
    : '';

  doc.innerHTML = `
    <div class="print-sheet${landscape ? ' is-landscape' : ''}">
      <header class="print-head">
        <div>
          <h1>${esc(title)}</h1>
          ${subtitle ? `<p>${esc(subtitle)}</p>` : ''}
        </div>
        <div class="print-brand">農薬在庫管理システム</div>
      </header>
      ${metaHtml}
      ${html || tableHtml(columns, rows, { align })}
      ${note ? `<p class="print-note">${esc(note)}</p>` : ''}
      <footer class="print-foot">
        <span>出力日：${dateJP()}</span>
        <span>${esc(document.title || '農薬在庫管理システム')} ／ v1.1.0</span>
      </footer>
    </div>`;

  document.body.classList.add('is-printing');
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    document.body.classList.remove('is-printing');
    window.removeEventListener('afterprint', cleanup);
    setTimeout(() => { if (!document.body.classList.contains('is-printing')) doc.innerHTML = ''; }, 1200);
  };
  window.addEventListener('afterprint', cleanup);
  setTimeout(() => {
    window.print();
    setTimeout(cleanup, 1500);
  }, 80);
}
