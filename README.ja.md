# 🛡️ dsh-tool-content-bridge

[English](./README.md) | [简体中文](./README.zh-CN.md) | **日本語**

**DeepSeek Harness (DSH) 向けカスタムルート選択的ツール呼び出しブリッジ・124秒タイムアウト回避SSE保活・純粋テレメトリワークベンチ**

[![Version](https://img.shields.io/badge/Version-v1.2.2-ec6aa0.svg)](https://github.com/ziyuanlingo/dsh-tool-content-bridge/releases/tag/v1.2.2)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-339933.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/Tests-12%2F12%20Passing-2fb37d.svg)](#開発とテスト)

---

## 概要

DeepSeek Harness（DSH / Cordis）を厳格なコンテンツ検閲ゲートウェイや Cloudflare 配下のリレープロキシ経由で運用する際、実務上よく発生する2つの技術的課題があります。
1. **応答生成後の本文消去・思考ブロック除去**：厳格な中継プロキシでは通常のプレーンテキスト応答やネイティブ思考ブロックが後処理で消去される一方、構造化された `tool_calls` の JSON 引数はそのまま通過するケースが多くあります。
2. **Cloudflare 124秒ゲートウェイタイムアウト（`HTTP 524`）**：非ストリーミング（`stream: false`）で長時間の推論や大規模 JSON 抽出を実行すると、約100〜124秒間バイト応答がない時点でエッジプロキシにより接続が強制切断されます。

**`dsh-tool-content-bridge` (`v1.2.2`)** は、通常の通信チャネルに一切干渉することなく上記2つの課題を透過的に解決します。**グローバルスイッチ**、**ハードコード一切なしのカスタムルート一致ルール**、**上流 `stream: true` 強制保活と `stream: false` 自動 JSON 再集約**、**マルチターン CoT 抑制時の履歴思考フィールド自動浄化**、**ローカル遮断ゼロの純粋リクエスト／トークン統計**、および **英語・中国語・日本語（`EN | 中文 | 日本語`）リアルタイム切替対応の Web ワークベンチ**を備えています。

---

## 主な特徴 (`v1.2.2`)

### 1. 🧭 マスタースイッチ＆ゼロ・ハードコードのカスタムルートルール（非該当チャネル干渉 0%）
- **1行目での物理パススルー（Line-1 Physical Bypass）**：マスタースイッチ（`enabled`）が OFF の場合、または送信リクエストがいずれの有効な `routeRules` にも一致しない場合、インターセプタは1行目で即座に `Reflect.apply(baseFetch)` を呼び出します。`Request` ボディの読み取りも `Response` ストリームのラップも一切行いません。
- **プライベートドメインのハードコード完全ゼロ**：初期状態ではクリーンな汎用サンプルルール（`:18802` ローカルプロキシ例および `https://your-relay.example.com` カスタムリレー例はいずれも**デフォルト無効**、加えて `pg-cloud.dsh.internal` 仮想リレールートのみ同梱）を提供します。Vertex 直結、ローカル `:8317`、OpenAI / Google / DeepSeek 公式 API などの通常チャネルには 0% 干渉です。
- **柔軟な4種の一致モード**：`host`（完全一致または `*.example.com` ワイルドカード）、`port`（例：`7860`, `8080`, `18802`）、`substring`（URL 部分一致）、`regex`（正規表現）をサポート。各ルールは個別に ON/OFF でき、任意の `rewriteBaseUrl` や読み取り専用ホットリード認証ファイル（`keyFilePath`）を設定可能です。

### 2. ⚡ 124秒タイムアウトの完全回避（上流 `stream: true` 強制保活＋下流 `stream: false` 自動集約）
- **上流 SSE ストリーム強制昇格**：一致ルートで `forceUpstreamStream: true` が有効な場合、OpenAI 互換リクエストを自動的に `stream: true` および `stream_options: { include_usage: true }` へ昇格して送信します。`: keep-alive` コメントフレームや1秒周期の空 `delta: {}` ハートビートフレームを透過処理し、200秒を超える長考でも `524` 切断を防ぎます。
- **下流 `stream: false` への透過的 JSON 再集約**：呼び出し元が元々 `stream: false` を要求していた場合、内部で SSE 保活ストリームを受信・選択的展開したのち、`aggregateOpenAISseResponseToCompletion` が標準的な `application/json` の `chat.completion` オブジェクトへ自動再構築して返却します。
- **終了理由の正規化**：実ワークベンチツール（`write_file` 等）が残存しているにもかかわらず上流が `finish_reason: "stop"` を返した場合、自動的に `"tool_calls"` へ正規化します。

### 3. 🧰 ホワイトリスト選択的展開＆実ワークベンチツールの 100% 無傷保持
- **逐次チャンク＆一括パケット両対応の JSON デコーダ**：登録済みブリッジツール（`present_thought`, `present_response`, `output_story`, `izumi_content`）の JSON 文字列引数をゼロバッファで逐次デコード（分割された `\n`, `\"`, `\uXXXX`, UTF-16 サロゲートペアや単一フレーム一括 JSON に対応）し、思考ブロックとアシスタント本文（`<thinking>`, `<details>`, ネイティブ `reasoning_content`, カスタム XML タグ、プレーンテキスト）へ復元します。
- **同一ターン混在呼び出しの無傷再インデックス**：同一ターン内で `present_thought` と `write_file` / `bash` が同時に呼び出された場合、ブリッジツールのみを本文へ展開して `tool_calls` から除去し、残りの実ツールを連番（`index: 0, 1, ...`）へ振り直すため、エージェントのツール実行ループが一切途切れません。
- **OpenAI & Gemini ネイティブ両プロトコル対応**：OpenAI Chat Completions（`SSE` / `JSON`）と Gemini Native（`generateContent` / `streamGenerateContent`、`partialArgs` および混在呼び出し時の `thoughtSignature` 署名引き継ぎを含む）の双方に対応しています。
- **マルチターン CoT 抑制時の履歴浄化（`stabilizeMultiTurnCotSuppression`）**：一致ルートの OpenAI 互換リクエストに明示的な思考抑制アンカー（`<thought>Complete.` または `silently thinking token budget: NONE`）が含まれる場合、過去の `assistant` メッセージに残存する `reasoning_content` / `reasoning` / `reasoning_text` / `reasoning_details` を自動除去し、複数ステップの `tool_result` ループにおける不要なネイティブ思考の連鎖誘発を防ぎます（通常のネイティブ思考プロンプトには一切触れず保持します）。
- **ストリーム境界保護＆アトミック永続化強化（`v1.2.2`）**：上流の途中切断時に未完の `\uXXXX` や末尾バックスラッシュを取りこぼさずフラッシュし、連続ブリッジ呼び出し時の改行欠落や途中 `429` 通知後の残骸チャンク送出を防止、集約エラー時のリーダーロック即時解放・ステートレス正規表現キャッシュ・直列化アトミック保存および `400`/`413` 応答を整備しました。

### 4. 📊 純粋なリクエスト・トークン統計＆上流 `429` 到達時のみのキー切替通知
- **ローカル事前ブロック一切なし**：`usage-stats.json` にて `4c`（Carbon）、`4a`（Argon）、`other` のリクエスト回数および Prompt / Completion / Total トークン数を純粋集計（チャンク毎の累積 `usage` は上書き処理し二重計上を防止）します。**プラグイン側でリクエストを事前遮断することは一切ありません**。
- **上流が実際に `429` を返した時のみ通知**：上流サーバーから実際に `HTTP 429` やクォータ枯渇エラーが返却された場合のみ、Web 上部バナーおよびチャット画面で外部スクリプト側での API キー切替を案内し、キー切替後にリクエストが成功すると自動でアラートを解除します。

### 5. 🌐 英語・中国語・日本語リアルタイム切替 Web ワークベンチ (`EN | 中文 | 日本語`)
- デフォルトはクリーンな英語 UI で、右上の **`EN | 中文 | 日本語`** スイッチャーからリロードなしで即座に表示言語を切り替えられます。5種類の E2E サンドボックス検証シナリオを標準搭載しています。

---

## インストールと設定

### 1. DSH の `plugins/` ディレクトリへクローン

```bash
git clone https://github.com/ziyuanlingo/dsh-tool-content-bridge.git plugins/dsh-tool-content-bridge
```

### 2. 外部2行認証ファイルの準備（任意・読み取り専用ホットリード）

外部スクリプトでキーローテーションを行う場合は、1行目にリレー BaseURL、2行目に API キーを記載した `./relay-key.txt` を作成します（`.gitignore` への追加を推奨）：

```text
https://your-relay.example.com
sk-your-api-key-here
```

### 3. `cordis.patch.yml` への登録

```yaml
- id: llm-pi-ai
  config:
    providers:
      custom-relay:
        displayName: '☁️ Custom Relay (124s対策 · 選択的ツールブリッジ)'
        api: openai-completions
        baseURL: https://pg-cloud.dsh.internal/v1
        timeoutMs: 900000
        streamIdleTimeoutMs: 900000
        models:
          - id: pg-gemini-4-carbon
            name: 'Relay · Gemini 4 Carbon (4c)'
            contextWindow: 1048576
            maxTokens: 65536
          - id: pg-gemini-4-argon
            name: 'Relay · Gemini 4 Argon (4a)'
            contextWindow: 1048576
            maxTokens: 65536

- insert:
    - id: tool-content-bridge
      name: dsh-tool-content-bridge
      config:
        keyFilePath: './relay-key.txt'
```

外部ファイルを使わない場合は `keyFilePath` を省略し、DSH 起動後に **`/tool-content-bridge`**（またはサイドバーの **🛡️ Tool Bridge**）から任意のローカルポート（`:7860`, `:18802` 等）や中継ドメインを直接追加・有効化できます。

---

## HTTP API リファレンス

すべての管理エンドポイントはホスト DSH `webServer` の `/tool-content-bridge` 配下にマウントされます：

| メソッド | パス | 説明 |
| :--- | :--- | :--- |
| `GET` | `/tool-content-bridge` | 3言語（`EN` / `中文` / `日本語`）リアルタイム切替対応 Web ワークベンチを配信 |
| `GET` | `/tool-content-bridge/api/state` | 現在の設定、各ルートの認証状態、累積テレメトリ、直近の監査ログを取得 |
| `POST` | `/tool-content-bridge/api/config` | `enabled`、`routeRules`、`bridgeTools` を検証してアトミック保存 |
| `POST` | `/tool-content-bridge/api/reset-config` | 既定のカスタムルートルールとブリッジ設定へ復元 |
| `POST` | `/tool-content-bridge/api/reset-usage` | 累積リクエスト回数とトークンカウンタをゼロにリセット |
| `POST` | `/tool-content-bridge/api/dismiss-alert` | 上流 `429` クォータ通知バナーを閉じる |
| `POST` | `/tool-content-bridge/api/clear-stats` | メモリ上のセッション監査ログを消去 |
| `POST` | `/tool-content-bridge/api/simulate` | SSE ストリーム展開＆124秒対策 JSON 再集約の E2E サンドボックス検証を実行 |

---

## 開発とテスト

サードパーティ製ランタイム依存ゼロ（Node.js `>=22.0.0` 標準の Web Streams および `node:test` のみで動作）：

```bash
# 全モジュールの静的構文チェック
npm run check

# 全12項目の自動ユニットテスト＆E2Eシミュレーションスイートを実行
npm test
```

---

## ライセンス

[MIT License](./LICENSE) のもとで公開されています。
