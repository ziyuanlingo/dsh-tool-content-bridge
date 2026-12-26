# 🛡️ dsh-tool-content-bridge

[English](./README.md) | **简体中文** | [日本語](./README.ja.md)

**面向 DeepSeek Harness (DSH) 的自定义路由选择性工具流式桥接、抗 124 秒超时 SSE 保活升流与纯粹用量统计插件**

[![Version](https://img.shields.io/badge/Version-v1.2.2-ec6aa0.svg)](https://github.com/ziyuanlingo/dsh-tool-content-bridge/releases/tag/v1.2.2)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-339933.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/Tests-12%2F12%20Passing-2fb37d.svg)](#开发与单元测试)

---

## 简介

在将 DeepSeek Harness（DSH / Cordis）接入严苛内容审查网关或套在 Cloudflare 后方的第三方云反代通道时，工程实践中往往会遇到两大痛点：
1. **后置正文清空与思考块拦截**：部分严苛反代网关会在生成结束后置清空普通文本正文或剥离原生思考块，而结构化工具调用（`tool_calls`）参数则可完整穿透；
2. **Cloudflare 124 秒网关超时（`HTTP 524`）**：当后台填表或批处理任务以非流式 `stream: false` 请求时，若模型深度思考或生成大型工具 JSON 超过约 100–124 秒无字节返回，连接即会被边缘网关直接掐断。

**`dsh-tool-content-bridge` (`v1.2.2`)** 在**对普通渠道 100% 零触碰**的前提下优雅解决上述两大难题：提供**插件总开关**、**无硬编码的自定义路由命中规则列表**、**强制上游 `stream: true` 心跳保活与 `stream: false` 自动 JSON 聚合**、**多轮工具循环历史残余思考无痕剥离**、**零本地拦截的纯粹次数/Token 统计看板**，以及支持 **`EN | 中文 | 日本語` 实时切换的可视化工作台**。

---

## 核心特性 (`v1.2.2`)

### 1. 🧭 插件总开关 + 零硬编码自定义路由规则（未命中渠道 0 干扰）
- **第一行物理直通（Line-1 Bypass）**：当插件总开关（`enabled`）关闭，或外发请求未命中任何「已启用」的自定义路由规则（`routeRules`）时，拦截器在第一行直接执行 `Reflect.apply(baseFetch)` 原样放行——**绝不读取 `Request` 请求体、绝不包装 `Response` 响应流**。
- **开源默认路由零私人域名绑定**：内置干净通用的规则模板（`:18802` 本地反代端口示例与 `https://your-relay.example.com` 自定义反代域名示例**默认均为关闭状态**，外加 `pg-cloud.dsh.internal` 虚拟转发路由），确保普通 Vertex 直连、本地 `:8317`、OpenAI、DeepSeek 等渠道 100% 零干扰。
- **四种灵活匹配模式**：支持 `host`（精准域名或 `*.example.com` 通配符）、`port`（如 `7860`、`8080`、`18802`）、`substring`（URL 子串）与 `regex`（正则表达式）；每条规则均可独立开关，并可按需选配 `rewriteBaseUrl` 重写地址或只读热读外部凭证文件 `keyFilePath`。

### 2. ⚡ 攻克 124 秒超时魔咒（强制上游 `stream: true` 保活 + `stream: false` 透明聚合）
- **强制上游流式心跳保活**：对开启 `forceUpstreamStream: true` 的命中路由，发往上游的请求自动升级为 `stream: true` 并附带 `stream_options: { include_usage: true }`，无缝兼容 `: keep-alive` 注释帧与每秒空 `delta: {}` 假流式心跳帧，200 秒以上超长思考亦稳如磐石。
- **下游 `stream: false` 自动聚合还原**：若下游调用方原本请求 `stream: false`，插件在内部通过保活 SSE 流接收并完成白名单拆包后，由 `aggregateOpenAISseResponseToCompletion` 自动重封装为标准 `application/json` `chat.completion` 响应返回。
- **结束原因归一化修正**：当本轮响应保留了真实业务工具（如 `write_file`）但上游返回 `finish_reason: "stop"` 时，自动归一化修正为 `"tool_calls"`。

### 3. 🧰 白名单选择性流式拆包 & 真实业务工具 100% 无损保留
- **流式分片与单帧整包双兼容解码**：内置 `present_thought`、`present_response`、`output_story`、`izumi_content` 白名单工具，无论是逐字节流式分片（含跨分片 `\n`、`\"`、`\\uXXXX`、UTF-16 代理对转义）还是单帧整包大 JSON，均零缓冲还原为正文与思考块（支持 `<thinking>`、`<details>`、原生 `reasoning_content`、自定义 XML 标签或纯文本段落）。
- **同轮混合调用无损重排**：当模型在同一轮同时调用 `present_thought` 与 `write_file` / `bash` 时，前置桥接工具被拆入正文并从 `tool_calls` 剥离，剩余真实工具自动重排为连续下标 `index: 0, 1, ...`，保障 Agent 工具执行循环零中断。
- **OpenAI + Gemini 原生双协议支持**：同时兼容 OpenAI Chat Completions（`SSE` / `JSON`）与 Gemini Native（`generateContent` / `streamGenerateContent`，含 `partialArgs` 与同轮混合调用 `thoughtSignature` 签名迁移）。
- **多步工具循环卡 CoT 历史净化（`stabilizeMultiTurnCotSuppression`）**：当命中路由且请求携带显式卡原生思考锚点（`<thought>Complete.` 或 `silently thinking token budget: NONE`）时，自动剥离历史 `assistant` 消息中残留的 `reasoning_content` / `reasoning` / `reasoning_text` / `reasoning_details` 字段，斩断多步 `tool_result` 循环中的原生思考滚雪球传染（普通原生思考模式 100% 零触碰）。
- **流式边界防吞字与原子持久化加固（`v1.2.2`）**：上游异常断流时自动冲刷未闭合 `\uXXXX` / 尾反斜杠零吞字，修复连续桥接块粘行与流中途 `429` 提示后的残缺尾巴输出，确保聚合流出错时立即取消并释放 reader 锁，新增无状态路由正则缓存与长度守卫，并将配置/用量写盘全面升级为串行化原子写入与语义化 `400` / `413` 校验。

### 4. 📊 纯粹请求次数与 Token 统计看板 + 真实上游 `429` 换号提醒
- **本地零阻断累计统计**：在 `usage-stats.json` 中纯粹统计 `4c`（Carbon）、`4a`（Argon）、`other` 模型请求次数以及输入/输出/总 Token 用量（针对逐帧累计 `usage` 自动采用最新帧覆盖防重复计数），**绝不在本地提前拦截或限制任何请求**。
- **仅在真实上游 `429` 时温和提醒**：唯有当上游服务器真正返回 `HTTP 429` 或配额耗尽错误时，才点亮面板横幅并在对话中提示切换下一个 API Key；外部换号重发成功后横幅自动清除，支持一键清零重新计数。

### 5. 🌐 默认英文 + 右上角 `EN | 中文 | 日本語` 三语实时切换工作台
- Web 界面默认采用清爽的英文布局，右上角内置 **`EN | 中文 | 日本語`** 零刷新实时切换胶囊，集成实时统计卡片、路由规则可视化增删改查、白名单管理与 5 大端到端演练场景。

---

## 安装与配置指南

### 1. 克隆插件至 DSH `plugins/` 目录

```bash
git clone https://github.com/ziyuanlingo/dsh-tool-content-bridge.git plugins/dsh-tool-content-bridge
```

### 2. 准备外部两行凭证文件（可选，只读热读模式）

若配合外部换号脚本使用两行纯文本凭证文件（第 1 行填反代 BaseURL，第 2 行填 API Key），可创建 `./relay-key.txt`（建议加入 `.gitignore`）：

```text
https://your-relay.example.com
sk-your-api-key-here
```

### 3. 在 `cordis.patch.yml` 中挂载插件

```yaml
- id: llm-pi-ai
  config:
    providers:
      custom-relay:
        displayName: '☁️ Custom Relay (防124s超时 · 选择性工具桥接)'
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

若无需外部凭证文件，可直接省略 `keyFilePath`，启动 DSH 后打开左侧边栏 **「🛡️ Tool Bridge / 工具桥接台」**（或访问 `/tool-content-bridge`），直接在界面中添加或开启任意本地反代端口（如 `:7860`、`:18802`）或自定义域名规则即可。

---

## HTTP 接口参考

所有管理接口均挂载于宿主 DSH `webServer` 的 `/tool-content-bridge` 前缀下：

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/tool-content-bridge` | 渲染支持 `EN` / `中文` / `日本語` 实时切换的 Web 工作台 |
| `GET` | `/tool-content-bridge/api/state` | 获取当前配置、各路由凭证状态、累计用量统计与近期审计事件 |
| `POST` | `/tool-content-bridge/api/config` | 原子校验并持久化保存 `enabled`、`routeRules` 与 `bridgeTools` |
| `POST` | `/tool-content-bridge/api/reset-config` | 恢复默认自定义路由规则与桥接参数配置 |
| `POST` | `/tool-content-bridge/api/reset-usage` | 一键清零累计请求次数与 Token 统计计数器 |
| `POST` | `/tool-content-bridge/api/dismiss-alert` | 手动关闭当前上游 `429` 配额提醒横幅 |
| `POST` | `/tool-content-bridge/api/clear-stats` | 清空内存中的本次会话路由审计流记录 |
| `POST` | `/tool-content-bridge/api/simulate` | 执行端到端 SSE 流式拆包与防 124s 升流聚合沙盒演练 |

---

## 开发与单元测试

本项目零第三方运行时依赖（基于 Node.js `>=22.0.0` 原生 Web Streams 与内置 `node:test`）：

```bash
# 全模块静态语法检查
npm run check

# 运行完整 12 项自动化单元测试与端到端演练套件
npm test
```

---

## 开源许可

本项目基于 [MIT License](./LICENSE) 开源发布。
