(() => {
    const API_BASE = '/tool-content-bridge/api';
    const LANG_STORAGE_KEY = 'dsh_i18n_lang';

    const I18N = {
        en: {
            docTitle: '🛡️ DSH Tool Content Bridge & Telemetry Workbench v1.2.1',
            brandTitle: '🛡️ DSH Custom-Route Tool Bridge & Telemetry Workbench',
            globalSwitchTip: 'Toggle entire bridge plugin (100% line-1 physical passthrough when disabled)',
            globalOn: '🟢 Plugin: Enabled',
            globalOff: '⏸️ Plugin: Disabled (100% Bypass)',
            routeActiveSummary: '🧭 Active Routes: {enabled} / {total}',
            routePausedSummary: '⏸️ Routing Paused ({total} rules standby)',
            keepaliveOn: '⚡ Anti-124s SSE Keepalive: ON (stream:true)',
            keepaliveOff: '⏸️ Force SSE Keepalive: OFF',
            zeroTouchBadge: 'v1.2.1 · 0% Touch on Unmatched · 0 Local Blocking',
            brandSubTip: 'Only requests matching an <strong>enabled custom route rule</strong> below undergo non-destructive tool schema merging, forced upstream <code>stream: true</code> anti-124s keepalive, and selective unpacking. Unmatched channels (Vertex, local <code>:8317</code>, OpenAI, DeepSeek) take <strong>100% line-1 physical passthrough</strong>, with zero local request blocking.',
            btnRefresh: '🔄 Refresh',
            btnResetConfig: '↺ Reset Defaults',
            btnSaveConfig: '💾 Save Config',
            btnBannerResetUsage: '🔄 Key Rotated · Reset Counters',
            btnDismissAlert: '✕ Dismiss',
            usageHeroTitle: '📊 Request & Token Telemetry Dashboard',
            usageHealthOk: '🟢 Zero Local Blocking · Pure Cumulative Stats',
            usageHealthAlert: '⚠️ Upstream {status} / Quota Exhausted',
            usageSince: '🕒 Since: {time}',
            btnResetUsage: '🔄 Key Rotated · Reset Counters',
            cardC4Title: '🔥 4c · Gemini 4 Carbon',
            cardC4Badge: 'Carbon Series',
            unitRequests: 'reqs',
            cardC4Foot: 'Includes standard, pseudo-stream & anti-truncation variants',
            cardA4Title: '💎 4a · Gemini 4 Argon',
            cardA4Badge: 'Argon Series',
            footOtherTotal: 'Other models: {other} · Total requests: {total}',
            cardSplitTitle: '📥 Prompt / Completion Tokens',
            lblPrompt: 'Prompt',
            lblCompletion: 'Completion',
            cardSplitFoot: 'Overwrites cumulative per-chunk usage (zero double-counting)',
            cardTotalTokTitle: '🪙 Cumulative Total Tokens',
            footExactModel: 'Exact total: {exact} · Last model: {model}',
            statInspectedLbl: 'Session Matched Requests',
            statUpgradedLbl: 'Anti-124s Upgraded (stream:true)',
            statBridgedLbl: 'Unpacked Bridge Tool Calls',
            statPreservedLbl: 'Preserved Real Tool Calls',
            sec1Title: '🧭 1. Custom Route Matching Rules',
            btnOpenAddRule: '➕ Add Route Rule',
            sec1Sub: 'Match any local proxy port (e.g. <code>:7860</code>, <code>:8080</code>, <code>:18802</code>) or custom relay domain. Each rule has an independent switch; unmatched channels bypass on line 1 untouched.',
            ruleAddTitle: '➕ Add Custom Route Rule',
            ruleEditTitle: '✏️ Edit Route Rule: {name}',
            lblRuleName: 'Rule Label',
            phRuleName: 'e.g. Local Proxy :7860 or Cloud Relay',
            lblRuleMatchType: 'Match Type (<code>matchType</code>)',
            optMatchHost: '🌐 Host Exact/Wildcard (e.g. your-relay.example.com)',
            optMatchPort: '🔌 Port Exact Match (e.g. 18802 / 7860)',
            optMatchSubstr: '🔍 URL Substring (e.g. /relay/)',
            optMatchRegex: '🧩 Regular Expression (e.g. /:(7860|8080)/i)',
            lblRulePattern: 'Match Pattern (<code>pattern</code>)',
            phRulePattern: 'e.g. your-relay.example.com, 7860, or pg-cloud.dsh.internal',
            lblRuleRewriteUrl: 'Rewrite Target BaseURL (Optional)',
            phRuleRewriteUrl: 'e.g. https://your-relay.example.com (leave blank for direct)',
            lblRuleKeyFile: 'Read-Only Hot-Read Key File (Optional, Line1 URL + Line2 Key)',
            phRuleKeyFile: 'Leave blank to forward original Authorization header',
            chkRuleForceStreamLbl: '⚡ Force upstream <code>stream: true</code> anti-124s keepalive',
            chkRuleEnabledLbl: '✅ Enable this rule',
            btnCancel: 'Cancel',
            btnSaveRule: '💾 Save Rule',
            emptyRouteRules: 'No route rules configured (all channels take 100% physical passthrough). Click "➕ Add Route Rule" above to add one.',
            matchBadgeHost: '🌐 HOST',
            matchBadgePort: '🔌 PORT',
            matchBadgeRegex: '🧩 REGEX',
            matchBadgeSubstr: '🔍 SUBSTR',
            tipDisableRule: 'Click to disable this route rule',
            tipEnableRule: 'Click to enable this route rule',
            btnEditSmall: '✏️ Edit',
            tipDeleteRule: 'Delete this route rule',
            tagForceStreamOn: '⚡ Force stream:true anti-124s',
            tagForceStreamOff: '📄 Keep caller stream flag',
            tagHotKeyOk: '📄 Hot-read {file} ➔ {url} ({key})',
            tagHotKeyWarn: '⚠️ Key file: {error}',
            tagHotKeyShort: '📄 Hot-read key: {file}',
            tagRewriteUrl: '🔀 Rewrite to: {url}',
            tagDirectIntercept: '🔗 In-place intercept (preserve original headers)',
            globalSettingsTitle: 'Global Bridge Behavior & Thought Rendering',
            chkInjectLbl: '🧰 Non-destructively merge bridge tool schemas on matched routes (preserves <code>write_file</code> & all real tools)',
            chkForceStreamLbl: '⚡ Default force <code>stream: true</code> + <code>include_usage</code> on matched routes (auto-aggregates back to JSON when caller sends <code>stream: false</code>)',
            chkQuotaNoticeLbl: '💬 <strong>Only when upstream returns HTTP 429 / quota exhaustion</strong>, show key-rotation hint in chat & top banner',
            chkStripMarkerLbl: '🧹 Strip <code>&lt;!-- DSH_TOOL_BRIDGE:ON --&gt;</code> comments cleanly before forwarding upstream',
            lblThoughtStyle: 'Thought (<code>thought</code>) Unpack Envelope',
            optStyleThinking: '💭 <thinking> XML Fold Block (Recommended)',
            optStyleDetails: '📂 <details> Native HTML Disclosure',
            optStyleReasoning: '🧠 Native reasoning_content / thought Field',
            optStyleCustom: '🏷️ Custom XML Tag Wrapper',
            optStylePlain: '📄 Plain Text Paragraph',
            lblCustomTag: 'Custom XML Tag Name',
            previewHeader: 'Live Unpack Format Preview:',
            previewSampleStep: 'Step 1: Analyze context · Step 2: Execute tools',
            previewSampleBody: '[Main assistant response...]',
            previewDetailsSummary: '💭 Reasoning',
            sec2Title: '🧰 2. Selective Bridge Tool Whitelist',
            sec2Badge: 'Non-whitelisted tools 100% preserved',
            sec2Sub: 'Check <strong>Unpack Response</strong> to convert whitelisted tool calls into assistant text; check <strong>Inject Schema</strong> to merge into outgoing <code>tools</code> on matched routes.',
            kindThoughtOnly: '💭 Thought Only',
            kindThoughtAndContent: '📝 Thought + Content',
            lblUnpackToggle: 'Unpack Response',
            lblInjectToggle: 'Inject Schema',
            tipRemoveTool: 'Remove from whitelist',
            addToolTitle: 'Add Custom Whitelisted Bridge Tool',
            phNewToolName: 'Tool name, e.g. safe_reply',
            optKindBoth: 'Thought + Content (thought + content/text)',
            optKindThought: 'Thought Only (thought/thinking)',
            chkNewToolInjectLbl: 'Inject Schema',
            btnAddTool: '➕ Add Tool',
            sec3Title: '🧪 3. Live SSE Keepalive & Selective Unpack Sandbox',
            simReady: 'Ready',
            simRunning: '⏳ Streaming & unpacking...',
            simPassed: '✅ End-to-End Verified',
            simFailed: '❌ Simulation Error',
            sec3Sub: 'Click any scenario below to verify 1s pseudo-stream heartbeats, <code>stream: false</code> anti-124s upgrade + JSON aggregation, and same-turn mixed tool preservation.',
            simPresetE: '☁️ Scenario E: Anti-124s (stream:false Keepalive + JSON Aggregation)',
            simPresetC: '⚡ Scenario C: Mixed Turn (present_thought + write_file)',
            simPresetA: '🌸 Scenario A: Pure Thought + Content Stream Bridge',
            simPresetB: '🛠️ Scenario B: Real write_file + stop Normalization',
            simPresetD: '💎 Scenario D: Gemini Native Merge & Signature Migration',
            simOutContentTitle: '📥 Unpacked Downstream Text (<code>content</code>)',
            simOutEmptyContent: '(Zero content text — 100% pure real tool call isolation verified!)',
            simOutPlaceholder: 'Select a scenario above to run live unpacking verification...',
            simOutReasoningTitle: '🧠 Native <code>reasoning_content / thought</code> Channel',
            simOutToolsTitle: '🔧 Preserved Real Agent Tools (<code>tool_calls</code>)',
            simPreservedCount: '{count} preserved',
            simAssertUpgraded: '⚡ stream:false -> upstream stream:true keepalive + JSON aggregation OK',
            simAssertSseOk: '✓ Upstream SSE streaming keepalive active',
            simAssertMergedTools: '✓ Merged tools: [{tools}]',
            simAssertCounts: '✓ Unpacked bridge: {bridged} · Preserved real: {real}',
            simRawSummary: '🔍 Inspect merged outgoing <code>tools</code>, stream upgrade flags & downstream chunks',
            sec4Title: '📜 4. Recent Matched Route Audit Stream (Zero Secrets / Zero Body Logs)',
            btnClearStats: '🧹 Clear Session Log',
            emptyEvents: 'No matched route events yet (unmatched channels bypass physically with zero trace).',
            evUpgradedTag: ' · ⚡stream-keepalive',
            evQuotaAlert: '⚠️ Upstream {status} quota notice',
            evUnpacked: 'Unpacked: {tools} ({count})',
            evNoBridge: 'No bridge call',
            evKeptTools: ' · Preserved: {tools} ({count})',
            alertDefaultHeadline: '⚠️ Upstream HTTP 429 / Quota Exhausted — Please rotate to the next API key in your external script.',
            alertDetailWrap: '(Detail: {detail})',
            toastAutoSaveErr: 'Auto-save failed: {err}',
            toastRuleEnabled: '✅ Enabled route rule "{name}".',
            toastRuleDisabled: '⏸️ Disabled route rule "{name}" (restored to line-1 passthrough).',
            toastRuleDeleted: '🗑️ Removed route rule "{name}".',
            toastNeedPattern: 'Please enter a match pattern (e.g. port 7860 or domain).',
            toastInvalidPort: 'Please enter a valid numeric port (e.g. 7860, 8080, 18802).',
            defaultPortRuleName: '🔌 Local Proxy (:{port})',
            defaultCustomRuleName: '🧭 Custom Route ({pat})',
            toastRuleSaved: '✅ Route rule "{name}" saved and active immediately!',
            toastUsageReset: '🔄 Request & token telemetry counters reset to zero!',
            toastResetErr: 'Reset failed: {err}',
            toastNeedToolName: 'Please enter a valid bridge tool name.',
            toastDupTool: '"{name}" already exists in the whitelist.',
            toastConfigSaved: '💾 Custom route rules & bridge configuration saved atomically!',
            toastSaveErr: 'Save failed: {err}',
            toastConfigReset: 'Restored default custom route & bridge settings.',
            toastRefreshed: 'Telemetry & custom route status refreshed.',
            toastLogCleared: 'Session audit log cleared (cumulative telemetry above preserved).',
            toastInitErr: 'Initialization failed: {err}',
            toastSimErr: 'Simulation failed: {err}',
        },
        'zh-CN': {
            docTitle: '🛡️ DSH 自定义路由工具桥接与用量统计工作台 v1.2.1',
            brandTitle: '🛡️ DSH 自定义路由工具桥接 & 用量统计工作台',
            globalSwitchTip: '一键开启或关闭整个桥接插件（关闭时 100% 第一行物理直通）',
            globalOn: '🟢 总开关：已开启',
            globalOff: '⏸️ 总开关：已关闭 (100%直通)',
            routeActiveSummary: '🧭 已启用路由：{enabled} / {total} 条',
            routePausedSummary: '⏸️ 路由桥接暂停 ({total} 条规则待命)',
            keepaliveOn: '⚡ 防 124s 超时流式保活：已开启 (stream:true)',
            keepaliveOff: '⏸️ 强制流式保活：已关闭',
            zeroTouchBadge: 'v1.2.1 · 未命中渠道 0 干扰 · 本地 0 拦截',
            brandSubTip: '仅命中下方<strong>「已启用」自定义路由规则</strong>的请求才会执行非破坏性工具 Schema 合并、强制上游 <code>stream: true</code> 破除 124 秒超时与白名单拆包；Vertex 直连、本地 <code>:8317</code>、OpenAI、DeepSeek 等未命中渠道 <strong>100% 第一行物理旁路零干扰</strong>，且本地绝不硬拦截请求次数。',
            btnRefresh: '🔄 刷新状态',
            btnResetConfig: '↺ 恢复默认',
            btnSaveConfig: '💾 保存配置',
            btnBannerResetUsage: '🔄 已换新号 · 清零重新计数',
            btnDismissAlert: '✕ 知道了',
            usageHeroTitle: '📊 请求次数与 Token 用量统计看板',
            usageHealthOk: '🟢 本地零阻断 · 纯粹累计统计',
            usageHealthAlert: '⚠️ 上游返回 {status} / 配额耗尽',
            usageSince: '🕒 统计起算：{time}',
            btnResetUsage: '🔄 已换新号 · 一键清零重新计数',
            cardC4Title: '🔥 4c · Gemini 4 Carbon',
            cardC4Badge: 'Carbon 系列',
            unitRequests: '次',
            cardC4Foot: '涵盖标准 / 假流式心跳 / 抗截断变体',
            cardA4Title: '💎 4a · Gemini 4 Argon',
            cardA4Badge: 'Argon 系列',
            footOtherTotal: '其他模型：{other} 次 · 累计总请求：{total} 次',
            cardSplitTitle: '📥 输入 / 输出 Token 明细',
            lblPrompt: '输入 Prompt',
            lblCompletion: '输出 Completion',
            cardSplitFoot: '自动覆盖每帧累计 usage 零重复计数',
            cardTotalTokTitle: '🪙 累计总 Token 用量',
            footExactModel: '精确累计：{exact} · 最近模型：{model}',
            statInspectedLbl: '本次会话命中路由请求',
            statUpgradedLbl: '防124s自动升流 (stream:true)',
            statBridgedLbl: '成功拆包桥接调用数',
            statPreservedLbl: '无损放行真实业务工具',
            sec1Title: '🧭 一、自定义路由命中规则列表',
            btnOpenAddRule: '➕ 新增自定义路由规则',
            sec1Sub: '支持任意本地反代端口（如 <code>:7860</code> / <code>:8080</code> / <code>:18802</code>）或自定义反代域名。每条规则均可独立开关，未命中任何已开启规则的普通渠道 100% 第一行直通。',
            ruleAddTitle: '➕ 新增自定义路由命中规则',
            ruleEditTitle: '✏️ 编辑路由规则：{name}',
            lblRuleName: '规则备注名称',
            phRuleName: '例如：本地反代 :7860 或 云反代直连',
            lblRuleMatchType: '匹配方式 (<code>matchType</code>)',
            optMatchHost: '🌐 Host 域名精准/通配匹配 (如 your-relay.example.com)',
            optMatchPort: '🔌 Port 端口精准匹配 (如 18802 / 7860)',
            optMatchSubstr: '🔍 Substring URL 子串包含 (如 /relay/)',
            optMatchRegex: '🧩 Regex 正则表达式 (如 /:(7860|8080)/i)',
            lblRulePattern: '匹配表达式 (<code>pattern</code>)',
            phRulePattern: '例如：your-relay.example.com 或 7860 或 pg-cloud.dsh.internal',
            lblRuleRewriteUrl: '重写转发 BaseURL (可选，直连请留空)',
            phRuleRewriteUrl: '例如 https://your-relay.example.com',
            lblRuleKeyFile: '只读热读凭证文件路径 (可选，第1行URL+第2行Key)',
            phRuleKeyFile: '留空则沿用原请求自带 Authorization 头',
            chkRuleForceStreamLbl: '⚡ 强制上游 <code>stream: true</code> 保活防 124s 超时',
            chkRuleEnabledLbl: '✅ 启用此规则',
            btnCancel: '取消',
            btnSaveRule: '💾 保存规则',
            emptyRouteRules: '当前未配置任何路由规则（所有渠道均 100% 物理直通）。点击右上角「➕ 新增自定义路由规则」添加。',
            matchBadgeHost: '🌐 HOST 域名',
            matchBadgePort: '🔌 PORT 端口',
            matchBadgeRegex: '🧩 REGEX 正则',
            matchBadgeSubstr: '🔍 SUBSTR 子串',
            tipDisableRule: '点击关闭此路由规则',
            tipEnableRule: '点击开启此路由规则',
            btnEditSmall: '✏️ 编辑',
            tipDeleteRule: '删除此路由规则',
            tagForceStreamOn: '⚡ 强制 stream:true 保活防124s',
            tagForceStreamOff: '📄 保持原请求 stream 参数',
            tagHotKeyOk: '📄 只读热读 {file} ➔ {url} ({key})',
            tagHotKeyWarn: '⚠️ 凭证文件: {error}',
            tagHotKeyShort: '📄 热读凭证: {file}',
            tagRewriteUrl: '🔀 重写转发至: {url}',
            tagDirectIntercept: '🔗 原地址直连拦截桥接（透传原请求头）',
            globalSettingsTitle: '全局桥接行为与思维链呈现样式',
            chkInjectLbl: '🧰 对命中路由自动非破坏性合并注入桥接工具 Schema（保留 <code>write_file</code> 等全部业务工具）',
            chkForceStreamLbl: '⚡ 默认对命中路由开启强制 <code>stream: true</code> + <code>include_usage</code>（下游传 <code>stream: false</code> 时自动聚合回标准 JSON）',
            chkQuotaNoticeLbl: '💬 <strong>仅当上游真正返回 HTTP 429 / 配额耗尽报错时</strong>，在对话气泡与面板顶栏提醒在脚本侧换号',
            chkStripMarkerLbl: '🧹 转发给上游前自动无痕擦除系统提示词中的 <code>&lt;!-- DSH_TOOL_BRIDGE:ON --&gt;</code> 注释',
            lblThoughtStyle: '思维链 (<code>thought</code>) 桥接呈现样式',
            optStyleThinking: '💭 <thinking> XML 折叠框（推荐）',
            optStyleDetails: '📂 <details> HTML 原生折叠块',
            optStyleReasoning: '🧠 注入原生 reasoning_content / thought 字段',
            optStyleCustom: '🏷️ 自定义 XML 标签包裹',
            optStylePlain: '📄 纯文本段落直出',
            lblCustomTag: '自定义思维链 XML 标签名',
            previewHeader: '实时还原格式预览：',
            previewSampleStep: '第 1 步：分析上下文 · 第 2 步：执行工具',
            previewSampleBody: '[正式回复正文...]',
            previewDetailsSummary: '💭 思考推演',
            sec2Title: '🧰 二、选择性桥接工具白名单管理',
            sec2Badge: '非白名单工具 100% 原样保留',
            sec2Sub: '勾选<strong>「响应拆包」</strong>在模型返回白名单工具时还原为普通正文；勾选<strong>「注入 Schema」</strong>在命中路由请求时合并进 <code>tools</code> 数组。',
            kindThoughtOnly: '💭 仅思维链',
            kindThoughtAndContent: '📝 思维链 + 正文',
            lblUnpackToggle: '响应拆包',
            lblInjectToggle: '注入 Schema',
            tipRemoveTool: '从白名单移除',
            addToolTitle: '新增自定义白名单桥接工具',
            phNewToolName: '工具名，如 safe_reply',
            optKindBoth: '思维链 + 正文 (thought + content/text)',
            optKindThought: '仅思维链 (thought/thinking)',
            chkNewToolInjectLbl: '同时注入 Schema',
            btnAddTool: '➕ 添加工具',
            sec3Title: '🧪 三、实时流式保活 & 整包拆包演练台',
            simReady: '待命就绪',
            simRunning: '⏳ 正在流式解码...',
            simPassed: '✅ 端到端核验通过',
            simFailed: '❌ 演练异常',
            sec3Sub: '点击下方场景直接验证假流式心跳保活、<code>stream: false</code> 自动升流防 124s 超时聚合、以及同轮混合工具无损拆包。',
            simPresetE: '☁️ 场景 E：防124s超时 (stream:false 升流心跳保活 + 整包拆包聚合)',
            simPresetC: '⚡ 场景 C：同轮混合 (present_thought + write_file)',
            simPresetA: '🌸 场景 A：纯思维链+正文流式桥接',
            simPresetB: '🛠️ 场景 B：普通 write_file + stop 修正',
            simPresetD: '💎 场景 D：Gemini 原生合并 & 签名迁移',
            simOutContentTitle: '📥 拆包还原后的下游普通正文 (<code>content</code>)',
            simOutEmptyContent: '（正文中无文本 —— 普通工具调用零污染验证通过！）',
            simOutPlaceholder: '点击上方任意场景运行实时保活拆包演练...',
            simOutReasoningTitle: '🧠 原生 <code>reasoning_content / thought</code> 通道输出',
            simOutToolsTitle: '🔧 无损保留给 Agent 执行的真实工具 (<code>tool_calls</code>)',
            simPreservedCount: '{count} 个保留工具',
            simAssertUpgraded: '⚡ stream:false -> 上游强制 stream:true 保活 + 下游聚合 JSON 成功',
            simAssertSseOk: '✓ 上游 SSE 流式保活正常',
            simAssertMergedTools: '✓ 合并后 tools: [{tools}]',
            simAssertCounts: '✓ 桥接拆包: {bridged} 个 · 保留真实工具: {real} 个',
            simRawSummary: '🔍 展开查看请求侧合并后 <code>tools</code>、流式升流标记与下游返回明细',
            sec4Title: '📜 四、最近命中路由审计流（零密钥 · 零正文隐私记录）',
            btnClearStats: '🧹 清空会话日志',
            emptyEvents: '暂无近期路由命中记录（未命中普通渠道 100% 物理直通不留痕）。',
            evUpgradedTag: ' · ⚡升流防124s',
            evQuotaAlert: '⚠️ 上游返回 {status} 配额提醒',
            evUnpacked: '拆包: {tools} ({count})',
            evNoBridge: '无桥接调用',
            evKeptTools: ' · 保留工具: {tools} ({count})',
            alertDefaultHeadline: '⚠️ 上游返回 HTTP 429 / 配额耗尽，当前账号可能已达上限，请在外部反代脚本侧切换下一个 Key 后重试。',
            alertDetailWrap: '（上游详情：{detail}）',
            toastAutoSaveErr: '自动保存失败：{err}',
            toastRuleEnabled: '✅ 已启用路由规则「{name}」',
            toastRuleDisabled: '⏸️ 已关闭路由规则「{name}」（恢复第一行物理直通）',
            toastRuleDeleted: '🗑️ 已移除路由规则「{name}」',
            toastNeedPattern: '请先填写匹配表达式 (pattern)，例如端口号 7860 或域名',
            toastInvalidPort: '端口匹配模式下请输入有效的数字端口号（如 7860、8080、18802）',
            defaultPortRuleName: '🔌 本地反代 (:{port})',
            defaultCustomRuleName: '🧭 自定义路由 ({pat})',
            toastRuleSaved: '✅ 路由规则「{name}」已保存并立即生效！',
            toastUsageReset: '🔄 请求次数与 Token 累计统计已清零！',
            toastResetErr: '清零失败：{err}',
            toastNeedToolName: '请先输入有效的桥接工具名称',
            toastDupTool: '白名单中已存在 {name}',
            toastConfigSaved: '💾 自定义路由规则与流式桥接配置已原子保存生效！',
            toastSaveErr: '保存失败：{err}',
            toastConfigReset: '已恢复默认自定义路由与桥接配置',
            toastRefreshed: '用量统计与自定义路由状态已刷新',
            toastLogCleared: '会话拦截日志已清空（不影响上方累计用量统计看板）',
            toastInitErr: '初始化加载失败：{err}',
            toastSimErr: '演练执行失败：{err}',
        },
        ja: {
            docTitle: '🛡️ DSH カスタムルート・ツールブリッジ＆統計ワークベンチ v1.2.1',
            brandTitle: '🛡️ DSH カスタムルート・ツールブリッジ＆統計ワークベンチ',
            globalSwitchTip: 'プラグイン全体を一括ON/OFF（OFF時は1行目で100%物理パススルー）',
            globalOn: '🟢 マスター：有効',
            globalOff: '⏸️ マスター：無効 (100%直通)',
            routeActiveSummary: '🧭 有効ルート：{enabled} / {total} 件',
            routePausedSummary: '⏸️ ルートブリッジ一時停止 ({total} 件待機中)',
            keepaliveOn: '⚡ 124秒タイムアウト防止SSE保活：ON (stream:true)',
            keepaliveOff: '⏸️ 強制ストリーム保活：OFF',
            zeroTouchBadge: 'v1.2.1 · 非該当ルート干渉ゼロ · ローカル遮断ゼロ',
            brandSubTip: '下記の<strong>「有効」なカスタムルートルール</strong>に一致したリクエストのみ、非破壊的なツールSchemaマージ・上流 <code>stream: true</code> 強制（124秒タイムアウト回避）・選択的展開を実行します。Vertex直結やローカル <code>:8317</code>、OpenAI、DeepSeek 等の通常チャネルは<strong>1行目で100%物理バイパス</strong>され、ローカルでの回数制限ブロックも一切行いません。',
            btnRefresh: '🔄 更新',
            btnResetConfig: '↺ 既定値に戻す',
            btnSaveConfig: '💾 設定を保存',
            btnBannerResetUsage: '🔄 キー切替済・カウンタをリセット',
            btnDismissAlert: '✕ 閉じる',
            usageHeroTitle: '📊 リクエスト回数＆トークン使用量ダッシュボード',
            usageHealthOk: '🟢 ローカル遮断ゼロ・純粋累積テレメトリ',
            usageHealthAlert: '⚠️ 上流 {status} / クォータ上限到達',
            usageSince: '🕒 集計開始：{time}',
            btnResetUsage: '🔄 キー切替済・一括リセット',
            cardC4Title: '🔥 4c · Gemini 4 Carbon',
            cardC4Badge: 'Carbon 系',
            unitRequests: '回',
            cardC4Foot: '標準・擬似ストリーム心拍・切断防止バリアントを含む',
            cardA4Title: '💎 4a · Gemini 4 Argon',
            cardA4Badge: 'Argon 系',
            footOtherTotal: 'その他モデル：{other} 回 · 総リクエスト：{total} 回',
            cardSplitTitle: '📥 入力 / 出力トークン内訳',
            lblPrompt: '入力 Prompt',
            lblCompletion: '出力 Completion',
            cardSplitFoot: 'チャンク毎の累積 usage を上書き集計（二重計上ゼロ）',
            cardTotalTokTitle: '🪙 累積合計トークン数',
            footExactModel: '正確累計：{exact} · 直近モデル：{model}',
            statInspectedLbl: 'セッション一致リクエスト数',
            statUpgradedLbl: '124s回避ストリーム昇格数',
            statBridgedLbl: '展開済みブリッジ呼び出し数',
            statPreservedLbl: '無傷で保持した実ツール数',
            sec1Title: '🧭 1. カスタムルート一致ルール一覧',
            btnOpenAddRule: '➕ ルートルールを追加',
            sec1Sub: '任意のローカルプロキシポート（<code>:7860</code> / <code>:8080</code> / <code>:18802</code> 等）や中継ドメインに対応。ルール単位で個別にON/OFFでき、非該当チャネルは1行目でそのまま通過します。',
            ruleAddTitle: '➕ カスタムルートルールを追加',
            ruleEditTitle: '✏️ ルートルールを編集：{name}',
            lblRuleName: 'ルール表示名',
            phRuleName: '例：ローカル中継 :7860 または クラウドプロキシ',
            lblRuleMatchType: '一致方式 (<code>matchType</code>)',
            optMatchHost: '🌐 Host ドメイン完全/ワイルドカード一致 (例: your-relay.example.com)',
            optMatchPort: '🔌 Port ポート番号一致 (例: 18802 / 7860)',
            optMatchSubstr: '🔍 Substring URL部分一致 (例: /relay/)',
            optMatchRegex: '🧩 Regex 正規表現 (例: /:(7860|8080)/i)',
            lblRulePattern: '一致パターン (<code>pattern</code>)',
            phRulePattern: '例：your-relay.example.com、7860、pg-cloud.dsh.internal',
            lblRuleRewriteUrl: '転送先 BaseURL 上書き (任意・直結時は空欄)',
            phRuleRewriteUrl: '例：https://your-relay.example.com',
            lblRuleKeyFile: '読取専用ホットリード認証ファイル (任意・1行目URL+2行目Key)',
            phRuleKeyFile: '空欄の場合は元の Authorization ヘッダを透過',
            chkRuleForceStreamLbl: '⚡ 上流 <code>stream: true</code> を強制し 124秒タイムアウトを防止',
            chkRuleEnabledLbl: '✅ このルールを有効化',
            btnCancel: 'キャンセル',
            btnSaveRule: '💾 ルールを保存',
            emptyRouteRules: 'ルートルールが未設定です（全チャネルが100%物理パススルー中）。右上の「➕ ルートルールを追加」から作成できます。',
            matchBadgeHost: '🌐 HOST',
            matchBadgePort: '🔌 PORT',
            matchBadgeRegex: '🧩 REGEX',
            matchBadgeSubstr: '🔍 SUBSTR',
            tipDisableRule: 'クリックしてこのルールを無効化',
            tipEnableRule: 'クリックしてこのルールを有効化',
            btnEditSmall: '✏️ 編集',
            tipDeleteRule: 'このルートルールを削除',
            tagForceStreamOn: '⚡ stream:true 強制保活 (124s対策)',
            tagForceStreamOff: '📄 元の stream パラメータを維持',
            tagHotKeyOk: '📄 ホットリード {file} ➔ {url} ({key})',
            tagHotKeyWarn: '⚠️ 認証ファイル: {error}',
            tagHotKeyShort: '📄 ホットリード認証: {file}',
            tagRewriteUrl: '🔀 転送先上書き: {url}',
            tagDirectIntercept: '🔗 直接インターセプト（元のヘッダを透過）',
            globalSettingsTitle: 'グローバルブリッジ動作＆思考チェーン表示形式',
            chkInjectLbl: '🧰 一致ルートへ非破壊的にブリッジツール Schema をマージ注入（<code>write_file</code> 等の実ツールを完全保持）',
            chkForceStreamLbl: '⚡ 一致ルートで既定の <code>stream: true</code> + <code>include_usage</code> を有効化（下流が <code>stream: false</code> の場合は自動で標準JSONへ再集約）',
            chkQuotaNoticeLbl: '💬 <strong>上流が実際に HTTP 429 / クォータ枯渇を返した場合のみ</strong>、チャットと上部バナーでキー切替を通知',
            chkStripMarkerLbl: '🧹 上流転送前にシステムプロンプト内の <code>&lt;!-- DSH_TOOL_BRIDGE:ON --&gt;</code> コメントを自動除去',
            lblThoughtStyle: '思考チェーン (<code>thought</code>) 展開スタイル',
            optStyleThinking: '💭 <thinking> XML 折りたたみブロック（推奨）',
            optStyleDetails: '📂 <details> HTML ネイティブ折りたたみ',
            optStyleReasoning: '🧠 ネイティブ reasoning_content / thought フィールドへ注入',
            optStyleCustom: '🏷️ カスタム XML タグで囲む',
            optStylePlain: '📄 プレーンテキスト段落出力',
            lblCustomTag: 'カスタム XML タグ名',
            previewHeader: 'リアルタイム展開プレビュー：',
            previewSampleStep: 'ステップ1：コンテキスト解析 · ステップ2：ツール実行',
            previewSampleBody: '[アシスタント本文応答...]',
            previewDetailsSummary: '💭 推論プロセス',
            sec2Title: '🧰 2. 選択的ブリッジツール・ホワイトリスト管理',
            sec2Badge: '非ホワイトリストのツールは100%そのまま保持',
            sec2Sub: '<strong>「応答展開」</strong>で対象ツールを通常の本文へ復元し、<strong>「Schema注入」</strong>で一致ルートの <code>tools</code> 配列へ自動マージします。',
            kindThoughtOnly: '💭 思考のみ',
            kindThoughtAndContent: '📝 思考 + 本文',
            lblUnpackToggle: '応答展開',
            lblInjectToggle: 'Schema注入',
            tipRemoveTool: 'ホワイトリストから削除',
            addToolTitle: 'カスタム・ブリッジツールを追加',
            phNewToolName: 'ツール名（例: safe_reply）',
            optKindBoth: '思考 + 本文 (thought + content/text)',
            optKindThought: '思考のみ (thought/thinking)',
            chkNewToolInjectLbl: 'Schemaも注入',
            btnAddTool: '➕ 追加',
            sec3Title: '🧪 3. リアルタイムSSE保活＆一括パケット展開サンドボックス',
            simReady: '待機中',
            simRunning: '⏳ ストリーム展開中...',
            simPassed: '✅ E2E 検証合格',
            simFailed: '❌ 検証エラー',
            sec3Sub: 'シナリオをクリックして、1秒間隔の擬似ストリーム心拍・<code>stream: false</code> の自動ストリーム昇格＆JSON集約・同一ターン混在ツールの無傷保持を即座に検証できます。',
            simPresetE: '☁️ シナリオE：124秒対策 (stream:false 昇格保活 + JSON集約)',
            simPresetC: '⚡ シナリオC：同一ターン混在 (present_thought + write_file)',
            simPresetA: '🌸 シナリオA：純粋な思考＋本文ストリームブリッジ',
            simPresetB: '🛠️ シナリオB：通常 write_file 保持 + stop 正規化',
            simPresetD: '💎 シナリオD：Gemini ネイティブ統合＆署名移行',
            simOutContentTitle: '📥 展開後の下流テキスト (<code>content</code>)',
            simOutEmptyContent: '（本文テキストなし —— 実ツール呼び出しの完全分離を確認！）',
            simOutPlaceholder: '上のシナリオを選択してリアルタイム展開テストを実行...',
            simOutReasoningTitle: '🧠 ネイティブ <code>reasoning_content / thought</code> チャネル',
            simOutToolsTitle: '🔧 エージェント向けに保持された実ツール (<code>tool_calls</code>)',
            simPreservedCount: '{count} 個保持',
            simAssertUpgraded: '⚡ stream:false -> 上流 stream:true 保活 + 下流JSON集約 成功',
            simAssertSseOk: '✓ 上流 SSE ストリーム保活正常',
            simAssertMergedTools: '✓ マージ後 tools: [{tools}]',
            simAssertCounts: '✓ ブリッジ展開: {bridged} 件 · 実ツール保持: {real} 件',
            simRawSummary: '🔍 マージ後の送信 <code>tools</code>・ストリーム昇格フラグ・下流ペイロード詳細を表示',
            sec4Title: '📜 4. 直近の一致ルート監査ストリーム（秘密鍵・本文の記録ゼロ）',
            btnClearStats: '🧹 ログを消去',
            emptyEvents: '一致ルートの記録はまだありません（非該当チャネルは痕跡を残さず100%物理直通します）。',
            evUpgradedTag: ' · ⚡124s対策昇格',
            evQuotaAlert: '⚠️ 上流 {status} クォータ通知',
            evUnpacked: '展開: {tools} ({count})',
            evNoBridge: 'ブリッジなし',
            evKeptTools: ' · 保持ツール: {tools} ({count})',
            alertDefaultHeadline: '⚠️ 上流が HTTP 429 / クォータ枯渇を返しました。外部スクリプト側で次のAPIキーへ切り替えて再試行してください。',
            alertDetailWrap: '（上流詳細：{detail}）',
            toastAutoSaveErr: '自動保存に失敗しました：{err}',
            toastRuleEnabled: '✅ ルートルール「{name}」を有効化しました',
            toastRuleDisabled: '⏸️ ルートルール「{name}」を無効化しました（物理パススルーに復帰）',
            toastRuleDeleted: '🗑️ ルートルール「{name}」を削除しました',
            toastNeedPattern: '一致パターン（ポート番号 7860 やドメイン等）を入力してください',
            toastInvalidPort: 'ポート一致モードでは有効な数値ポート番号（7860, 8080, 18802 等）を入力してください',
            defaultPortRuleName: '🔌 ローカルプロキシ (:{port})',
            defaultCustomRuleName: '🧭 カスタムルート ({pat})',
            toastRuleSaved: '✅ ルートルール「{name}」を保存し即時適用しました！',
            toastUsageReset: '🔄 リクエスト回数とトークン統計をゼロにリセットしました！',
            toastResetErr: 'リセット失敗：{err}',
            toastNeedToolName: '有効なブリッジツール名を入力してください',
            toastDupTool: '「{name}」は既にホワイトリストに存在します',
            toastConfigSaved: '💾 カスタムルートルールとブリッジ設定をアトミック保存しました！',
            toastSaveErr: '保存失敗：{err}',
            toastConfigReset: '既定のカスタムルート・ブリッジ設定に戻しました',
            toastRefreshed: '使用量統計とルートルール状態を更新しました',
            toastLogCleared: 'セッション監査ログを消去しました（上部の累積統計は保持されます）',
            toastInitErr: '初期化エラー：{err}',
            toastSimErr: 'シミュレーション失敗：{err}',
        },
    };

    function detectInitialLang() {
        try {
            const saved = window.localStorage?.getItem(LANG_STORAGE_KEY);
            if (saved && Object.prototype.hasOwnProperty.call(I18N, saved)) {
                return saved;
            }
        } catch { /* ignore */ }
        return 'en';
    }

    let currentLang = detectInitialLang();

    function t(key, vars = {}) {
        const dict = I18N[currentLang] || I18N.en;
        const template = dict[key] ?? I18N.en[key] ?? key;
        return String(template).replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) =>
            vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''
        );
    }

    let draftConfig = {
        enabled: true,
        injectBridgeTools: true,
        forceUpstreamStream: true,
        includeStreamUsage: true,
        friendlyChatNoticeOnQuotaError: true,
        thoughtStyle: 'thinking_tag',
        customThoughtTag: 'thinking',
        stripMarkerOnInject: true,
        routeRules: [],
        bridgeTools: [],
    };
    let latestStateData = null;
    let latestSimRes = null;
    let latestSimState = 'ready'; // 'ready' | 'running' | 'passed' | 'failed'
    let latestRouteStatuses = new Map();
    let editingRuleIndex = -1;

    const $ = (id) => document.getElementById(id);

    function applyStaticTranslations() {
        document.documentElement.lang = currentLang;
        document.title = t('docTitle');

        document.querySelectorAll('.lang-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.lang === currentLang);
        });

        document.querySelectorAll('[data-i18n]').forEach(el => {
            const key = el.getAttribute('data-i18n');
            if (key) el.textContent = t(key);
        });

        document.querySelectorAll('[data-i18n-html]').forEach(el => {
            const key = el.getAttribute('data-i18n-html');
            if (key) el.innerHTML = t(key);
        });

        document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
            const key = el.getAttribute('data-i18n-placeholder');
            if (key) el.setAttribute('placeholder', t(key));
        });

        document.querySelectorAll('[data-i18n-title]').forEach(el => {
            const key = el.getAttribute('data-i18n-title');
            if (key) el.setAttribute('title', t(key));
        });

        if (!$('routeRuleEditor').classList.contains('hidden')) {
            if (editingRuleIndex >= 0 && draftConfig.routeRules[editingRuleIndex]) {
                $('ruleEditorTitle').textContent = t('ruleEditTitle', { name: draftConfig.routeRules[editingRuleIndex].name });
            } else {
                $('ruleEditorTitle').textContent = t('ruleAddTitle');
            }
        }
    }

    function setLanguage(lang) {
        if (!Object.prototype.hasOwnProperty.call(I18N, lang)) return;
        currentLang = lang;
        try {
            window.localStorage?.setItem(LANG_STORAGE_KEY, lang);
        } catch { /* ignore */ }
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({ type: 'dsh-i18n-lang', lang }, window.location.origin);
            }
        } catch { /* ignore */ }

        applyStaticTranslations();
        updateTopBadges();
        updateThoughtPreview();
        renderRouteRules();
        renderBridgeTools();
        if (latestStateData) {
            renderUsageDashboard(latestStateData);
            renderStatsAndEvents(latestStateData.stats, latestStateData.recentEvents);
        }
        renderSimulationResult();
    }

    function showToast(msg, ok = true) {
        const bar = $('toastBar');
        if (!bar) return;
        bar.textContent = msg;
        bar.className = `toast ${ok ? 'ok' : 'err'}`;
        clearTimeout(showToast._timer);
        showToast._timer = setTimeout(() => {
            bar.classList.add('hidden');
        }, 4200);
    }

    async function apiFetch(path, opts = {}) {
        const res = await fetch(`${API_BASE}${path}`, {
            headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
            ...opts,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(data.error || `HTTP ${res.status}`);
        }
        return data;
    }

    function formatTokensShort(n) {
        const v = Math.max(0, Number(n) || 0);
        if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
        if (v >= 10_000) return `${(v / 1_000).toFixed(2)}K`;
        return v.toLocaleString('en-US');
    }

    function formatTimeFriendly(iso) {
        if (!iso) return '-';
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return iso;
        const pad = (x) => String(x).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    function matchTypeBadgeLabel(matchType) {
        switch (matchType) {
            case 'host': return t('matchBadgeHost');
            case 'port': return t('matchBadgePort');
            case 'regex': return t('matchBadgeRegex');
            default: return t('matchBadgeSubstr');
        }
    }

    function updateTopBadges() {
        const globalOn = draftConfig.enabled !== false;
        $('chkGlobalEnabled').checked = globalOn;
        $('globalBadgeText').textContent = globalOn ? t('globalOn') : t('globalOff');

        const rules = Array.isArray(draftConfig.routeRules) ? draftConfig.routeRules : [];
        const enabledCount = rules.filter(r => r.enabled !== false).length;
        const routeBadge = $('routeSummaryBadge');
        routeBadge.textContent = globalOn
            ? t('routeActiveSummary', { enabled: enabledCount, total: rules.length })
            : t('routePausedSummary', { total: rules.length });
        routeBadge.className = globalOn && enabledCount > 0 ? 'badge badge-accent' : 'badge badge-muted';

        const keepaliveEl = $('keepaliveBadge');
        const anyStreamRule = rules.some(r => r.enabled !== false && r.forceUpstreamStream !== false);
        if (globalOn && (draftConfig.forceUpstreamStream !== false || anyStreamRule)) {
            keepaliveEl.className = 'badge badge-success';
            keepaliveEl.textContent = t('keepaliveOn');
        } else {
            keepaliveEl.className = 'badge badge-muted';
            keepaliveEl.textContent = t('keepaliveOff');
        }
    }

    function renderUsageDashboard(stateData) {
        latestStateData = stateData;
        const u = stateData?.usageStats || {};
        const c4 = Number(u.c4Count) || 0;
        const a4 = Number(u.a4Count) || 0;
        const other = Number(u.otherCount) || 0;
        const totalReqs = Number(u.totalRequests ?? (c4 + a4 + other)) || 0;
        const pTok = Number(u.promptTokens) || 0;
        const cTok = Number(u.completionTokens) || 0;
        const tTok = Number(u.totalTokens) || 0;

        $('valCountC4').textContent = c4.toLocaleString('en-US');
        $('valCountA4').textContent = a4.toLocaleString('en-US');
        $('footOtherAndTotal').textContent = t('footOtherTotal', {
            other: other.toLocaleString('en-US'),
            total: totalReqs.toLocaleString('en-US'),
        });

        $('valPromptTokens').textContent = formatTokensShort(pTok);
        $('valPromptTokens').title = `${pTok.toLocaleString('en-US')} prompt_tokens`;
        $('valCompletionTokens').textContent = formatTokensShort(cTok);
        $('valCompletionTokens').title = `${cTok.toLocaleString('en-US')} completion_tokens`;

        $('valTotalTokensShort').textContent = formatTokensShort(tTok);
        $('footLastModel').textContent = t('footExactModel', {
            exact: tTok.toLocaleString('en-US'),
            model: u.lastModel || '-',
        });
        $('usageResetTimeBadge').textContent = t('usageSince', {
            time: formatTimeFriendly(u.lastResetAt || u.startedAt),
        });

        const alertObj = u.upstreamQuotaAlert;
        const banner = $('quotaAlertBanner');
        const bannerText = $('quotaAlertText');
        const healthBadge = $('usageHealthBadge');

        if (alertObj && alertObj.active) {
            healthBadge.className = 'badge badge-danger';
            healthBadge.textContent = t('usageHealthAlert', { status: alertObj.status || 429 });
            banner.classList.remove('hidden');
            const detailSuffix = alertObj.detail ? ` ${t('alertDetailWrap', { detail: alertObj.detail })}` : '';
            bannerText.textContent = `${t('alertDefaultHeadline')}${detailSuffix}`;
        } else {
            healthBadge.className = 'badge badge-success';
            healthBadge.textContent = t('usageHealthOk');
            banner.classList.add('hidden');
        }
    }

    function indexRouteStatuses(routeStatuses = []) {
        latestRouteStatuses = new Map();
        if (Array.isArray(routeStatuses)) {
            for (const item of routeStatuses) {
                if (item?.ruleId) latestRouteStatuses.set(item.ruleId, item);
            }
        }
    }

    async function persistDraftSilently(toastMsg) {
        try {
            collectDraftFromForm();
            const saved = await apiFetch('/config', {
                method: 'POST',
                body: JSON.stringify({ config: draftConfig }),
            });
            draftConfig = structuredClone(saved.config);
            indexRouteStatuses(saved.routeStatuses);
            syncFormFromDraft();
            renderUsageDashboard(saved);
            if (toastMsg) showToast(toastMsg, true);
        } catch (err) {
            showToast(t('toastAutoSaveErr', { err: err.message }), false);
        }
    }

    function renderRouteRules() {
        const box = $('routeRulesList');
        box.innerHTML = '';
        const rules = Array.isArray(draftConfig.routeRules) ? draftConfig.routeRules : [];

        if (rules.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'empty-hint';
            empty.textContent = t('emptyRouteRules');
            box.appendChild(empty);
            return;
        }

        rules.forEach((rule, idx) => {
            const card = document.createElement('div');
            const isEnabled = rule.enabled !== false;
            card.className = `route-rule-card${isEnabled ? ' rule-enabled' : ' rule-disabled'}`;

            const topRow = document.createElement('div');
            topRow.className = 'rule-card-top';

            const leftGroup = document.createElement('div');
            leftGroup.className = 'rule-left-group';

            const toggleLabel = document.createElement('label');
            toggleLabel.className = 'mini-switch';
            toggleLabel.title = isEnabled ? t('tipDisableRule') : t('tipEnableRule');
            const chk = document.createElement('input');
            chk.type = 'checkbox';
            chk.checked = isEnabled;
            chk.addEventListener('change', () => {
                draftConfig.routeRules[idx].enabled = chk.checked;
                updateTopBadges();
                renderRouteRules();
                void persistDraftSilently(
                    chk.checked
                        ? t('toastRuleEnabled', { name: rule.name })
                        : t('toastRuleDisabled', { name: rule.name })
                );
            });
            const slider = document.createElement('span');
            slider.className = 'mini-slider';
            toggleLabel.append(chk, slider);

            const titleEl = document.createElement('span');
            titleEl.className = 'rule-title';
            titleEl.textContent = rule.name || rule.id;

            const typeBadge = document.createElement('span');
            typeBadge.className = 'badge badge-muted';
            typeBadge.textContent = matchTypeBadgeLabel(rule.matchType);

            const patCode = document.createElement('code');
            patCode.className = 'rule-pattern-code';
            patCode.textContent = rule.matchType === 'port' ? `:${rule.pattern.replace(/^:+/, '')}` : rule.pattern;

            leftGroup.append(toggleLabel, titleEl, typeBadge, patCode);

            const actionGroup = document.createElement('div');
            actionGroup.className = 'rule-actions';

            const btnEdit = document.createElement('button');
            btnEdit.type = 'button';
            btnEdit.className = 'btn btn-ghost btn-sm';
            btnEdit.textContent = t('btnEditSmall');
            btnEdit.addEventListener('click', () => openRuleEditor(idx));

            const btnDel = document.createElement('button');
            btnDel.type = 'button';
            btnDel.className = 'btn-danger-icon';
            btnDel.title = t('tipDeleteRule');
            btnDel.textContent = '🗑️';
            btnDel.addEventListener('click', () => {
                const removedName = rule.name || rule.pattern;
                draftConfig.routeRules.splice(idx, 1);
                if (editingRuleIndex === idx) closeRuleEditor();
                updateTopBadges();
                renderRouteRules();
                void persistDraftSilently(t('toastRuleDeleted', { name: removedName }));
            });

            actionGroup.append(btnEdit, btnDel);
            topRow.append(leftGroup, actionGroup);

            const metaRow = document.createElement('div');
            metaRow.className = 'rule-meta-row';

            const streamTag = document.createElement('span');
            streamTag.className = `meta-mini-tag ${rule.forceUpstreamStream !== false ? 'ok' : ''}`;
            streamTag.textContent = rule.forceUpstreamStream !== false
                ? t('tagForceStreamOn')
                : t('tagForceStreamOff');
            metaRow.appendChild(streamTag);

            const st = latestRouteStatuses.get(rule.id);
            if (rule.keyFilePath) {
                const keyTag = document.createElement('span');
                if (st && st.valid) {
                    keyTag.className = 'meta-mini-tag accent';
                    keyTag.textContent = t('tagHotKeyOk', {
                        file: st.fileLabel,
                        url: st.resolvedBaseUrl,
                        key: st.maskedKey,
                    });
                } else if (st && !st.valid) {
                    keyTag.className = 'meta-mini-tag warn';
                    keyTag.textContent = t('tagHotKeyWarn', { error: st.error || rule.keyFilePath });
                } else {
                    keyTag.className = 'meta-mini-tag accent';
                    keyTag.textContent = t('tagHotKeyShort', { file: rule.keyFilePath.split(/[\\/]/).pop() });
                }
                metaRow.appendChild(keyTag);
            } else if (rule.rewriteBaseUrl) {
                const rwTag = document.createElement('span');
                rwTag.className = 'meta-mini-tag accent';
                rwTag.textContent = t('tagRewriteUrl', { url: rule.rewriteBaseUrl });
                metaRow.appendChild(rwTag);
            } else {
                const directTag = document.createElement('span');
                directTag.className = 'meta-mini-tag';
                directTag.textContent = t('tagDirectIntercept');
                metaRow.appendChild(directTag);
            }

            card.append(topRow, metaRow);
            box.appendChild(card);
        });
    }

    function openRuleEditor(idx = -1) {
        editingRuleIndex = idx;
        const box = $('routeRuleEditor');
        box.classList.remove('hidden');

        if (idx >= 0 && draftConfig.routeRules[idx]) {
            const r = draftConfig.routeRules[idx];
            $('ruleEditorTitle').textContent = t('ruleEditTitle', { name: r.name });
            $('inpRuleId').value = r.id || '';
            $('inpRuleName').value = r.name || '';
            $('selRuleMatchType').value = r.matchType || 'host';
            $('inpRulePattern').value = r.pattern || '';
            $('inpRuleRewriteUrl').value = r.rewriteBaseUrl || '';
            $('inpRuleKeyFile').value = r.keyFilePath || '';
            $('chkRuleForceStream').checked = r.forceUpstreamStream !== false;
            $('chkRuleEnabled').checked = r.enabled !== false;
        } else {
            $('ruleEditorTitle').textContent = t('ruleAddTitle');
            $('inpRuleId').value = `custom-route-${Date.now().toString(36)}`;
            $('inpRuleName').value = '';
            $('selRuleMatchType').value = 'port';
            $('inpRulePattern').value = '';
            $('inpRuleRewriteUrl').value = '';
            $('inpRuleKeyFile').value = '';
            $('chkRuleForceStream').checked = true;
            $('chkRuleEnabled').checked = true;
        }
        $('inpRulePattern').focus();
    }

    function closeRuleEditor() {
        editingRuleIndex = -1;
        $('routeRuleEditor').classList.add('hidden');
    }

    function saveRuleFromEditor() {
        const matchType = $('selRuleMatchType').value;
        const rawPat = ($('inpRulePattern').value || '').trim();
        if (!rawPat) {
            showToast(t('toastNeedPattern'), false);
            return;
        }
        const cleanPattern = matchType === 'port' ? rawPat.replace(/^:+/, '').trim() : rawPat;
        if (matchType === 'port' && !/^\d{2,5}$/.test(cleanPattern)) {
            showToast(t('toastInvalidPort'), false);
            return;
        }

        const nameVal = ($('inpRuleName').value || '').trim() || (
            matchType === 'port'
                ? t('defaultPortRuleName', { port: cleanPattern })
                : t('defaultCustomRuleName', { pat: cleanPattern })
        );
        const ruleObj = {
            id: ($('inpRuleId').value || '').trim() || `custom-${Date.now().toString(36)}`,
            name: nameVal,
            pattern: cleanPattern,
            matchType,
            enabled: $('chkRuleEnabled').checked,
            forceUpstreamStream: $('chkRuleForceStream').checked,
            rewriteBaseUrl: ($('inpRuleRewriteUrl').value || '').trim(),
            keyFilePath: ($('inpRuleKeyFile').value || '').trim(),
        };

        if (editingRuleIndex >= 0 && draftConfig.routeRules[editingRuleIndex]) {
            draftConfig.routeRules[editingRuleIndex] = ruleObj;
        } else {
            draftConfig.routeRules.push(ruleObj);
        }

        closeRuleEditor();
        updateTopBadges();
        renderRouteRules();
        void persistDraftSilently(t('toastRuleSaved', { name: ruleObj.name }));
    }

    function updateThoughtPreview() {
        const style = $('selThoughtStyle').value;
        const customTag = ($('inpCustomTag').value || 'thinking').replace(/[^a-zA-Z0-9_-]/g, '') || 'thinking';
        $('customTagWrap').style.opacity = style === 'custom_tag' ? '1' : '0.45';
        $('inpCustomTag').disabled = style !== 'custom_tag';

        const stepTxt = t('previewSampleStep');
        const bodyTxt = t('previewSampleBody');
        let sample = '';
        if (style === 'thinking_tag') {
            sample = `<thinking>\n${stepTxt}\n</thinking>\n\n${bodyTxt}`;
        } else if (style === 'custom_tag') {
            sample = `<${customTag}>\n${stepTxt}\n</${customTag}>\n\n${bodyTxt}`;
        } else if (style === 'details') {
            sample = `<details class="dsh-bridge-thought"><summary>${t('previewDetailsSummary')}</summary>\n\n${stepTxt}\n\n</details>\n\n${bodyTxt}`;
        } else if (style === 'reasoning_content') {
            sample = `delta.reasoning_content = "${stepTxt}"\ndelta.content = "${bodyTxt}"`;
        } else {
            sample = `${stepTxt}\n\n${bodyTxt}`;
        }
        $('thoughtStylePreview').textContent = `${t('previewHeader')}\n${sample}`;
    }

    function renderBridgeTools() {
        const box = $('bridgeToolList');
        box.innerHTML = '';
        draftConfig.bridgeTools.forEach((tool, idx) => {
            const row = document.createElement('div');
            row.className = 'tool-row';

            const info = document.createElement('div');
            info.className = 'tool-row-info';

            const nameEl = document.createElement('span');
            nameEl.className = 'tool-name';
            nameEl.textContent = tool.name;

            const kindBadge = document.createElement('span');
            kindBadge.className = 'badge badge-muted';
            kindBadge.textContent = tool.kind === 'thought_only' ? t('kindThoughtOnly') : t('kindThoughtAndContent');

            info.append(nameEl, kindBadge);

            const ctrls = document.createElement('div');
            ctrls.className = 'tool-row-controls';

            const lblEnable = document.createElement('label');
            lblEnable.className = 'checkbox-line compact';
            const chkEnable = document.createElement('input');
            chkEnable.type = 'checkbox';
            chkEnable.checked = tool.enabled !== false;
            chkEnable.addEventListener('change', () => {
                draftConfig.bridgeTools[idx].enabled = chkEnable.checked;
            });
            const spEnable = document.createElement('span');
            spEnable.textContent = t('lblUnpackToggle');
            lblEnable.append(chkEnable, spEnable);

            const lblInject = document.createElement('label');
            lblInject.className = 'checkbox-line compact';
            const chkInject = document.createElement('input');
            chkInject.type = 'checkbox';
            chkInject.checked = Boolean(tool.inject);
            chkInject.addEventListener('change', () => {
                draftConfig.bridgeTools[idx].inject = chkInject.checked;
            });
            const spInject = document.createElement('span');
            spInject.textContent = t('lblInjectToggle');
            lblInject.append(chkInject, spInject);

            const btnDel = document.createElement('button');
            btnDel.type = 'button';
            btnDel.className = 'btn-danger-icon';
            btnDel.title = t('tipRemoveTool');
            btnDel.textContent = '🗑️';
            btnDel.addEventListener('click', () => {
                draftConfig.bridgeTools.splice(idx, 1);
                renderBridgeTools();
            });

            ctrls.append(lblEnable, lblInject, btnDel);
            row.append(info, ctrls);
            box.appendChild(row);
        });
    }

    function renderStatsAndEvents(stats = {}, events = []) {
        if (latestStateData) {
            latestStateData.stats = stats;
            latestStateData.recentEvents = events;
        }
        $('statInspected').textContent = String(stats.inspectedRequests ?? 0);
        $('statUpgraded').textContent = String(stats.streamUpgradedRequests ?? 0);
        $('statBridged').textContent = String(stats.bridgedToolCalls ?? 0);
        $('statPreserved').textContent = String(stats.preservedRealToolCalls ?? 0);

        const box = $('recentEventsBox');
        if (!Array.isArray(events) || events.length === 0) {
            box.innerHTML = '';
            const empty = document.createElement('div');
            empty.className = 'empty-hint';
            empty.textContent = t('emptyEvents');
            box.appendChild(empty);
            return;
        }

        box.innerHTML = '';
        for (const ev of events.slice(0, 20)) {
            const row = document.createElement('div');
            row.className = 'event-item';
            const left = document.createElement('span');
            const timeStr = ev.at ? new Date(ev.at).toLocaleTimeString() : '';
            const routeTag = ev.routeName ? ` · [${ev.routeName}]` : '';
            const upgTag = ev.upgradedToStream ? t('evUpgradedTag') : '';
            left.textContent = `[${timeStr}] ${ev.model || 'llm'}${routeTag} · ${ev.host || ''}${upgTag}`;

            const right = document.createElement('span');
            const isQuotaErr = String(ev.reason || '').startsWith('upstream-quota') || String(ev.reason || '').startsWith('upstream-stream-quota');
            const bridgedTxt = isQuotaErr
                ? t('evQuotaAlert', { status: ev.status || 429 })
                : (ev.bridgedCalls > 0
                    ? t('evUnpacked', { tools: ev.bridgedTools.join(', '), count: ev.bridgedCalls })
                    : t('evNoBridge'));
            const realTxt = ev.preservedRealCalls > 0
                ? t('evKeptTools', { tools: ev.realTools.join(', '), count: ev.preservedRealCalls })
                : '';
            const tokTxt = ev.tokensUsed > 0
                ? ` · ${ev.tokensUsed.toLocaleString('en-US')} tok (out:${(ev.completionTokens || 0).toLocaleString('en-US')})`
                : '';
            right.textContent = `${bridgedTxt}${realTxt}${tokTxt} · ${ev.latencyMs ?? 0}ms`;
            right.style.color = isQuotaErr
                ? 'var(--danger)'
                : (ev.bridgedCalls > 0 ? 'var(--accent)' : 'var(--text-muted)');

            row.append(left, right);
            box.appendChild(row);
        }
    }

    function renderSimulationResult() {
        const statusEl = $('simStatusBadge');
        if (latestSimState === 'running') {
            statusEl.textContent = t('simRunning');
            return;
        }
        if (latestSimState === 'failed') {
            statusEl.textContent = t('simFailed');
            return;
        }
        if (!latestSimRes) {
            statusEl.textContent = t('simReady');
            $('simContentOut').textContent = t('simOutPlaceholder');
            $('simToolCountBadge').textContent = t('simPreservedCount', { count: 0 });
            return;
        }

        statusEl.textContent = t('simPassed');
        $('simFinishBadge').textContent = `finish_reason: ${latestSimRes.finalFinishReason ?? 'null'}`;
        $('simContentOut').textContent = latestSimRes.assembledContent
            ? latestSimRes.assembledContent
            : t('simOutEmptyContent');

        if (latestSimRes.assembledReasoning) {
            $('simReasoningWrap').classList.remove('hidden');
            $('simReasoningOut').textContent = latestSimRes.assembledReasoning;
        } else {
            $('simReasoningWrap').classList.add('hidden');
            $('simReasoningOut').textContent = '';
        }

        const preservedCount = Array.isArray(latestSimRes.preservedToolCalls) ? latestSimRes.preservedToolCalls.length : 0;
        $('simToolCountBadge').textContent = t('simPreservedCount', { count: preservedCount });
        $('simToolsOut').textContent = JSON.stringify(latestSimRes.preservedToolCalls ?? [], null, 2);

        const assertions = $('simAssertions');
        assertions.innerHTML = '';
        const badges = [
            {
                ok: latestSimRes.upstreamStreamSent,
                text: latestSimRes.auditEvent?.upgradedToStream
                    ? t('simAssertUpgraded')
                    : t('simAssertSseOk'),
            },
            {
                ok: true,
                text: t('simAssertMergedTools', { tools: (latestSimRes.requestToolsAfterMerge || []).join(', ') }),
            },
            {
                ok: true,
                text: t('simAssertCounts', {
                    bridged: latestSimRes.auditEvent?.bridgedCalls ?? 0,
                    real: preservedCount,
                }),
            },
        ];
        for (const b of badges) {
            const sp = document.createElement('span');
            sp.className = `badge ${b.ok ? 'badge-success' : 'badge-muted'}`;
            sp.textContent = b.text;
            assertions.appendChild(sp);
        }

        $('simRawEventsOut').textContent = JSON.stringify({
            upstreamStreamSent: latestSimRes.upstreamStreamSent,
            downstreamContentType: latestSimRes.downstreamContentType,
            requestToolsAfterMerge: latestSimRes.requestToolsAfterMerge,
            auditEvent: latestSimRes.auditEvent,
            downstreamPayloads: latestSimRes.downstreamEvents,
        }, null, 2);
    }

    function syncFormFromDraft() {
        $('chkGlobalEnabled').checked = draftConfig.enabled !== false;
        $('chkInjectBridgeTools').checked = draftConfig.injectBridgeTools !== false;
        $('chkForceUpstreamStream').checked = draftConfig.forceUpstreamStream !== false;
        $('chkFriendlyQuotaNotice').checked = draftConfig.friendlyChatNoticeOnQuotaError !== false;
        $('selThoughtStyle').value = draftConfig.thoughtStyle || 'thinking_tag';
        $('inpCustomTag').value = draftConfig.customThoughtTag || 'thinking';
        $('chkStripMarker').checked = draftConfig.stripMarkerOnInject !== false;
        updateTopBadges();
        updateThoughtPreview();
        renderRouteRules();
        renderBridgeTools();
    }

    function collectDraftFromForm() {
        draftConfig.enabled = $('chkGlobalEnabled').checked;
        draftConfig.injectBridgeTools = $('chkInjectBridgeTools').checked;
        draftConfig.forceUpstreamStream = $('chkForceUpstreamStream').checked;
        draftConfig.friendlyChatNoticeOnQuotaError = $('chkFriendlyQuotaNotice').checked;
        draftConfig.thoughtStyle = $('selThoughtStyle').value;
        draftConfig.customThoughtTag = ($('inpCustomTag').value || 'thinking').trim();
        draftConfig.stripMarkerOnInject = $('chkStripMarker').checked;
        return draftConfig;
    }

    async function loadState() {
        const data = await apiFetch('/state');
        draftConfig = structuredClone(data.config);
        indexRouteStatuses(data.routeStatuses);
        syncFormFromDraft();
        renderUsageDashboard(data);
        renderStatsAndEvents(data.stats, data.recentEvents);
    }

    async function runSimulation(presetId) {
        document.querySelectorAll('.btn-sim').forEach(b => {
            b.classList.toggle('active', b.dataset.preset === presetId);
        });
        latestSimState = 'running';
        renderSimulationResult();
        try {
            const currentDraft = collectDraftFromForm();
            const res = await apiFetch('/simulate', {
                method: 'POST',
                body: JSON.stringify({
                    presetId,
                    overrideConfig: currentDraft,
                }),
            });
            latestSimRes = res;
            latestSimState = 'passed';
            renderSimulationResult();
        } catch (err) {
            latestSimState = 'failed';
            renderSimulationResult();
            showToast(t('toastSimErr', { err: err.message }), false);
        }
    }

    async function handleResetUsage() {
        try {
            const res = await apiFetch('/reset-usage', { method: 'POST', body: '{}' });
            renderUsageDashboard(res);
            showToast(t('toastUsageReset'), true);
        } catch (err) {
            showToast(t('toastResetErr', { err: err.message }), false);
        }
    }

    // Bind language buttons
    document.querySelectorAll('.lang-btn').forEach(btn => {
        btn.addEventListener('click', () => setLanguage(btn.dataset.lang));
    });

    // Wire events
    $('chkGlobalEnabled').addEventListener('change', () => {
        draftConfig.enabled = $('chkGlobalEnabled').checked;
        updateTopBadges();
        void persistDraftSilently(draftConfig.enabled ? t('globalOn') : t('globalOff'));
    });

    $('chkForceUpstreamStream').addEventListener('change', () => {
        draftConfig.forceUpstreamStream = $('chkForceUpstreamStream').checked;
        updateTopBadges();
    });

    $('selThoughtStyle').addEventListener('change', updateThoughtPreview);
    $('inpCustomTag').addEventListener('input', updateThoughtPreview);

    $('btnOpenAddRule').addEventListener('click', () => openRuleEditor(-1));
    $('btnCancelRule').addEventListener('click', closeRuleEditor);
    $('btnCancelRuleTop').addEventListener('click', closeRuleEditor);
    $('btnConfirmRule').addEventListener('click', saveRuleFromEditor);
    $('inpRulePattern').addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            e.preventDefault();
            saveRuleFromEditor();
        }
    });

    $('btnResetUsage').addEventListener('click', handleResetUsage);
    $('btnBannerResetUsage').addEventListener('click', handleResetUsage);
    $('btnDismissAlert').addEventListener('click', async () => {
        try {
            const res = await apiFetch('/dismiss-alert', { method: 'POST', body: '{}' });
            renderUsageDashboard(res);
        } catch (err) {
            showToast(t('toastResetErr', { err: err.message }), false);
        }
    });

    $('btnAddTool').addEventListener('click', () => {
        const rawName = ($('inpNewToolName').value || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '');
        if (!rawName) {
            showToast(t('toastNeedToolName'), false);
            return;
        }
        if (draftConfig.bridgeTools.some(tItem => tItem.name === rawName)) {
            showToast(t('toastDupTool', { name: rawName }), false);
            return;
        }
        const kind = $('selNewToolKind').value;
        draftConfig.bridgeTools.push({
            name: rawName,
            enabled: true,
            inject: $('chkNewToolInject').checked,
            kind,
            thoughtFields: ['thought', 'thinking'],
            contentFields: kind === 'thought_only' ? [] : ['content', 'text'],
        });
        $('inpNewToolName').value = '';
        renderBridgeTools();
    });

    $('btnSaveConfig').addEventListener('click', async () => {
        try {
            const payload = collectDraftFromForm();
            const saved = await apiFetch('/config', {
                method: 'POST',
                body: JSON.stringify({ config: payload }),
            });
            draftConfig = structuredClone(saved.config);
            indexRouteStatuses(saved.routeStatuses);
            syncFormFromDraft();
            renderUsageDashboard(saved);
            showToast(t('toastConfigSaved'), true);
        } catch (err) {
            showToast(t('toastSaveErr', { err: err.message }), false);
        }
    });

    $('btnResetConfig').addEventListener('click', async () => {
        try {
            const res = await apiFetch('/reset-config', { method: 'POST', body: '{}' });
            draftConfig = structuredClone(res.config);
            indexRouteStatuses(res.routeStatuses);
            syncFormFromDraft();
            renderUsageDashboard(res);
            showToast(t('toastConfigReset'), true);
        } catch (err) {
            showToast(t('toastResetErr', { err: err.message }), false);
        }
    });

    $('btnRefresh').addEventListener('click', async () => {
        try {
            await loadState();
            showToast(t('toastRefreshed'), true);
        } catch (err) {
            showToast(t('toastInitErr', { err: err.message }), false);
        }
    });

    $('btnClearStats').addEventListener('click', async () => {
        try {
            const res = await apiFetch('/clear-stats', { method: 'POST', body: '{}' });
            renderStatsAndEvents(res.stats, res.recentEvents);
            showToast(t('toastLogCleared'), true);
        } catch (err) {
            showToast(t('toastResetErr', { err: err.message }), false);
        }
    });

    document.querySelectorAll('.btn-sim').forEach(btn => {
        btn.addEventListener('click', () => runSimulation(btn.dataset.preset));
    });

    // Initial bootstrap (Default EN unless stored in localStorage)
    applyStaticTranslations();
    loadState()
        .then(() => runSimulation('pg_keepalive_nonstream'))
        .catch(err => showToast(t('toastInitErr', { err: err.message }), false));
})();
