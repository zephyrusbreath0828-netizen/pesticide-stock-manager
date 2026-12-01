# Vercel デプロイ手順書（v1.1.0）

このアプリはビルド不要の静的サイトです。`index.html` を配信するだけで動きます。

## 方法A：GitHub 経由（おすすめ）

1. 展開したフォルダを Git リポジトリにして push します。

```bash
cd pesticide-stock-manager-v1.1.0
git init
git add .
git commit -m "農薬在庫管理システム v1.1.0"
git branch -M main
git remote add origin https://github.com/<your-account>/pesticide-stock-manager.git
git push -u origin main
```

2. https://vercel.com → **Add New → Project** → リポジトリを選択。
3. 設定は次のとおり。

| 項目 | 値 |
| --- | --- |
| Framework Preset | Other |
| Build Command | （空欄） |
| Output Directory | （空欄） |
| Install Command | （空欄） |

4. **Deploy** を押します。数十秒で URL が発行されます。

## 方法B：Vercel CLI

```bash
npm i -g vercel
cd pesticide-stock-manager-v1.1.0
vercel        # プレビュー
vercel --prod # 本番
```

## 方法C：ドラッグ＆ドロップ

Vercel の **Add New → Project → Deploy without Git** でフォルダをそのままアップロードする方法もあります（`vercel.json` が反映されます）。

## vercel.json（CSP）

同梱の `vercel.json` で次のセキュリティヘッダーを設定しています。

```json
{
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "Content-Security-Policy", "value": "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; connect-src 'self' https://*.supabase.co wss://*.supabase.co; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'" }
      ]
    }
  ]
}
```

- `script-src` に `https://cdn.jsdelivr.net` を入れているのは、Supabase の JavaScript クライアント（ESM）を CDN から読み込むためです。
- 自前でホストする場合は `js/vendor/supabase-js.js` に置き換え、CSP から `cdn.jsdelivr.net` を外してください。
- `connect-src` は Supabase の URL に合わせてください（プロジェクトを変えた場合は書き換え）。

## デプロイ後の確認

1. 発行 URL を開く → ログイン画面が出る。
2. ログイン → ダッシュボードが表示される。
3. 防除記録を1件保存 → 使用履歴が増え、在庫が減る。
4. **CSV・帳票出力** で CSV / Excel / PDF が出る。

## 注意点

- ブラウザで直接 `index.html` を開く（`file://`）と、ES モジュールの読み込み制限で動きません。必ず HTTP で配信してください。
- 環境変数は使いません（接続情報は `js/config.js` に直接記述）。設定を環境ごとに変えたい場合は、ビルド時に `js/config.js` を差し替える運用にしてください。
- アクセス制限をかけたい場合は、Vercel の **Deployment Protection**（パスワード保護）を併用してください。
