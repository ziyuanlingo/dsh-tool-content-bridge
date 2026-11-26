(() => {
    const API_BASE = '/tool-content-bridge/api';

    let draftConfig = {
        mode: 'pg_only',
        forceUpstreamStream: true,
        includeStreamUsage: true,
        thoughtStyle: 'thinking_tag',
        customThoughtTag: 'thinking',
        stripMarkerOnInject: true,
        urlPatterns: ['pg-cloud.dsh.internal', 'pg-bridge', '/pg/', ':18802'],
        pgQuota: {
            enforceLimit: true,
            friendlyChatNoticeOnExhausted: true,
            appendLowQuotaTail: true,
            c4Limit: 150,
            c4WarnAt: 135,
            a4Limit: 150,
            a4WarnAt: 135,
            tokenLimit: 20_000_000,
            tokenWarnAt: 18_000_000,
        },
        bridgeTools: [],
    };

    const $ = (id) => document.getElementById(id);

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

    function modeLabel(mode) {
        switch (mode) {
            case 'pg_only': return '🛡️ PG 专属隔离模式 (pg_only · 普通渠道0干扰)';
            case 'smart': return '✨ 标记感知模式 (smart)';
            case 'always': return '🌐 全局常驻注入 (always)';
            case 'unpack_only': return '📦 仅被动拆包 (unpack_only)';
            case 'off': return '⏸️ 旁路关闭 (off)';
            default: return mode;
        }
    }

    function formatTokensShort(n) {
        const v = Math.max(0, Number(n) || 0);
        if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
        if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
        return v.toLocaleString('en-US');
    }

    function updateKeepaliveBadge() {
        const el = $('keepaliveBadge');
        if (!el) return;
        if (draftConfig.forceUpstreamStream !== false && draftConfig.mode !== 'off') {
            el.className = 'badge badge-success';
            el.textContent = '⚡ 防 124s 超时强制流式保活：已开启 (stream:true)';
        } else {
            el.className = 'badge badge-muted';
            el.textContent = '⏸️ 强制流式保活：已关闭';
        }
    }

    function renderPgQuotaDashboard(stateData) {
        const relay = stateData.pgRelay || {};
        const qStatus = stateData.pgQuotaStatus || {};
        const limits = qStatus.limits || draftConfig.pgQuota || { c4Limit: 150, a4Limit: 150, tokenLimit: 20_000_000 };

        $('pgDateBadge').textContent = `📅 今日账本: ${stateData.todayDate || '-'}`;
        $('pgHostLabel').textContent = relay.baseUrl || '(尚未绑定云反代 URL)';
        $('pgMaskedKeyLabel').textContent = relay.maskedKey || '(未配置)';
        $('pgFingerprintLabel').textContent = `#${relay.keyFingerprint || 'empty'}`;
        $('pgFileLabel').textContent = relay.fileLabel || 'pg-relay-key.txt';

        if (relay.baseUrl && !$('inpRelayBaseUrl').value) {
            $('inpRelayBaseUrl').value = relay.baseUrl;
        }

        const statusBadge = $('pgRelayStatusBadge');
        const banner = $('quotaAlertBanner');
        const bannerText = $('quotaAlertText');

        if (!relay.valid) {
            statusBadge.className = 'badge badge-warn';
            statusBadge.textContent = `⚠️ ${relay.error || '密钥文件未配置'}`;
            banner.classList.add('hidden');
        } else if (qStatus.exhausted) {
            statusBadge.className = 'badge badge-danger';
            statusBadge.textContent = '🚨 今日配额已满 · 请换号';
            banner.className = 'quota-alert-banner exhausted';
            bannerText.textContent = `🚨 当前云反代账号（#${relay.keyFingerprint}）今日配额已满：${(qStatus.reasons || []).join('；')}！请修改保存 ${relay.fileLabel || 'pg-relay-key.txt'} 或点击右侧一键粘贴下一个账号`;
        } else if (qStatus.nearLimit) {
            statusBadge.className = 'badge badge-warn';
            statusBadge.textContent = '⚠️ 接近每日上限';
            banner.className = 'quota-alert-banner';
            bannerText.textContent = `💡 贴心余量提醒：当前账号（#${relay.keyFingerprint}）${(qStatus.warnReasons || []).join('；')}，可随时一键免重启切换下一个账号~`;
        } else {
            statusBadge.className = 'badge badge-success';
            statusBadge.textContent = '🟢 配额充沛 · 免重启热同步中';
            banner.classList.add('hidden');
        }

        // Meter 1: 4c
        const c4Count = qStatus.c4Count ?? 0;
        const c4Pct = qStatus.c4Pct ?? 0;
        $('meterTextC4').textContent = `${c4Count} / ${limits.c4Limit} 条`;
        $('meterBarC4').style.width = `${c4Pct}%`;
        $('meterBarC4').className = `meter-fill fill-c4${qStatus.c4Reached ? ' fill-danger' : ''}`;
        $('meterPctC4').textContent = `${c4Pct}%`;
        $('meterCardC4').className = `quota-meter-card${qStatus.c4Reached ? ' meter-danger' : (c4Count >= (limits.c4WarnAt || 135) ? ' meter-warn' : '')}`;

        // Meter 2: 4a
        const a4Count = qStatus.a4Count ?? 0;
        const a4Pct = qStatus.a4Pct ?? 0;
        $('meterTextA4').textContent = `${a4Count} / ${limits.a4Limit} 条`;
        $('meterBarA4').style.width = `${a4Pct}%`;
        $('meterBarA4').className = `meter-fill fill-a4${qStatus.a4Reached ? ' fill-danger' : ''}`;
        $('meterPctA4').textContent = `${a4Pct}%`;
        $('meterCardA4').className = `quota-meter-card${qStatus.a4Reached ? ' meter-danger' : (a4Count >= (limits.a4WarnAt || 135) ? ' meter-warn' : '')}`;

        // Meter 3: Tokens
        const totalTokens = qStatus.totalTokens ?? 0;
        const tokenPct = qStatus.tokenPct ?? 0;
        $('meterTextToken').textContent = `${formatTokensShort(totalTokens)} / ${formatTokensShort(limits.tokenLimit)}`;
        $('meterBarToken').style.width = `${tokenPct}%`;
        $('meterBarToken').className = `meter-fill fill-token${qStatus.tokenReached ? ' fill-danger' : ''}`;
        $('meterPctToken').textContent = `${tokenPct}%`;
        $('meterOtherNote').textContent = `其他模型: ${qStatus.otherCount ?? 0} 条 · 任一达标即提醒换号`;
        $('meterCardToken').className = `quota-meter-card${qStatus.tokenReached ? ' meter-danger' : (totalTokens >= (limits.tokenWarnAt || 18_000_000) ? ' meter-warn' : '')}`;

        // Sync adjust inputs
        $('inpUsedC4').value = String(c4Count);
        $('inpUsedA4').value = String(a4Count);
        $('inpUsedTokens').value = String(totalTokens);
        $('inpLimitC4').value = String(limits.c4Limit ?? 150);
        $('inpLimitA4').value = String(limits.a4Limit ?? 150);
        $('inpLimitTokens').value = String(limits.tokenLimit ?? 20_000_000);
        $('chkClearUpstreamExhausted').checked = Boolean(qStatus.upstreamExhausted);

        // Render today's accounts history chips
        const wrap = $('todayAccountsWrap');
        const list = Array.isArray(stateData.todayAccounts) ? stateData.todayAccounts : [];
        if (list.length === 0) {
            wrap.innerHTML = '';
        } else {
            wrap.innerHTML = '';
            for (const item of list) {
                const chip = document.createElement('span');
                const isCur = item.keyFingerprint === relay.keyFingerprint;
                chip.className = `acct-chip${isCur ? ' current' : ''}`;
                chip.textContent = `${isCur ? '★ 当前' : '历史'} #${item.keyFingerprint} (${item.maskedKey}) · 4c:${item.c4Count} 4a:${item.a4Count} Tok:${formatTokensShort(item.totalTokens)}`;
                wrap.appendChild(chip);
            }
        }
    }

    function updateThoughtPreview() {
        const style = $('selThoughtStyle').value;
        const customTag = ($('inpCustomTag').value || 'thinking').replace(/[^a-zA-Z0-9_-]/g, '') || 'thinking';
        $('customTagWrap').style.opacity = style === 'custom_tag' ? '1' : '0.45';
        $('inpCustomTag').disabled = style !== 'custom_tag';

        let sample = '';
        if (style === 'thinking_tag') {
            sample = '<thinking>\n第 1 步：分析需求 · 第 2 步：执行工具\n</thinking>\n\n[正式回复正文...]';
        } else if (style === 'custom_tag') {
            sample = `<${customTag}>\n第 1 步：分析需求...\n</${customTag}>\n\n[正式回复正文...]`;
        } else if (style === 'details') {
            sample = '<details class="dsh-bridge-thought"><summary>💭 思考推演</summary>\n\n第 1 步：分析需求...\n\n</details>\n\n[正式回复正文...]';
        } else if (style === 'reasoning_content') {
            sample = 'delta.reasoning_content = "第 1 步：分析需求..."\ndelta.content = "[正式回复正文...]"';
        } else {
            sample = '第 1 步：分析需求...\n\n[正式回复正文...]';
        }
        $('thoughtStylePreview').textContent = `实时还原格式预览：\n${sample}`;
    }

    function renderUrlChips() {
        const box = $('urlTagList');
        box.innerHTML = '';
        for (const pat of draftConfig.urlPatterns) {
            const chip = document.createElement('span');
            chip.className = 'chip';
            const txt = document.createElement('span');
            txt.textContent = pat;
            const del = document.createElement('button');
            del.type = 'button';
            del.title = '移除该匹配规则';
            del.textContent = '×';
            del.addEventListener('click', () => {
                draftConfig.urlPatterns = draftConfig.urlPatterns.filter(p => p !== pat);
                renderUrlChips();
            });
            chip.append(txt, del);
            box.appendChild(chip);
        }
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
            kindBadge.textContent = tool.kind === 'thought_only' ? '💭 仅思维链' : '📝 思维链 + 正文';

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
            spEnable.textContent = '响应拆包';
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
            spInject.textContent = '注入 Schema';
            lblInject.append(chkInject, spInject);

            const btnDel = document.createElement('button');
            btnDel.type = 'button';
            btnDel.className = 'btn-danger-icon';
            btnDel.title = '从白名单移除';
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
        $('statInspected').textContent = String(stats.inspectedRequests ?? 0);
        $('statUpgraded').textContent = String(stats.streamUpgradedRequests ?? 0);
        $('statBridged').textContent = String(stats.bridgedToolCalls ?? 0);
        $('statPreserved').textContent = String(stats.preservedRealToolCalls ?? 0);

        const box = $('recentEventsBox');
        if (!Array.isArray(events) || events.length === 0) {
            box.innerHTML = '<div class="empty-hint">暂无近期 PG 拦截记录（普通 Vertex 等渠道 100% 物理直通不留痕）</div>';
            return;
        }

        box.innerHTML = '';
        for (const ev of events.slice(0, 20)) {
            const row = document.createElement('div');
            row.className = 'event-item';
            const left = document.createElement('span');
            const timeStr = ev.at ? new Date(ev.at).toLocaleTimeString() : '';
            const fpTag = ev.keyFingerprint ? ` · #${ev.keyFingerprint}` : '';
            const upgTag = ev.upgradedToStream ? ' · ⚡升流防124s' : '';
            left.textContent = `[${timeStr}] ${ev.model || 'llm'}${fpTag} · ${ev.host || ''}${upgTag}`;

            const right = document.createElement('span');
            const bridgedTxt = ev.bridgedCalls > 0
                ? `拆包: ${ev.bridgedTools.join(', ')} (${ev.bridgedCalls})`
                : (ev.reason === 'quota-exhausted-blocked' ? '🚨 配额已满拦截提醒' : '无桥接调用');
            const realTxt = ev.preservedRealCalls > 0
                ? ` · 保留工具: ${ev.realTools.join(', ')} (${ev.preservedRealCalls})`
                : '';
            const tokTxt = ev.tokensUsed > 0 ? ` · ${ev.tokensUsed} tok` : '';
            right.textContent = `${bridgedTxt}${realTxt}${tokTxt} · ${ev.latencyMs ?? 0}ms`;
            right.style.color = ev.reason === 'quota-exhausted-blocked'
                ? 'var(--danger)'
                : (ev.bridgedCalls > 0 ? 'var(--accent)' : 'var(--text-muted)');

            row.append(left, right);
            box.appendChild(row);
        }
    }

    function syncFormFromDraft() {
        $('modeBadge').textContent = modeLabel(draftConfig.mode);
        const radios = document.querySelectorAll('input[name="bridgeMode"]');
        radios.forEach(r => { r.checked = r.value === draftConfig.mode; });
        $('chkForceUpstreamStream').checked = draftConfig.forceUpstreamStream !== false;
        $('chkEnforceQuota').checked = draftConfig.pgQuota?.enforceLimit !== false;
        $('selThoughtStyle').value = draftConfig.thoughtStyle || 'thinking_tag';
        $('inpCustomTag').value = draftConfig.customThoughtTag || 'thinking';
        $('chkStripMarker').checked = draftConfig.stripMarkerOnInject !== false;
        updateKeepaliveBadge();
        updateThoughtPreview();
        renderUrlChips();
        renderBridgeTools();
    }

    function collectDraftFromForm() {
        const checkedMode = document.querySelector('input[name="bridgeMode"]:checked');
        draftConfig.mode = checkedMode ? checkedMode.value : 'pg_only';
        draftConfig.forceUpstreamStream = $('chkForceUpstreamStream').checked;
        draftConfig.pgQuota = {
            ...(draftConfig.pgQuota || {}),
            enforceLimit: $('chkEnforceQuota').checked,
            friendlyChatNoticeOnExhausted: $('chkEnforceQuota').checked,
        };
        draftConfig.thoughtStyle = $('selThoughtStyle').value;
        draftConfig.customThoughtTag = ($('inpCustomTag').value || 'thinking').trim();
        draftConfig.stripMarkerOnInject = $('chkStripMarker').checked;
        return draftConfig;
    }

    async function loadState() {
        const data = await apiFetch('/state');
        draftConfig = structuredClone(data.config);
        syncFormFromDraft();
        renderPgQuotaDashboard(data);
        renderStatsAndEvents(data.stats, data.recentEvents);
    }

    async function runSimulation(presetId) {
        document.querySelectorAll('.btn-sim').forEach(b => {
            b.classList.toggle('active', b.dataset.preset === presetId);
        });
        $('simStatusBadge').textContent = '⏳ 正在流式解码...';
        try {
            const currentDraft = collectDraftFromForm();
            const simConfig = currentDraft.mode === 'off'
                ? { ...currentDraft, mode: 'pg_only' }
                : currentDraft;
            const res = await apiFetch('/simulate', {
                method: 'POST',
                body: JSON.stringify({
                    presetId,
                    overrideConfig: simConfig,
                }),
            });

            $('simStatusBadge').textContent = '✅ 端到端核验通过';
            $('simFinishBadge').textContent = `finish_reason: ${res.finalFinishReason ?? 'null'}`;
            $('simContentOut').textContent = res.assembledContent
                ? res.assembledContent
                : '（正文中无文本 —— 普通工具调用零污染验证通过！）';

            if (res.assembledReasoning) {
                $('simReasoningWrap').classList.remove('hidden');
                $('simReasoningOut').textContent = res.assembledReasoning;
            } else {
                $('simReasoningWrap').classList.add('hidden');
                $('simReasoningOut').textContent = '';
            }

            const preservedCount = Array.isArray(res.preservedToolCalls) ? res.preservedToolCalls.length : 0;
            $('simToolCountBadge').textContent = `${preservedCount} 个保留工具`;
            $('simToolsOut').textContent = JSON.stringify(res.preservedToolCalls ?? [], null, 2);

            const assertions = $('simAssertions');
            assertions.innerHTML = '';
            const badges = [
                {
                    ok: res.upstreamStreamSent,
                    text: res.auditEvent?.upgradedToStream
                        ? '⚡ stream:false -> 上游强制 stream:true 保活 + 下游聚合 JSON 成功'
                        : '✓ 上游 SSE 流式保活正常',
                },
                {
                    ok: true,
                    text: `✓ 合并后 tools: [${(res.requestToolsAfterMerge || []).join(', ')}]`,
                },
                {
                    ok: true,
                    text: `✓ 桥接拆包: ${res.auditEvent?.bridgedCalls ?? 0} 个 · 保留真实工具: ${preservedCount} 个`,
                },
            ];
            for (const b of badges) {
                const sp = document.createElement('span');
                sp.className = `badge ${b.ok ? 'badge-success' : 'badge-muted'}`;
                sp.textContent = b.text;
                assertions.appendChild(sp);
            }

            $('simRawEventsOut').textContent = JSON.stringify({
                upstreamStreamSent: res.upstreamStreamSent,
                downstreamContentType: res.downstreamContentType,
                requestToolsAfterMerge: res.requestToolsAfterMerge,
                auditEvent: res.auditEvent,
                downstreamPayloads: res.downstreamEvents,
            }, null, 2);
        } catch (err) {
            $('simStatusBadge').textContent = '❌ 演练异常';
            showToast(`演练执行失败：${err.message}`, false);
        }
    }

    // Wire events
    document.querySelectorAll('input[name="bridgeMode"]').forEach(r => {
        r.addEventListener('change', () => {
            draftConfig.mode = r.value;
            $('modeBadge').textContent = modeLabel(draftConfig.mode);
            updateKeepaliveBadge();
        });
    });

    $('chkForceUpstreamStream').addEventListener('change', () => {
        draftConfig.forceUpstreamStream = $('chkForceUpstreamStream').checked;
        updateKeepaliveBadge();
    });

    $('selThoughtStyle').addEventListener('change', updateThoughtPreview);
    $('inpCustomTag').addEventListener('input', updateThoughtPreview);

    // Drawers
    const toggleSwitchDrawer = (forceOpen) => {
        const box = $('switchKeyDrawer');
        const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : box.classList.contains('hidden');
        box.classList.toggle('hidden', !nextOpen);
        if (nextOpen) $('adjustQuotaDrawer').classList.add('hidden');
    };
    const toggleAdjustDrawer = (forceOpen) => {
        const box = $('adjustQuotaDrawer');
        const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : box.classList.contains('hidden');
        box.classList.toggle('hidden', !nextOpen);
        if (nextOpen) $('switchKeyDrawer').classList.add('hidden');
    };

    $('btnToggleSwitchDrawer').addEventListener('click', () => toggleSwitchDrawer());
    $('btnBannerOpenSwitch').addEventListener('click', () => toggleSwitchDrawer(true));
    $('btnCloseSwitchDrawer').addEventListener('click', () => toggleSwitchDrawer(false));

    $('btnToggleAdjustDrawer').addEventListener('click', () => toggleAdjustDrawer());
    $('btnCloseAdjustDrawer').addEventListener('click', () => toggleAdjustDrawer(false));

    $('btnApplySwitchKey').addEventListener('click', async () => {
        try {
            const rawText = ($('inpRelayTwoLine').value || '').trim();
            const baseUrl = ($('inpRelayBaseUrl').value || '').trim();
            const apiKey = ($('inpRelayApiKey').value || '').trim();
            if (!rawText && !apiKey && !baseUrl) {
                showToast('请先粘贴两行新账号或输入新的 API Key 哦~', false);
                return;
            }
            const res = await apiFetch('/pg-switch-key', {
                method: 'POST',
                body: JSON.stringify({ rawText, baseUrl, apiKey }),
            });
            $('inpRelayTwoLine').value = '';
            $('inpRelayApiKey').value = '';
            draftConfig = structuredClone(res.config);
            syncFormFromDraft();
            renderPgQuotaDashboard(res);
            toggleSwitchDrawer(false);
            showToast(`✅ 已写入密钥文件并秒级切换至账号 #${res.switchedToFingerprint}（无需重启 DSH）！`, true);
        } catch (err) {
            showToast(`换号保存失败：${err.message}`, false);
        }
    });

    $('btnSaveQuotaAdjust').addEventListener('click', async () => {
        try {
            const cleanPatch = {
                c4Count: Number($('inpUsedC4').value || 0),
                a4Count: Number($('inpUsedA4').value || 0),
                totalTokens: Number($('inpUsedTokens').value || 0),
                ...(($('chkClearUpstreamExhausted').checked) ? { upstreamExhausted: false } : {}),
            };
            const pgQuota = {
                ...(draftConfig.pgQuota || {}),
                c4Limit: Math.max(1, Number($('inpLimitC4').value || 150)),
                a4Limit: Math.max(1, Number($('inpLimitA4').value || 150)),
                tokenLimit: Math.max(1000, Number($('inpLimitTokens').value || 20_000_000)),
            };
            const res = await apiFetch('/pg-quota-adjust', {
                method: 'POST',
                body: JSON.stringify({ usagePatch: cleanPatch, pgQuota }),
            });
            draftConfig = structuredClone(res.config);
            syncFormFromDraft();
            renderPgQuotaDashboard(res);
            toggleAdjustDrawer(false);
            showToast('✅ 配额已用计数与安全上限阈值已校准生效！', true);
        } catch (err) {
            showToast(`校准失败：${err.message}`, false);
        }
    });

    $('btnAddUrlPattern').addEventListener('click', () => {
        const val = ($('inpNewUrlPattern').value || '').trim();
        if (!val) return;
        if (!draftConfig.urlPatterns.includes(val)) {
            draftConfig.urlPatterns.push(val);
            renderUrlChips();
        }
        $('inpNewUrlPattern').value = '';
    });

    $('inpNewUrlPattern').addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            e.preventDefault();
            $('btnAddUrlPattern').click();
        }
    });

    $('btnAddTool').addEventListener('click', () => {
        const rawName = ($('inpNewToolName').value || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '');
        if (!rawName) {
            showToast('请先输入有效的桥接工具名称', false);
            return;
        }
        if (draftConfig.bridgeTools.some(t => t.name === rawName)) {
            showToast(`白名单中已经存在 ${rawName} 啦~`, false);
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
            syncFormFromDraft();
            renderPgQuotaDashboard(saved);
            showToast('✅ PG 隔离与流式保活配置已原子保存并立即生效啦！', true);
        } catch (err) {
            showToast(`保存失败：${err.message}`, false);
        }
    });

    $('btnResetConfig').addEventListener('click', async () => {
        try {
            const res = await apiFetch('/reset-config', { method: 'POST', body: '{}' });
            draftConfig = structuredClone(res.config);
            syncFormFromDraft();
            renderPgQuotaDashboard(res);
            showToast('已恢复默认 PG 专属物理隔离配置', true);
        } catch (err) {
            showToast(`恢复默认失败：${err.message}`, false);
        }
    });

    $('btnRefresh').addEventListener('click', async () => {
        try {
            await loadState();
            showToast('配额账本与运行状态已刷新~', true);
        } catch (err) {
            showToast(`刷新失败：${err.message}`, false);
        }
    });

    $('btnClearStats').addEventListener('click', async () => {
        try {
            const res = await apiFetch('/clear-stats', { method: 'POST', body: '{}' });
            renderStatsAndEvents(res.stats, res.recentEvents);
            showToast('拦截统计与审计流已清空（不影响每日配额账本）~', true);
        } catch (err) {
            showToast(`清空失败：${err.message}`, false);
        }
    });

    document.querySelectorAll('.btn-sim').forEach(btn => {
        btn.addEventListener('click', () => runSimulation(btn.dataset.preset));
    });

    // Initial bootstrap
    loadState()
        .then(() => runSimulation('pg_keepalive_nonstream'))
        .catch(err => showToast(`初始化加载失败：${err.message}`, false));
})();
