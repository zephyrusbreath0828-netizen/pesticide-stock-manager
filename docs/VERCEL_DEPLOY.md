# 配信手順（管理者向け）

このアプリはビルド不要の静的サイトです。`index.html` を配信するだけで動きます。

## 方法A：GitHub 経由（おすすめ）

```bash
cd pesticide-stock-manager-v1.1.1
git init && git add . && git commit -m "農薬在庫管理システム v1.1.1"
git branch -M main
git remote add origin https://github.com/<your-account>/pesticide-stock-manager.git
git push -u origin main
```

1. https://vercel.com → **Add New → Project** → リポジトリを選択。
2. Framework Preset：Other ／ Build Command・Output Directory：空欄。
3. **Deploy**。

## 方法B：Vercel CLI

```bash
npm i -g vercel
vercel        # プレビュー
vercel --prod # 本番
```

## 方法C：ドラッグ＆ドロップ

**Add New → Project → Deploy without Git** でフォルダをそのままアップロードします。

## セキュリティヘッダー（vercel.json）

`vercel.json` で CSP などのヘッダーを設定済みです。

- `script-src` に `https://cdn.jsdelivr.net` を許可（Supabase の JavaScript クライアントを CDN から読み込むため）
- `connect-src` に `https://*.supabase.co` と `wss://*.supabase.co`（Realtime 用）
- プロジェクトを移設した場合も、`*.supabase.co` のままで追加変更は不要です

## 注意点

- `index.html` を `file://` で直接開くと ES モジュールの制限で動きません。必ず HTTP 配信してください。
- 環境変数は使いません（接続情報は `js/env.js` に同梱）。
- アクセス制限をかけたい場合は Vercel の **Deployment Protection**（パスワード保護）を併用してください。
