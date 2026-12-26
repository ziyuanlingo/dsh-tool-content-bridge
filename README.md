# 🛡️ dsh-tool-content-bridge

**English** | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md)

**Custom-Route Selective Tool-Call Streaming Bridge, Anti-124s SSE Keepalive Upgrader & Pure Telemetry Workbench for DeepSeek Harness (DSH)**

[![Version](https://img.shields.io/badge/Version-v1.2.2-ec6aa0.svg)](https://github.com/ziyuanlingo/dsh-tool-content-bridge/releases/tag/v1.2.2)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-339933.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/Tests-12%2F12%20Passing-2fb37d.svg)](#development--testing)

---

## Overview

When routing DeepSeek Harness (DSH / Cordis) traffic through strict reverse proxies or Cloudflare-fronted relay gateways, two operational bottlenecks frequently arise:
1. **Post-generation content scrubbing**: Strict intermediary gateways may clear plain-text assistant bodies or strip native reasoning blocks, whereas structured tool-call JSON payloads pass intact.
2. **124-second gateway timeouts (`HTTP 524`)**: Non-streaming (`stream: false`) structured extraction or long-reasoning turns exceeding ~100–124 seconds without byte activity are abruptly terminated by Cloudflare edge proxies.

**`dsh-tool-content-bridge` (`v1.2.2`)** resolves both challenges cleanly without touching your ordinary channels. Equipped with a **Global Switch**, **per-route custom matching rules**, **forced upstream SSE keepalive with transparent JSON re-aggregation**, **multi-turn CoT-suppression history sanitization**, **pure zero-blocking request/token telemetry**, and a **real-time trilingual (`EN | 中文 | 日本語`) Web Workbench**, it keeps Agent tool loops 100% intact.

---

## Key Features (`v1.2.2`)

### 1. 🧭 Global Toggle & Zero-Hardcoded Custom Route Rules (0% Touch on Unmatched Channels)
- **Line-1 Physical Passthrough**: When the global switch (`enabled`) is off—or when an outgoing request does not match any enabled `routeRules` entry—the interceptor immediately delegates to `Reflect.apply(baseFetch)` on line 1 without reading the `Request` body or wrapping the `Response` stream.
- **Zero Hardcoded Private Domains**: Ships with clean, generic route templates (`:18802` local proxy example and `https://your-relay.example.com` custom relay example, both **disabled by default**, plus the `pg-cloud.dsh.internal` virtual relay route). Ordinary channels (`vertex-direct`, local `:8317`, official OpenAI / Google / DeepSeek APIs) experience zero interference.
- **Flexible Match Modes**: Supports `host` (exact or `*.example.com` wildcard), `port` (e.g. `7860`, `8080`, `18802`), `substring`, and `regex` rules, each with an independent toggle switch, optional `rewriteBaseUrl`, and optional read-only hot-read `keyFilePath`.

### 2. ⚡ Anti-124s SSE Keepalive Upgrade & Transparent `stream: false` Aggregation
- **Forced Upstream Streaming**: On matched routes with `forceUpstreamStream: true`, outgoing OpenAI-compatible requests are automatically upgraded to `stream: true` with `stream_options: { include_usage: true }`, tolerating both `: keep-alive` SSE comments and 1-second empty `delta: {}` heartbeat frames across 200+ second generations.
- **Transparent Downstream JSON Re-Aggregation**: If the downstream caller requested `stream: false` (e.g. structured form filling or batch jobs), `aggregateOpenAISseResponseToCompletion` consumes the keepalive SSE stream, selectively unpacks whitelisted bridge tools, and returns a standard `application/json` `chat.completion` response.
- **Quirk Normalization**: Automatically normalizes upstream `finish_reason: "stop"` to `"tool_calls"` whenever real workbench tools remain in the turn.

### 3. 🧰 Selective Whitelist Unpacking & 100% Real Workbench Tool Preservation
- **Incremental & Whole-Packet JSON Unpacking**: Built-in whitelisted tools (`present_thought`, `present_response`, `output_story`, `izumi_content`) are decoded on the fly—supporting split `\n`, `\"`, `\uXXXX`, UTF-16 surrogate pairs, and single-frame whole-packet JSON—into assistant reasoning/content (`<thinking>`, `<details>`, native `reasoning_content`, custom XML tag, or plain text).
- **Same-Turn Mixed Tool Isolation**: When a model invokes `present_thought` alongside `write_file` or `bash` in the same turn, bridge calls are unpacked into text and stripped from `tool_calls`, while real workbench tools are re-indexed contiguously (`index: 0, 1, ...`) so Agent execution loops never break.
- **Dual Protocol Support**: Works seamlessly with both OpenAI Chat Completions (`SSE` & `JSON`) and Gemini Native (`generateContent` / `streamGenerateContent`, including `partialArgs` and `thoughtSignature` migration).
- **Multi-Turn CoT-Suppression History Sanitization (`stabilizeMultiTurnCotSuppression`)**: When matched OpenAI-compatible requests carry explicit CoT-suppression anchors (`<thought>Complete.` or `silently thinking token budget: NONE`), residual `reasoning_content` / `reasoning` / `reasoning_text` / `reasoning_details` fields on historical `assistant` messages are automatically stripped so multi-step `tool_result` loops never snowball into unintended upstream reasoning (leaving native-thinking prompts 100% untouched).
- **Stream Reliability & Atomic Persistence Hardening (`v1.2.2`)**: Flushes truncated trailing `\uXXXX` / escape sequences without dropping characters on abrupt upstream disconnects, prevents adjacent bridge-call line sticking, stops residual chunk flushes after mid-stream `429` quota alerts, guarantees stream reader lock release on error, caches stateless route regular expressions, and serializes crash-safe atomic config/telemetry writes with semantic `400`/`413` HTTP responses.

### 4. 📊 Pure Request & Token Telemetry + Genuine Upstream `429` Alerts
- **Zero Local Hard-Blocking**: Tracks cumulative `4c` (Carbon), `4a` (Argon), `other` model requests, `prompt_tokens`, `completion_tokens`, and `total_tokens` in `usage-stats.json` (overwriting cumulative per-chunk `usage` frames to prevent double-counting) **without ever blocking or throttling requests locally**.
- **Genuine Upstream `429` Notice**: Only when the upstream server actually returns `HTTP 429` or quota exhaustion does the plugin illuminate the Web alert banner and optionally render an actionable key-rotation reminder in chat—auto-clearing as soon as the next request succeeds after key rotation.

### 5. 🌐 Real-Time Trilingual Web Workbench (`EN | 中文 | 日本語`)
- Defaults to a clean **English** interface with a top-right **`EN | 中文 | 日本語`** instant switcher, featuring live telemetry cards, inline route rule CRUD, whitelist management, and 5 built-in end-to-end SSE simulation scenarios.

---

## Installation & Configuration

### 1. Clone into DSH `plugins/`

```bash
git clone https://github.com/ziyuanlingo/dsh-tool-content-bridge.git plugins/dsh-tool-content-bridge
```

### 2. Optional Two-Line External Credential File (Read-Only Hot-Read)

If you use an external rotation script that updates a two-line credential file (Line 1: Relay BaseURL, Line 2: API Key), create `./relay-key.txt` (add to `.gitignore`):

```text
https://your-relay.example.com
sk-your-api-key-here
```

### 3. Register in `cordis.patch.yml`

```yaml
- id: llm-pi-ai
  config:
    providers:
      custom-relay:
        displayName: '☁️ Custom Relay (Anti-124s · Selective Tool Bridge)'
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

Alternatively, omit `keyFilePath`, open **`/tool-content-bridge`** (or click **🛡️ Tool Bridge** in the DSH sidebar), and enable or add any local proxy port (e.g. `:7860`, `:18802`) or relay domain directly in the Web UI.

---

## HTTP API Reference

All management endpoints are mounted under `/tool-content-bridge` on the host DSH `webServer`:

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/tool-content-bridge` | Serves the trilingual (`EN` / `中文` / `日本語`) Web Workbench |
| `GET` | `/tool-content-bridge/api/state` | Returns current config, route statuses, telemetry snapshot, and recent audit events |
| `POST` | `/tool-content-bridge/api/config` | Atomically validates and persists `enabled`, `routeRules`, and `bridgeTools` |
| `POST` | `/tool-content-bridge/api/reset-config` | Restores default route rules and bridge settings |
| `POST` | `/tool-content-bridge/api/reset-usage` | Resets cumulative request and token counters to zero |
| `POST` | `/tool-content-bridge/api/dismiss-alert` | Dismisses an active upstream `429` quota banner |
| `POST` | `/tool-content-bridge/api/clear-stats` | Clears in-memory session audit log entries |
| `POST` | `/tool-content-bridge/api/simulate` | Runs end-to-end SSE unpacking & anti-124s aggregation simulation |

---

## Development & Testing

Zero third-party runtime dependencies (built on Node.js `>=22.0.0` native Web Streams and `node:test`):

```bash
# Static syntax verification across all modules
npm run check

# Run the 12-part automated unit & E2E simulation test suite
npm test
```

---

## License

Released under the [MIT License](./LICENSE).
