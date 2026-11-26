(() => {
    const API_BASE = '/tool-content-bridge/api';

    let draftConfig = {
        mode: 'smart',
        thoughtStyle: 'thinking_tag',
        customThoughtTag: 'thinking',
        stripMarkerOnInject: true,
        urlPatterns: ['pg-bridge', 'aistudio', '/pg/', ':18802', ':8318'],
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
        }, 3600);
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
            case 'smart': return '✨ 智能感知模式 (smart)';
            case 'always': return '🌐 全局常驻注入 (always)';
            case 'unpack_only': return '📦 仅被动拆包 (unpack_only)';
            case 'off': return '⏸️ 旁路关闭 (off)';
            default: return mode;
        }
    }

    function updateThoughtPreview() {
        const style = $('selThoughtStyle').value;
        const customTag = ($('inpCustomTag').value || 'thinking').replace(/[^a-zA-Z0-9_-]/g, '') || 'thinking';
        $('customTagWrap').style.opacity = style === 'custom_tag' ? '1' : '0.45';
        $('inpCustomTag').disabled = style !== 'custom_tag';

        let sample = '';
        if (style === 'thinking_tag') {
            sample = '<thinking>\n第 1 步：分析需求 · 第 2 步：执行业务工具\n</thinking>\n\n[正式回复正文...]';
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
        $('statInjected').textContent = String(stats.injectedRequests ?? 0);
        $('statBridged').textContent = String(stats.bridgedToolCalls ?? 0);
        $('statPreserved').textContent = String(stats.preservedRealToolCalls ?? 0);

        const box = $('recentEventsBox');
        if (!Array.isArray(events) || events.length === 0) {
            box.innerHTML = '<div class="empty-hint">暂无近期拦截记录，发起对话或运行演练后将实时显示桥接统计。</div>';
            return;
        }

        box.innerHTML = '';
        for (const ev of events.slice(0, 20)) {
            const row = document.createElement('div');
            row.className = 'event-item';
            const left = document.createElement('span');
            const timeStr = ev.at ? new Date(ev.at).toLocaleTimeString() : '';
            left.textContent = `[${timeStr}] ${(ev.protocol || 'llm').toUpperCase()} · ${ev.host || ''}${ev.path || ''} (${ev.reason || ''})`;

            const right = document.createElement('span');
            const bridgedTxt = ev.bridgedCalls > 0
                ? `拆包: ${ev.bridgedTools.join(', ')} (${ev.bridgedCalls})`
                : '无桥接调用';
            const realTxt = ev.preservedRealCalls > 0
                ? ` · 保留工具: ${ev.realTools.join(', ')} (${ev.preservedRealCalls})`
                : '';
            right.textContent = `${bridgedTxt}${realTxt} · ${ev.latencyMs ?? 0}ms`;
            right.style.color = ev.bridgedCalls > 0 ? 'var(--accent)' : 'var(--text-muted)';

            row.append(left, right);
            box.appendChild(row);
        }
    }

    function syncFormFromDraft() {
        $('modeBadge').textContent = modeLabel(draftConfig.mode);
        const radios = document.querySelectorAll('input[name="bridgeMode"]');
        radios.forEach(r => { r.checked = r.value === draftConfig.mode; });
        $('selThoughtStyle').value = draftConfig.thoughtStyle || 'thinking_tag';
        $('inpCustomTag').value = draftConfig.customThoughtTag || 'thinking';
        $('chkStripMarker').checked = draftConfig.stripMarkerOnInject !== false;
        updateThoughtPreview();
        renderUrlChips();
        renderBridgeTools();
    }

    function collectDraftFromForm() {
        const checkedMode = document.querySelector('input[name="bridgeMode"]:checked');
        draftConfig.mode = checkedMode ? checkedMode.value : 'smart';
        draftConfig.thoughtStyle = $('selThoughtStyle').value;
        draftConfig.customThoughtTag = ($('inpCustomTag').value || 'thinking').trim();
        draftConfig.stripMarkerOnInject = $('chkStripMarker').checked;
        return draftConfig;
    }

    async function loadState() {
        const data = await apiFetch('/state');
        draftConfig = structuredClone(data.config);
        syncFormFromDraft();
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
                ? { ...currentDraft, mode: 'smart' }
                : currentDraft;
            const res = await apiFetch('/simulate', {
                method: 'POST',
                body: JSON.stringify({
                    presetId,
                    overrideConfig: simConfig,
                }),
            });

            $('simStatusBadge').textContent = '✅ 流式核验通过';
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
                    ok: res.markerStrippedCleanly,
                    text: res.markerStrippedCleanly ? '✓ 激活标记已无痕擦除' : 'ℹ 未启用标记擦除',
                },
                {
                    ok: true,
                    text: `✓ 请求合并后 tools: [${(res.requestToolsAfterMerge || []).join(', ')}]`,
                },
                {
                    ok: true,
                    text: `✓ 桥接拆包: ${res.auditEvent?.bridgedCalls ?? 0} 个 · 原样保留真实工具: ${preservedCount} 个`,
                },
            ];
            for (const b of badges) {
                const sp = document.createElement('span');
                sp.className = `badge ${b.ok ? 'badge-success' : 'badge-muted'}`;
                sp.textContent = b.text;
                assertions.appendChild(sp);
            }

            $('simRawEventsOut').textContent = JSON.stringify({
                requestToolsAfterMerge: res.requestToolsAfterMerge,
                auditEvent: res.auditEvent,
                downstreamSseEvents: res.downstreamEvents,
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
        });
    });

    $('selThoughtStyle').addEventListener('change', updateThoughtPreview);
    $('inpCustomTag').addEventListener('input', updateThoughtPreview);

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
            showToast(`白名单中已存在工具 ${rawName}`, false);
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
            showToast('✅ 配置已原子保存并立即生效', true);
        } catch (err) {
            showToast(`保存失败：${err.message}`, false);
        }
    });

    $('btnResetConfig').addEventListener('click', async () => {
        try {
            const res = await apiFetch('/reset-config', { method: 'POST', body: '{}' });
            draftConfig = structuredClone(res.config);
            syncFormFromDraft();
            showToast('已恢复默认桥接配置', true);
        } catch (err) {
            showToast(`恢复默认失败：${err.message}`, false);
        }
    });

    $('btnRefresh').addEventListener('click', async () => {
        try {
            await loadState();
            showToast('状态已刷新', true);
        } catch (err) {
            showToast(`刷新失败：${err.message}`, false);
        }
    });

    $('btnClearStats').addEventListener('click', async () => {
        try {
            const res = await apiFetch('/clear-stats', { method: 'POST', body: '{}' });
            renderStatsAndEvents(res.stats, res.recentEvents);
            showToast('统计计数与审计流已清空', true);
        } catch (err) {
            showToast(`清空失败：${err.message}`, false);
        }
    });

    document.querySelectorAll('.btn-sim').forEach(btn => {
        btn.addEventListener('click', () => runSimulation(btn.dataset.preset));
    });

    // Initial bootstrap
    loadState()
        .then(() => runSimulation('mixed_same_turn'))
        .catch(err => showToast(`初始化加载失败：${err.message}`, false));
})();
