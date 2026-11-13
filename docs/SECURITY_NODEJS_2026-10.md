# Node.js 2026年10月セキュリティ更新 — Quotation-Viewer リポジトリの影響調査 (他セッション共有用)

- 調査日: 2026-10-26 (JST)
- 対象: このリポジトリ配下の Node.js を使う全プロジェクトと、その実行環境
- 元資料: `C:\Users\matsunaga\Downloads\nodejs-security-2026-10-21-claude.md` (GPT 作成の共有メモ) と Node.js 公式発表
- このファイルは「何を確認し、何が未確認で、誰が何をするか」の台帳。各セッションは自分の担当プロジェクトの行を更新すること

## 1. 公式発表の確認結果 (一次情報で再確認済み)

Node.js 公式 2026-10-21 のセキュリティ更新。10件 (High 4 / Medium 3 / Low 3)。修正版は **22.23.4 / 24.22.1 / 26.12.1**。Node 20 と 25 は EOL で修正なし。ワークアラウンドは公式には無く、唯一の対処は版の更新。

| CVE | 深刻度 | 中身 (要点) | 影響系列 |
|---|---|---|---|
| CVE-2026-111497 | High | Brotli 展開の範囲外書き込み。細工した圧縮データでクラッシュ・メモリ漏えい・リモートコード実行。**`fetch()` は応答の `Content-Encoding: br` を自動展開するので、外部サーバーの応答が到達経路になる** | 22/24/26 |
| CVE-2026-105482 | High | `dns.resolve*()` が NUL 文字でホスト名を切り詰める (検証した名前と解決する名前が食い違う) | 22/24/26 |
| CVE-2026-105483 | High | 全角数字の IPv4 を DNS 名として扱い、TLS の証明書照合を誤る | 24/26 |
| CVE-2026-106069 | High | 先頭ゼロの IPv4 表記の解釈が URL 処理と OS で食い違い、別 IP の証明書で検証してしまう | 22/24/26 |
| CVE-2026-105481 | Medium | HTTP Agent の keep-alive で、要求前に届いた応答を受け入れる | 22/24/26 |
| CVE-2026-106072 | Medium | 非標準の IPv4 表記 (`127.1` 等) で DNS SAN だけの証明書が IP 接続を認証 | 22/24/26 |
| CVE-2026-106074 | Medium | `randomUUID()` 等の乱数キャッシュがスナップショット/SEA に保存され、同じ値を繰り返す | 22/24/26 |
| CVE-2026-106070 | Low | `zlib.ZipFile` が検証失敗後に攻撃者の制御するバイト列を返す | 26 |
| CVE-2026-106071 | Low | `--allow-fs-*` のワイルドカードが短いパスにも一致 | 26 |
| CVE-2026-106073 | Low | `fs.realpathSync()` に権限モデルの読み取りチェックが無い | 22/24/26 |

同時に依存の更新: c-ares、CA 証明書 (eMudhra 中間 CA 侵害)、OpenSSL (24/22)、SQLite (22)、undici (全系列)。

**Vercel の対応 (公式 KB、2026-10-26 時点):** 全プロジェクトに WAF 規則を自動適用済み (受信リクエストのみ。**自分の関数が外部から取得する応答は守られない**)。管理ランタイム 22.x/24.x はパッチ版へ順次展開中で「完了したら KB を更新」。設定の版は変えなくてよい。Node 20 は 22/24 に変更して再デプロイ。

## 2. 調査結果 (報告形式は元メモの指定どおり)

