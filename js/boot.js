/**
 * 起動ガード（v1.3.4）
 *
 * CSP（script-src 'self'）環境で動作させるため、インライン script ではなく
 * 外部ファイルとして読み込む。app.js より先に読み込むこと。
 *
 * ・モジュールの読み込み／評価失敗を捕捉してエラー表示（無限ローディング禁止）
 * ・window.onerror / unhandledrejection も監視
 * ・8秒たっても画面が切り替わらない場合は停止とみなす
 */
(function () {
  'use strict';

  var shown = false;

  function startBootWatch() {
    var boot = document.getElementById('boot');
    if (!boot) return;

    function fail(msg, detail) {
      if (shown) return;
      shown = true;
      boot.hidden = false;
      boot.classList.add('boot-error');
      boot.innerHTML = ''
        + '<div class="boot-card">'
        + '<h2>アプリを起動できませんでした</h2>'
        + '<p class="boot-msg"></p>'
        + '<p class="boot-detail"></p>'
        + '<button type="button" class="btn btn-primary" id="bootReload">再読み込み</button>'
        + '</div>';
      boot.querySelector('.boot-msg').textContent = msg || 'JavaScript の読み込みに失敗しました。';
      boot.querySelector('.boot-detail').textContent = detail || '';
      var btn = document.getElementById('bootReload');
      if (btn) btn.addEventListener('click', function () { location.reload(); });
      console.error('[boot] 起動失敗:', msg, detail || '');
    }

    window.__bootFail = fail;

    window.addEventListener('error', function (e) {
      if (e && e.message && /SyntaxError|already been declared|Failed to (fetch|load)|Importing a module|Content Security Policy/i.test(e.message)) {
        fail('JavaScript のエラー: ' + e.message, e.filename ? e.filename + ':' + e.lineno : '');
      }
    });

    window.addEventListener('unhandledrejection', function (e) {
      var r = e && e.reason;
      var msg = r && (r.message || String(r));
      if (msg && /import|module|fetch|Failed to load|Security Policy/i.test(msg)) {
        fail('読み込みエラー: ' + msg, '');
      }
    });

    setTimeout(function () {
      if (shown) return;
      var stillBoot = document.getElementById('boot');
      var appVisible = document.getElementById('app') && !document.getElementById('app').hidden;
      var authVisible = document.getElementById('auth') && !document.getElementById('auth').hidden;
      if (stillBoot && !stillBoot.hidden && !appVisible && !authVisible) {
        fail('起動が完了しませんでした（8秒経過）。', 'ブラウザのコンソール（F12）にエラーが出ていないか確認してください。');
      }
    }, 8000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startBootWatch);
  else startBootWatch();
})();
