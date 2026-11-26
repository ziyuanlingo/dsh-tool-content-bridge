# 🛡️ dsh-tool-content-bridge

**PG-Isolated Selective Tool-Call Bridge, Anti-124s SSE Keepalive & Daily Quota Ledger for DeepSeek Harness (DSH)**  
面向 DeepSeek Harness (DSH / Cordis) 的 **PG 专属物理隔离 · 抗 124 秒超时流式保活 · 选择性工具拆包与每日配额管家插件 (`v1.1.0`)** —— 对普通 Vertex / 本地 / 官方渠道 **100% 第一行物理直通零干扰**，在 PG 云反代网关下通过强制上游 `stream: true` 彻底破除 Cloudflare 124 秒超时，精准将白名单思考/回复工具还原为对话正文并 **100% 无损保留** `write_file`、`edit_file`、`bash` 等真实业务工具，内置单账号每日条数/Token 配额监控与免重启秒级热换号。

[![Version](https://img.shields.io/badge/Version-v1.1.0-ec6aa0.svg)](https://github.com/ziyuanlingo/dsh-tool-content-bridge/releases/tag/v1.1.0)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-339933.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/Tests-9%2F9%20Passing-2fb37d.svg)](#语法检查与单元测试)

---

## 🌟 `v1.1.0` 四大核心升级亮点

### 1. 🛡️ 严格的「PG 专属物理隔离（默认 `pg_only` 模式）」—— 普通渠道 0 干扰
- 默认启用 `mode: "pg_only"`：仅当外发请求命中内置虚拟网关 `pg-cloud.dsh.internal`、外部密钥文件配置的云反代域名、或显式配置的 PG 端口规则（如 `:18802`、`pg-bridge`、`/pg/`）时才进入本插件逻辑。
- 对 `vertex-direct.dsh.internal`、本地 CLIProxy（`:8317` / `:4781`）、`*.googleapis.com`、`api.deepseek.com`、`api.openai.com` 等一切非 PG 普通渠道，在拦截器**第一行读取请求体之前直接原样 `Reflect.apply(baseFetch)` 物理直通**（哪怕请求携带 `<!-- DSH_TOOL_BRIDGE:ON -->` 也不触碰半个字节、不包装响应流），100% 保护普通 Vertex 原生流式抗截断管线。

### 2. ⚡ 彻底攻克云反代 124 秒超时魔咒（强制上游 `stream: true` SSE 保活 + 整包拆包聚合）
- **云反代 124s 超时与整包工具调用原理**：套在 Cloudflare 后方的 PG 云反代网关若以非流式 `stream: false` 调用，模型深度思考或生成大型工具参数超过 ~100–124 秒无字节返回即会被网关 `524` 掐断；且 PG 工具调用不支持流式参数分片，而是在单个工具生成完毕后**整包一次性推送 `arguments` JSON 字符串**（在 `假流式-*` 变体下则每隔 `1000ms` 发送空 `delta: {}` 心跳帧维持连接）。
- **双端透明破局**：
  - 凡发往 PG 网关的对话请求，插件转发给上游时默认**一律强制升级为 `stream: true`** 并附带 `stream_options: { include_usage: true }`，优雅兼容 `: keep-alive` 注释行与每秒空 `delta: {}` 心跳帧，长思考超 124 秒亦稳如磐石；
  - 针对 PG 在吐完工具后返回 `finish_reason: "stop"` 的特性，只要本轮保留了真实业务工具（如 `write_file`），自动将结束原因归一化修正为 `"tool_calls"`；
  - 若下游调用方原本请求的是 **`stream: false`**（如后台结构化填表、批处理任务），插件在内部通过保活 SSE 流收完并完成选择性桥接拆包后，由 `aggregateOpenAISseResponseToCompletion` **自动聚合封装回标准的非流式 `application/json` `chat.completion` 返回**！

### 3. 📊 单账号每日配额仪表盘（`4c: 150` · `4a: 150` · `Token: 2000万`）与双端提醒
- 按 `本地日期 + SHA-256(API Key) 12位不可逆短指纹` 在 `quota-ledger.json` 中独立统计每个账号的每日消耗（**绝不明文记录 API Key**）：
  - `c4Count`（自动归类标准 / `假流式-` / `抗截断-` 等全部 `carbon` / `4c` 变体，默认上限 `150` 条/天）
  - `a4Count`（自动归类全部 `argon` / `4a` 变体，默认上限 `150` 条/天）
  - `totalTokens`（针对上游逐帧返回累计 `usage` 的特性采用最新帧覆盖而非累加，默认上限 `20,000,000` Tokens/天）
- **任一指标达标即熔断提醒**：当 `4c >= 150`、`4a >= 150`、`totalTokens >= 20,000,000` 或上游返回 `429/403` 配额耗尽错误时，Web 面板顶部自动弹出红金预警横幅，并在 DSH 对话气泡内直接合成清晰的换号指引（接近上限 `>= 90%` 时自动在纯文本回复末尾附一行温和余量提醒）。

### 4. 🔑 免重启秒级热换号（动态热读两行密钥文件 + Web 面板一键切换）
- 支持通过 `keyFilePath`（或环境变量 `DSH_PG_KEY_FILE`）绑定外部两行纯文本密钥文件（如 `./pg-relay-key.txt`：第 1 行填 BaseURL，第 2 行填 API Key）。
- 每次发往 `https://pg-cloud.dsh.internal/v1/...`（含 `GET /v1/models` 与 `POST /v1/chat/completions`）时实时热读该文件，动态重写目标地址并注入 `Authorization: Bearer <Key>`。
- **零重启换号**：直接用编辑器修改保存密钥文件，或在侧边栏 **「🛡️ PG桥接台」** 顶部点击 **「🔑 免重启一键换号」** 粘贴两行新账号保存，下一条消息立即切换至新指纹独立配额账本！

---

## 🎯 选择性桥接核心机制

- **白名单选择性拆包**：内置 `present_thought`（仅思维链）、`present_response`（思维链 + 正文）、`output_story` 与 `izumi_content`（兼容常见酒馆/前端桥接字段），无论是逐字符流式分片还是 PG 单帧整包大 JSON 均零缓冲解码还原为普通正文。
- **真实业务工具 100% 保护**：同轮混合调用 `present_thought` + `write_file` 时，前置桥接工具被拆入正文并从 `tool_calls` 剥离，剩余 `write_file`、`edit_file`、`bash` 等真实工具自动重排为连续下标 `index: 0`，确保 Agent 工具执行循环零中断。
- **OpenAI + Gemini 双协议兼容**：同时支持 OpenAI Chat Completions SSE/JSON 与 Gemini Native `functionCall`（含 `partialArgs` 与同轮混合调用 `thoughtSignature` 签名迁移）。

---

## 📦 安装与挂载指南

### 1. 克隆插件至 DSH 目录

```bash
git clone https://github.com/ziyuanlingo/dsh-tool-content-bridge.git plugins/dsh-tool-content-bridge
```

### 2. 准备两行外部密钥文件（可选，推荐加入 `.gitignore`）

创建 `./pg-relay-key.txt`（第 1 行为云反代地址，第 2 行为当前账号 API Key）：

```text
https://your-pg-relay.example.com
sk-pg-xxxxxxxxxxxxxxxxxxxxxxxx
```

### 3. 在 `cordis.patch.yml` 中注册插件与 `pg-cloud` 通道

```yaml
- id: llm-pi-ai
  config:
    providers:
      pg-cloud:
        displayName: '☁️ PG Cloud Relay (免124s超时 · 工具桥接防审)'
        api: openai-completions
        baseURL: https://pg-cloud.dsh.internal/v1
        timeoutMs: 900000
        streamIdleTimeoutMs: 900000
        models:
          - id: pg-gemini-4-carbon
            name: 'PG · Gemini 4 Carbon (4c)'
            contextWindow: 1048576
            maxTokens: 65536
          - id: 假流式-pg-gemini-4-carbon
            name: 'PG · Gemini 4 Carbon (4c 假流式保活)'
            contextWindow: 1048576
            maxTokens: 65536
          - id: pg-gemini-4-argon
            name: 'PG · Gemini 4 Argon (4a)'
            contextWindow: 1048576
            maxTokens: 65536

- insert:
    - id: tool-content-bridge
      name: dsh-tool-content-bridge
      config:
        keyFilePath: './pg-relay-key.txt'
```

启动 DSH 后，点击左侧导航栏 **「PG桥接与配额台」**（或访问 `/tool-content-bridge`）即可查看实时三色配额进度条、一键热换号抽屉与 5 大场景实时演练台。

---

## 🧪 语法检查与单元测试

本项目零第三方运行时依赖（基于 Node.js `>=22.0.0` 原生 Web Streams 与内置 `node:test`）：

```bash
# 静态语法检查
npm run check

# 运行完整 9 项单元测试套件（覆盖流式转义拆包、PG stop->tool_calls 归一化、同轮混合重排、
# Gemini 原生协议、pg_only 物理旁路、stream:false 防124s升流聚合、PG 整包拆包去重与配额热换号）
npm test
```

---

## 📄 开源协议

本项目基于 [MIT License](./LICENSE) 开源发布。
