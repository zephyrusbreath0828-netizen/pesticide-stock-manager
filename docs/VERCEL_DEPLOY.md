# Vercel デプロイ手順

このアプリは「静的ファイル（HTML/CSS/JS）」だけで動くため、ビルド設定は不要です。
Vercel に置くのは 3 つのフォルダ（`index.html` `css/` `js/`）と補助ファイルのみです。

---

## 0. 前提

- [x] Supabase の設定が完了している（[SUPABASE_SETUP.md](SUPABASE_SETUP.md)）
- [x] `js/config.js` に Supabase の URL と anon キーを書いて、ローカルでログインできる
- [x] Vercel アカウント（無料プランで可）

---

## 1. デプロイ前のチェック

```bash
cd pesticide-stock-manager-v1.0.0
python3 -m http.server 5500
# → http://localhost:5500/ でログイン・一覧・登録・CSV出力まで確認する
```

| 確認項目 | 期待結果 |
|---|---|
| ログイン | ダッシュボードが表示される |
| 農薬一覧 | サンプル5件が並ぶ（シード投入時） |
| 農薬登録 | ロットIDが `YYYYMMDD-001` で採番される |
| 使用履歴入力 | 使用量が自動計算され、在庫が減る |
| CSV出力 | ファイルがダウンロードされる |
| ブラウザのコンソール | 赤いエラーがない |

---

## 2. 方法A: GitHub 経由（おすすめ）

GitHub に push しておくと、以降は push するだけで自動デプロイされます。

### 2-1. リポジトリを作る

```bash
cd pesticide-stock-manager-v1.0.0
git init
git add .
git commit -m "農薬在庫管理システム v1.0.0"
git branch -M main
```

GitHub で空のリポジトリ（例：`pesticide-stock-manager`）を作成し、URL を控えてから:

```bash
git remote add origin https://github.com/<あなたのアカウント>/pesticide-stock-manager.git
git push -u origin main
```

> `js/config.js` には anon キーが入ります。**公開前提のキー**なので push して問題ありません。
> ただし `service_role` キーや DB パスワードは絶対にコミットしないでください。

### 2-2. Vercel に取り込む

1. <https://vercel.com/new> を開く
2. **Import Git Repository** から上のリポジトリを選ぶ
3. 設定は次のとおり（既定のままでほぼ OK）

| 項目 | 値 |
|---|---|
| Framework Preset | **Other** |
| Root Directory | 空欄（リポジトリ直下に `index.html` がある場合） |
| Build Command | 空欄（または `Overridable` のまま） |
| Output Directory | 空欄 |
| Install Command | 空欄 |
| Environment Variables | なし |

4. **Deploy** → 30〜60秒で完了
5. 発行された URL（`https://xxxx.vercel.app`）を控える

---

## 3. 方法B: Vercel CLI

```bash
npm i -g vercel
cd pesticide-stock-manager-v1.0.0
vercel
```

質問はすべて Enter（既定）で進めて構いません。

| 質問 | 回答 |
|---|---|
| Set up and deploy? | `Y` |
| Which scope? | 自分のアカウント |
| Link to existing project? | `N` |
| What's your project's name? | `pesticide-stock-manager` |
| In which directory is your code located? | `./` |
| Want to modify these settings? | `N` |

プレビュー URL が発行されます。本番公開は:

```bash
vercel --prod
```

---

## 4. デプロイ後に必ず行う設定

### 4-1. Supabase に URL を登録（重要）

これを忘れると、確認メールのリンクや認証後の戻り先が `localhost` のままになります。

1. Supabase → **Authentication** → **URL Configuration**
2. **Site URL**: `https://<プロジェクト名>.vercel.app`
3. **Redirect URLs**: `https://<プロジェクト名>.vercel.app/**` を追加
4. **Save**

ローカル開発も続ける場合は `http://localhost:5500/**` も追加します。

### 4-2. 動作確認

公開 URL を開き、次をひととおり確認します。

- ログイン → ダッシュボード
- 農薬一覧 → 行をクリックして詳細
- 農薬登録 → 採番される
- 使用履歴入力 → 在庫が減る
- CSV出力 → ダウンロードできる
- スマートフォンで開く → 下部タブで操作できる

---

## 5. `vercel.json` の内容

同梱の `vercel.json` は次の設定をしています。

| 設定 | 目的 |
|---|---|
| `cleanUrls: true` | `/inventory.html` ではなく `/inventory` で開けるようにする |
| `Content-Security-Policy` | 読み込む外部リソースを自サイトと Supabase・CDN に限定する |
| `X-Content-Type-Options: nosniff` | MIME タイプの誤解釈を防ぐ |
| `Referrer-Policy` | 外部サイトへ参照元 URL を渡さない |
| `X-Frame-Options: SAMEORIGIN` | 他サイトに埋め込まれるのを防ぐ |
| `/js/config.js` の `Cache-Control: no-store` | 接続設定を変更したときに古い設定が残らないようにする |

> CSP を変更する場合は、`connect-src` に Supabase のドメインを必ず残してください。
> 外部フォントや解析タグを追加する場合は `script-src` / `font-src` の追加が必要です。

---

## 6. 独自ドメインを使う場合

1. Vercel のプロジェクト → **Settings** → **Domains** → **Add**
2. 表示される DNS レコード（CNAME など）をドメイン事業者側に登録
3. 反映後、Supabase の **Site URL** / **Redirect URLs** を独自ドメインに更新

---

## 7. 更新のしかた

```bash
git add .
git commit -m "変更内容"
git push
```

push すると Vercel が自動で再デプロイします（数十秒）。

### ロールバック

Vercel のプロジェクト → **Deployments** → 戻したいデプロイの **⋯** → **Promote to Production**。
データベース（Supabase）は別管理なので、コードだけを戻せます。

---

## 8. トラブルシューティング

| 症状 | 原因と対処 |
|---|---|
| デプロイは成功するが 404 | `index.html` がリポジトリ直下にない。Root Directory を確認 |
| 画面は出るが「接続設定が必要です」 | `js/config.js` の値が初期値のまま。書き換えて再デプロイ |
| ログイン後にローカルへ飛ぶ | Supabase の Site URL / Redirect URLs が未設定 |
| コンソールに CSP 違反 | `vercel.json` の `connect-src` に Supabase のドメインがあるか確認 |
| `Failed to fetch` | Supabase の Project URL が間違っている。`https://xxxx.supabase.co` の形式か確認 |
| 古い設定のまま変わらない | ブラウザの強制再読み込み（Ctrl + Shift + R）。`config.js` は `no-store` 指定済み |
| 関数エラーでデプロイが失敗 | Build Command に何か入っていないか確認（空欄が正しい） |

---

## 9. 補足: 環境変数で設定を差し替えたい場合

`js/config.js` に直接書く方式は、静的サイトでは最も simple で確実です。
「本番と検証で Supabase プロジェクトを分けたい」場合は、ビルド時に設定ファイルを生成する
小さなスクリプトを追加する方法があります（本バージョンには含みません）。

例（Node.js がある場合）:

```json
{
  "scripts": {
    "build": "node scripts/gen-config.js"
  }
}
```

`scripts/gen-config.js` が `process.env.SUPABASE_URL` などから `js/config.js` を書き出し、
Vercel の **Build Command** に `npm run build`、**Environment Variables** に値を登録します。
その場合は `vercel.json` の `cleanUrls` はそのままで構いません。