| 環境・対象 | 現在の実バージョン | 設定ファイル・確認方法 | 影響判定と根拠 | 必要な対応 | 検証結果 |
|---|---|---|---|---|---|
| **本番 (2026-11-13〜 Cloud Run `cavka`、asia-northeast1) = cavka-nbisugpasq-an.a.run.app** | **v22.23.5 (パッチ済み)** — Vercel (quotation-viewer.vercel.app) は Hobby 上限超過で 12/13 まで停止、停止直前は v24.21.0 (未パッチ) | `GET /api/ops/runtime` (2026-10-26 新設、`process.version` を返す)。Vercel 設定は 24.x | **影響あり (確認済み)**。外部 (Yahoo・立花・JPX・TDnet・FRED・EDINET・LINE 等 20 超のホスト) への `fetch` が多数あり、応答の Brotli 展開が到達経路。受信側は Vercel WAF で緩和済み | Vercel の管理ランタイム更新を待つ (設定変更不要)。`/api/ops/runtime` で毎朝確認し、`patchedForOct2026: true` になったら完了。長引くなら Vercel サポートへ | 未パッチ (3回取得して全て v24.21.0、iad1) |
| 本番 (Vercel) `investment-dashboard-next-black.vercel.app` (旧プロジェクト、154日更新なし) | 未確認 | `vercel project ls` で Node 24.x | 使っていないなら停止候補 | 不要なら Vercel 側でプロジェクト削除 | 未実施 |
| **開発 PC (Windows)** `C:\Program Files\nodejs` | **v24.22.1 (パッチ済み)** | `node -v` | ローカルの `next dev`、各 scripts/*.mts、Cavka MCP サーバーがこの node で動く | 完了 (2026-10-26 `winget upgrade OpenJS.NodeJS.LTS` で 24.11.1 → 24.22.1) | **確認済み** `node -v` = v24.22.1 |
| **Cavka MCP サーバー** `cavka-mcp-server` (Claude Code が `node dist/index.js` で起動、`.mcp.json`) | 開発 PC の node に同じ (v24.22.1) | `.mcp.json` (git 管理外)、`package.json` に engines 指定なし | 接続先は quotation-viewer.vercel.app のみ。PC の更新で解消 | 完了 (PC 再起動) | **確認済み** 2026-10-26 稼働中プロセスの node = v24.22.1 |
| 朝のブリーフィング (Claude Code クラウドルーティン) | 未確認 (Anthropic 管理の環境) | ルーティンの環境設定 | 自分では更新できない | なし (提供元任せ)。記録のみ | 未確認 |
| `kmtc-platform` (= Digital Sales Platform・Next.js 16.2.4・**Cloud Run** `digital-sales-platform`・asia-northeast1・kmtc-dsp.app) | **Node 22.23.4** (2026-10-26 デプロイ リビジョン 00394-vgx・`Dockerfile` の 3 段を `node:22-alpine` に変更。Cloud Build が pull した `22-alpine` の amd64 digest 025b8e97… = Docker Hub の `22.23.4-alpine` と一致・タグ更新 2026-10-22) | `Dockerfile`・`scripts/deploy.ps1` (`gcloud run deploy --source .` = Cloud Build)・Cloud Build ログ c149783f (「Downloaded newer image for node:22-alpine」)・Docker Hub のタグ照合。Vercel ではない | 変更前は Node 20 (EOL・修正なし) で影響あり。外部 fetch (BigQuery / Google API / 公的統計の取り込み) があり Brotli 経路は否定できなかった | **対応済み**: Node 20 → 22.23.4 に上げて再デプロイ (ユーザー決裁 2026-10-26) | デプロイ前スモーク (主要 15 画面) 通過・env 照合 OK (16 個)・リビジョン 00394 が 100% 配信。実行中プロセスの `process.version` を返す API は置いていない (base image の digest 照合で確認) |
| `team-portal` (Vite の静的サイト) | 未確認 | `.vercel` も `firebase.json` も無し | ビルドにしか Node を使わないなら本番影響は小さい (配信は静的) | ビルド環境 (開発 PC / CI) の Node 更新 | 未確認 |
| `gmail-bq-uploader` / `meeting-dashboard` (Cloud Run) | Node なし | `Dockerfile` は `python:3.11-slim` | 対象外 | なし | 確認済み |
| `bridge-cache-function` | Node なし | `main.py` + `requirements.txt` | 対象外 | なし | 確認済み |

## 3. 到達経路の確認 (investment-dashboard-next)

- コードが `zlib`/Brotli を直接呼ぶ箇所: **なし** (src 全体を検索)
- ただし Node の `fetch` (undici) は応答の `Content-Encoding: br` を自動で展開する。外部ホストへの `fetch` は 20 ホスト超 (Yahoo Finance が最多、立花 e支店、JPX、TDnet、FRED、EDINET、LINE、日銀、FRB、Google)。**信頼できる相手でも、相手が侵害されれば Brotli 展開が到達経路になる**。「コードに zlib が無い = 影響なし」ではない
- TLS/DNS 系 (105482/105483/106069/106072): アプリはホスト名で接続し、IP リテラルや全角数字は使っていない。実害は低いと判断 (推測)
- 受信側 (ブラウザ/MCP → Vercel 関数): Vercel WAF の自動規則で緩和済み (Vercel KB)

## 4. Node 本体とは別の件: npm 依存の監査 (`npm audit --omit=dev`、2026-10-26)

**29 件 (critical 5 / high 15 / moderate 9)**。Node 本体の更新とは別に扱う (元メモの注意どおり)。

| 深刻度 | パッケージ | 内容 | 修正 |
|---|---|---|---|
| critical | next | Server Components の DoS | `npm audit fix` で可 (次版へ) |
| critical | next-auth / @auth/core | 設定ミス時の認証チェック迂回、メール正規化 | 可 |
| critical | protobufjs (firebase-admin 経由) | 任意コード実行 | 可 |
| critical | websocket-driver | メッセージ圧縮での資源制限迂回 | 可 |
| high | firebase-admin, @grpc/grpc-js, node-forge | 依存経由 | 可 |
| high | mailparser / nodemailer / html-to-text | 約定メール取込で使用 | 可 |
| high | sharp, postcss, source-map-js, nanoid, form-data, ip-address | 依存経由 | 可 |
| high | **xlsx (SheetJS)** | プロトタイプ汚染 | **修正版なし** (npm の xlsx は更新停止。JPX の投資部門別 xlsx を読む用途。入力は JPX のファイルのみなので実害は低いが、代替 (exceljs 等) か SheetJS 公式 CDN 版への切替を検討) |

**2026-10-26 実施済み:** `npm audit fix` (破壊的変更なし分) → `npm run build` 成功 (102ページ) → 本番デプロイ → 主要 API (runtime / ops health / prices / events horizon / lab / warroom / news / rankings / splits) を手動確認、全て正常。
結果: **critical 5 → 0、残り 14 件 (high 6 / moderate 8)**。next 15.5.15→15.5.28、next-auth beta.30→beta.32、firebase-admin 13.9→13.10、mailparser 3.9.14→3.12.4。
残りは全てメジャー更新が必要: firebase (クライアント SDK) の次版、firebase-admin 14、next 16 (postcss 経由)、xlsx (修正版なし)。これらは機能への影響が大きいので、別途計画して実施する。

## 5. 各セッションへの依頼

1. **このリポジトリ (Cavka) 担当:** 開発 PC の Node を 24.22.1 以上へ (ユーザー操作)。`/api/ops/runtime` を毎朝見て Vercel の反映を待つ。`npm audit fix` の適用を別コミットで
2. **kmtc-platform 担当:** デプロイ先 (Vercel の別チーム? Cloud Run?) と実行中の Node 版を確認し、§2 の表を更新。Next.js なら同じ `/api/ops/runtime` 相当を置くと確認が楽
3. **team-portal 担当:** ビルド環境の Node 版を確認
4. 全員: 「開発 PC を更新した = 本番も更新された」とは判断しない (元メモの注意)

## 6. 一次情報

- Node.js 公式: https://nodejs.org/en/blog/vulnerability/october-2026-security-releases
- Vercel KB: https://vercel.com/kb/bulletin/node-js-security-advisory
- Vercel の Node 版一覧: https://vercel.com/docs/functions/runtimes/node-js/node-js-versions
