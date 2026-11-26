# 🛡️ dsh-tool-content-bridge

**Selective Tool-Call to Content Streaming Bridge for DeepSeek Harness (DSH)**  
面向 DeepSeek Harness (DSH / Cordis) 的**选择性工具调用流式桥接与防外审截断插件** —— 支持 OpenAI Chat Completions 与 Gemini Native 双协议 SSE 实时增量解码，在精准将白名单思考/回复桥接工具还原为对话正文的同时，**100% 无损放行** `write_file`、`edit_file`、`read_file`、`bash`、`pwsh` 等真实工作台业务工具。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-339933.svg)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/Protocol-OpenAI%20%26%20Gemini%20SSE-ec6aa0.svg)](#核心特性)

---

## 📖 背景与解决痛点

在实际接入多样化上游网关与模型渠道时，Agent 工作台常面临两大核心痛点：

1. **严苛反代渠道的后置外审截断问题（如 PG 反代网关）**：  
   部分严苛外审反代网关会对普通文本流（`delta.content` / `parts[].text`）执行流末尾全量扫描，一旦误判便在流收尾阶段直接截断甚至清空已输出的正文；而序列化在结构化工具参数（`tool_calls[].function.arguments` / `functionCall.args`）中的 JSON 字符串则不经过普通文本后置清空管线。
2. **无原生思考模型 / 屏蔽原生思考通道下的结构化思维链呈现需求**：  
   当模型未开启原生 `reasoning_content` / `thought` 通道，或预设需要在行动前按需呈交分步规划时，若让模型直接将思考写在普通正文容易与工具调用冲突，而若将**所有**工具一刀切转成文本，又会彻底破坏工作台 Agent 正常调用 `write_file`、`edit_file`、`bash` 等真实业务工具的能力。

`dsh-tool-content-bridge` 通过**白名单选择性桥接（Selective Tool-to-Content Unpacking）+ 同轮混合调用分流重排**完美解决了这一矛盾。

---

## ✨ 核心特性

- **🎯 白名单选择性桥接 vs 真实业务工具零干扰放行**
  - 内置白名单工具：`present_thought`（仅思维链）、`present_response`（思维链 + 正文）、`output_story` 与 `izumi_content`（兼容主流酒馆/前端流式桥接预设字段 `thought`/`thinking` + `content`/`text`/`story`），支持在可视化面板自由增删自定义桥接工具。
  - **严格非白名单保护**：`write_file`、`edit_file`、`read_file`、`bash`、`pwsh`、MCP 工具等一切真实业务工具 **100% 原样透传、零正文污染**。

- **⚡ 同轮混合调用精准分流与连续下标重排（`present_thought + write_file`）**
  - 当模型在同一轮同时发出 `present_thought`（规划推演）与 `write_file`（实际落盘）时：
    - `present_thought` 的 JSON 参数被实时流式拆包进对话正文（如包裹为 `<thinking>...</thinking>` 折叠块或原生 `reasoning_content`），并从 `tool_calls` 中无痕剥离；
    - 剩余的 `write_file` 自动重排为连续下标 `index: 0`，且保留 `finish_reason: "tool_calls"`，确保下游 Agent 循环无缝继续执行工具！
  - 纯桥接调用（同轮无真实业务工具）在拆包完成后自动移除空 `tool_calls` / `functionCall`，并将 `finish_reason` 平滑修正为 `"stop"`（Gemini 修正为 `"STOP"`）。

- **🌊 OpenAI + Gemini 双协议 SSE 零缓冲流式增量 JSON 解码**
  - 内置字符级 JSON 状态机 `StreamingBridgeJsonUnpacker`，无需等待整段 `arguments` 生成完毕即可逐帧向下游吐出流式字符。
  - 完整处理跨 SSE 分片的转义序列（`\n`、`\"`、`\\`、`\t`、`\uXXXX` 以及 UTF-16 Emoji 代理对 `\ud83d\ude80`），并在流意外截断时自动闭合未关闭的 XML 思维链标签。
  - 原生兼容 Gemini `candidates[].content.parts[].functionCall`（整块 `args` 与 Vertex 流式 `partialArgs` `$.thought` / `$.content`），并在同轮混合调用剥离前置桥接调用时自动将 `thoughtSignature` 迁移至后续真实业务工具，防止签名校验断链。

- **🧭 智能预设锚点 `<!-- DSH_TOOL_BRIDGE:ON -->` 与渠道 URL 匹配**
  - 支持四种作用域模式：`smart`（默认推荐）、`always`、`unpack_only`、`off`。
  - 在 `smart` 模式下，当检测到系统提示词或消息中带有 `<!-- DSH_TOOL_BRIDGE:ON -->` 锚点（转发上游前自动无痕擦除，零污染上下文），或请求目标 URL 命中严苛渠道规则（默认含 `pg-bridge`、`aistudio`、`/pg/`、`:18802`、`:8318`，支持子串与 `/regex/flags` 正则）时，**非破坏性**地将桥接工具 Schema 追加合并进现有 `payload.tools` / `functionDeclarations`。
  - 支持切换 5 种思维链呈现样式：`<thinking>` 标签、自定义 XML 标签（如 `<thought_draft>` 等任意合法标签名）、HTML `<details>` 折叠块、原生 `reasoning_content` / `thought` 通道、纯文本直出。

- **🧪 可视化管理工作台与实时流式演练台（Live Stream Sandbox）**
  - 同时挂载 DSH 左侧导航栏「工具桥接防审台」与会话顶部标签页「🛡️ 工具桥接台」。
  - 内置四大经典场景（纯桥接、普通 `write_file` 不桥接、同轮混合调用、Gemini 原生合并与签名迁移）一键实时流式演练，直观检视拆包正文、保留工具与逐帧 SSE 明细。

---

## 📦 安装与挂载配置

### 1. 放入 DSH 插件目录

将本仓库克隆或复制到 DSH 工作台的 `plugins/dsh-tool-content-bridge` 目录：

```bash
git clone https://github.com/ziyuanlingo/dsh-tool-content-bridge.git plugins/dsh-tool-content-bridge
```

### 2. 在 Web Profile 中注册启用

在 DSH 的 `data/dsh/profiles/web/package.json` 依赖中加入 `"dsh-tool-content-bridge": "workspace:*"`（或软链接至 `node_modules/dsh-tool-content-bridge`），并在 `data/dsh/profiles/web/cordis.patch.yml` 的插件列表中挂载：

```yaml
- insert:
    - id: tool-content-bridge
      name: dsh-tool-content-bridge
```

重启 DSH 工作台后，即可在左侧栏点击 **「工具桥接防审台」**（或访问 `/tool-content-bridge`）打开可视化管理与演练面板。插件配置自动原子持久化于 `data/dsh/tool-content-bridge/config.json`（或 `~/.dsh/tool-content-bridge/config.json`）。

---

## 🛠️ 预设联动指南

若希望特定预设无论走哪个网关都自动启用选择性工具桥接，只需在该预设的 `system` 提示词任意位置加入激活注释锚点：

```markdown
<!-- DSH_TOOL_BRIDGE:ON -->
当需要展示分步规划时，请调用 `present_thought({ thought })`（可与 `write_file`、`bash` 等真实工具同轮并行调用）；
当输出最终正文回复时，请调用 `present_response({ content, thought })`。
```

插件在拦截外发请求时会自动识别并无痕擦除 `<!-- DSH_TOOL_BRIDGE:ON -->`，非破坏性合并注入工具定义，并在响应流返回时实时还原为丝滑正文。若希望某预设强制旁路本插件，可嵌入 `<!-- DSH_TOOL_BRIDGE:OFF -->`。

---

## 🧪 语法检查与单元测试

本项目零第三方运行时依赖（基于 Node.js `>=22.0.0` 原生 Web Streams 与内置 `node:test` 测试框架）：

```bash
# 静态语法校验
npm run check

# 运行完整单元测试套件（覆盖流式跨分片转义拆包、普通工具零污染、同轮混合重排、Gemini 原生协议与演练沙盒）
npm test
```

---

## 📄 开源协议

本项目基于 [MIT License](./LICENSE) 开源发布。
