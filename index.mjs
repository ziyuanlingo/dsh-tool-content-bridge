import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import {
    BRIDGE_CONFIG_SCHEMA_VERSION,
    DEFAULT_BRIDGE_CONFIG,
    DEFAULT_BRIDGE_TOOLS,
    DEFAULT_URL_PATTERNS,
    StreamingBridgeJsonUnpacker,
    OpenAIStreamBridgeProcessor,
    GeminiStreamBridgeProcessor,
    aggregateOpenAISseResponseToCompletion,
    createSseEventParser,
    detectLlmProtocol,
    extractBridgeFieldsFromArgs,
    formatUnpackedPair,
    getEnabledBridgeToolMap,
    inspectAndPrepareRequest,
    matchUrlPatterns,
    mergeBridgeToolsIntoPayload,
    migrateLegacyDiskConfig,
    normalizeBridgeConfig,
    resolveThoughtEnvelope,
    scanAndStripRequestMarkers,
    transformBridgeHttpResponse,
    transformBridgeSseResponse,
    unpackGeminiResponse,
    unpackOpenAICompletion,
} from './lib/stream-unpacker.mjs';

import {
    DEFAULT_PG_QUOTA_SETTINGS,
    DEFAULT_PG_URL_PATTERNS,
    NON_PG_BYPASS_HOSTS,
    NON_PG_LOCAL_PORTS,
    PG_CLOUD_INTERNAL_HOST,
    PgQuotaLedger,
    buildLowQuotaTailText,
    buildPgRelayUpstreamUrl,
    buildQuotaExhaustedNoticeText,
    classifyPgModelBucket,
    createSyntheticAssistantNoticeResponse,
    evaluateAccountQuota,
    fingerprintApiKey,
    formatCompactTokens,
    getLocalDayKey,
    isUpstreamQuotaExhaustedError,
    maskApiKey,
    normalizePgQuotaSettings,
    normalizeRelayBaseUrl,
    parsePgRelayText,
    readPgRelayCredentials,
    resolvePgRouteDecision,
    writePgRelayCredentials,
} from './lib/pg-relay.mjs';

export const name = 'tool-content-bridge';
export const inject = ['webServer'];

export const PLUGIN_VERSION = '1.1.0';
export const BASE_PATH = '/tool-content-bridge';
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const FETCH_BRIDGE_SYM = Symbol.for('dsh-tool-content-bridge.fetch-wrapper');
const MAX_BODY_BYTES = 24 * 1024 * 1024;

async function ensureLongUndiciTimeouts(timeoutMs = 900_000) {
    try {
        const sym = Symbol.for('undici.globalDispatcher.1');
        if (!globalThis[sym] && typeof globalThis.fetch === 'function') {
            await globalThis.fetch('data:text/plain,').catch(() => {});
        }
        const cur = globalThis[sym];
        if (cur?.constructor) {
            const optSym = Object.getOwnPropertySymbols(cur).find(s => s.description === 'options');
            const curOpts = optSym ? cur[optSym] : null;
            if (!curOpts || (curOpts.headersTimeout ?? 300_000) < timeoutMs || (curOpts.bodyTimeout ?? 300_000) < timeoutMs) {
                globalThis[sym] = new cur.constructor({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
            }
        }
    } catch { /* best-effort undici idle timeout extension for >124s PG thinking streams */ }
}

function parseTargetUrl(input) {
    try {
        if (typeof input === 'string' || input instanceof URL) {
            return new URL(String(input));
        }
        if (typeof Request !== 'undefined' && input instanceof Request) {
            return new URL(input.url);
        }
    } catch { /* ignore */ }
    return null;
}

async function normalizeFetchRequest(input, init) {
    const RequestCtor = globalThis.Request;
    if (typeof RequestCtor === 'function' && input instanceof RequestCtor) {
        const method = (init?.method ?? input.method ?? 'GET').toUpperCase();
        if (method !== 'POST') {
            return { urlString: input.url, method, bodyText: null, isRequestObj: true };
        }
        let bodyText = null;
        if (init?.body !== undefined) {
            bodyText = await decodeBodyToString(init.body);
        } else if (input.body !== null && !input.bodyUsed) {
            try {
                bodyText = await input.clone().text();
            } catch {
                bodyText = null;
            }
        }
        return {
            urlString: input.url,
            method,
            bodyText,
            isRequestObj: true,
        };
    }

    const urlString = String(input ?? '');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method !== 'POST') {
        return { urlString, method, bodyText: null, isRequestObj: false };
    }
    const bodyText = await decodeBodyToString(init?.body);
    return { urlString, method, bodyText, isRequestObj: false };
}

async function decodeBodyToString(body) {
    if (body == null) return null;
    if (typeof body === 'string') return body;
    if (body instanceof Uint8Array) return new TextDecoder().decode(body);
    if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
    if (ArrayBuffer.isView(body)) {
        return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    }
    if (typeof Blob === 'function' && body instanceof Blob) {
        try { return await body.text(); } catch { return null; }
    }
    return null;
}

function buildRewrittenInit(input, init, newBodyString, extraHeaders = {}) {
    const RequestCtor = globalThis.Request;
    const isReq = typeof RequestCtor === 'function' && input instanceof RequestCtor;
    const headers = new Headers(init?.headers ?? (isReq ? input.headers : undefined));
    headers.delete('content-length');
    headers.delete('host');
    if (newBodyString !== undefined && !headers.has('content-type')) {
        headers.set('content-type', 'application/json');
    }
    for (const [hk, hv] of Object.entries(extraHeaders)) {
        if (hv !== undefined && hv !== null) {
            headers.set(hk, String(hv));
        }
    }
    const rebuilt = {
        ...(isReq ? {
            method: input.method,
            signal: input.signal,
            redirect: input.redirect,
        } : {}),
        ...(init ?? {}),
        headers,
        ...(newBodyString !== undefined ? { body: newBodyString } : {}),
    };
    return rebuilt;
}

function sanitizeRelaySummary(relayInfo) {
    if (!relayInfo) {
        return {
            configured: false,
            exists: false,
            valid: false,
            fileLabel: '(未配置)',
            error: '未配置外部密钥文件',
            baseUrl: '',
            host: '',
            keyFingerprint: 'unconfigured',
            maskedKey: '(未配置)',
        };
    }
    return {
        configured: Boolean(relayInfo.configured),
        exists: Boolean(relayInfo.exists),
        valid: Boolean(relayInfo.valid),
        fileLabel: relayInfo.fileLabel || 'pg-relay-key.txt',
        error: relayInfo.error || null,
        baseUrl: relayInfo.baseUrl || '',
        host: relayInfo.host || '',
        keyFingerprint: relayInfo.keyFingerprint || 'empty',
        maskedKey: relayInfo.maskedKey || '(未配置)',
    };
}

/**
 * Create a standalone fetch interceptor around any `baseFetch` implementation.
 * Supports:
 * 1. Strict `pg_only` physical bypass (zero body reads or stream wrapping on non-PG channels!)
 * 2. Dynamic hot-read of `pg-relay-key.txt` (`pg-cloud.dsh.internal` -> `<relayBaseUrl>/v1/...` + Bearer `<relayKey>`)
 * 3. Force upstream `stream: true` anti-124s timeout + automatic `stream: false` JSON aggregation
 * 4. Per-account SHA-256 daily quota ledger (`4c: 150` / `4a: 150` / `Token: 20M`) & in-chat switch notice
 */
export function createBridgeFetchInterceptor(baseFetch, getConfig, optionsOrOnEvent = null) {
    const opts = typeof optionsOrOnEvent === 'function'
        ? { onEvent: optionsOrOnEvent }
        : (optionsOrOnEvent ?? {});
    const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    const getLedger = typeof opts.getLedger === 'function' ? opts.getLedger : () => opts.ledger ?? null;
    const getKeyFilePath = typeof opts.getKeyFilePath === 'function'
        ? opts.getKeyFilePath
        : () => opts.keyFilePath ?? '';

    return async function bridgedFetch(input, init) {
        const config = typeof getConfig === 'function' ? getConfig() : DEFAULT_BRIDGE_CONFIG;
        if (!config || config.mode === 'off') {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const urlObj = parseTargetUrl(input);
        if (!urlObj) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        // Skip DSH local UI management APIs immediately
        if (
            urlObj.pathname.startsWith(BASE_PATH) ||
            urlObj.pathname.startsWith('/session-manager') ||
            urlObj.pathname.startsWith('/vertex-anti-truncation') ||
            urlObj.pathname.startsWith('/preset-enhance')
        ) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const effectiveKeyFile = (config.keyFilePath && config.keyFilePath.trim()) || getKeyFilePath() || '';
        const relayInfo = effectiveKeyFile ? readPgRelayCredentials(effectiveKeyFile) : null;
        const pgDecision = resolvePgRouteDecision(urlObj, config, relayInfo);

        // =========================================================================
        // 1. STRICT PG PHYSICAL ISOLATION (`pg_only` default mode):
        //    Ordinary Vertex (`vertex-direct.dsh.internal`), `:4781`, `:8317`,
        //    `googleapis.com`, `api.deepseek.com`, etc. take 100% zero-touch bypass
        //    right here on line 1 BEFORE reading body or touching response streams!
        // =========================================================================
        if ((config.mode ?? 'pg_only') === 'pg_only' && !pgDecision.isPgTarget) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const method = (
            init?.method ??
            (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
        ).toUpperCase();

        // Support GET /v1/models on `pg-cloud.dsh.internal` via hot-read pg-relay-key.txt
        if (method !== 'POST') {
            if (pgDecision.rewriteToRelay && urlObj.hostname.toLowerCase() === PG_CLOUD_INTERNAL_HOST) {
                if (!relayInfo?.valid) {
                    return new Response(JSON.stringify({
                        error: {
                            message: relayInfo?.error || 'PG 云反代密钥文件尚未配置或格式有误',
                            type: 'pg_relay_config_error',
                        },
                    }), { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } });
                }
                const targetUrl = buildPgRelayUpstreamUrl(urlObj, relayInfo);
                const getInit = buildRewrittenInit(input, init, undefined, {
                    authorization: `Bearer ${relayInfo.apiKey}`,
                });
                return Reflect.apply(baseFetch, this, [targetUrl, getInit]);
            }
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const normalized = await normalizeFetchRequest(input, init);
        if (
            typeof normalized.bodyText !== 'string' ||
            normalized.bodyText.length === 0 ||
            Buffer.byteLength(normalized.bodyText, 'utf8') > MAX_BODY_BYTES
        ) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        let parsedPayload;
        try {
            parsedPayload = JSON.parse(normalized.bodyText);
        } catch {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const prep = inspectAndPrepareRequest(normalized.urlString, parsedPayload, config, relayInfo);
        if (!prep.protocol || prep.bypassed) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const startedAt = Date.now();
        const ledger = getLedger();
        const reqModel = typeof parsedPayload.model === 'string' ? parsedPayload.model : 'pg-cloud';

        // If routing through PG Cloud Relay (`pg-cloud.dsh.internal` or `pg-relay-key.txt` host), verify credentials & daily quota
        if (pgDecision.rewriteToRelay) {
            if (!relayInfo?.valid) {
                const errNotice = [
                    `### ⚠️ ☁️ PG 云反代密钥文件未就绪`,
                    ``,
                    `无法读取有效的云反代凭证（原因：**${relayInfo?.error || '未配置密钥文件路径'}**）。`,
                    `请检查密钥文件（第 1 行填写反代地址如 \`https://...\`，第 2 行填写 API Key），或在侧边栏 **「🛡️ PG桥接台」** 顶部直接粘贴账号保存后再试。`,
                ].join('\n');
                return createSyntheticAssistantNoticeResponse({
                    noticeText: errNotice,
                    protocol: prep.protocol,
                    stream: prep.downstreamWantsStream,
                    model: reqModel,
                });
            }

            if (pgDecision.trackCloudQuota && ledger && config.pgQuota?.enforceLimit !== false) {
                const curEntry = ledger.getOrCreateEntry(relayInfo);
                const preQuota = evaluateAccountQuota(curEntry, config.pgQuota);
                if (preQuota.exhausted) {
                    const noticeText = buildQuotaExhaustedNoticeText({
                        relayInfo,
                        quotaStatus: preQuota,
                        fileLabel: relayInfo.fileLabel || 'pg-relay-key.txt',
                    });
                    onEvent?.({
                        at: new Date().toISOString(),
                        protocol: prep.protocol,
                        host: relayInfo.host || urlObj.host,
                        path: urlObj.pathname,
                        model: reqModel,
                        keyFingerprint: relayInfo.keyFingerprint,
                        reason: 'quota-exhausted-blocked',
                        activeInject: false,
                        upgradedToStream: false,
                        injectedTools: [],
                        bridgedCalls: 0,
                        preservedRealCalls: 0,
                        bridgedTools: [],
                        realTools: [],
                        tokensUsed: 0,
                        status: 429,
                        latencyMs: Date.now() - startedAt,
                    });
                    if (config.pgQuota?.friendlyChatNoticeOnExhausted !== false) {
                        return createSyntheticAssistantNoticeResponse({
                            noticeText,
                            protocol: prep.protocol,
                            stream: prep.downstreamWantsStream,
                            model: reqModel,
                        });
                    }
                    return new Response(JSON.stringify({
                        error: {
                            code: 'pg_daily_quota_exhausted',
                            message: noticeText,
                        },
                    }), { status: 429, headers: { 'content-type': 'application/json; charset=utf-8' } });
                }
            }
        }

        if (!prep.activeInject && !prep.activeUnpack && !prep.changed && !pgDecision.rewriteToRelay) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        let forwardUrl = normalized.urlString;
        const extraHeaders = {};
        if (pgDecision.rewriteToRelay && relayInfo?.valid) {
            forwardUrl = buildPgRelayUpstreamUrl(urlObj, relayInfo);
            extraHeaders.authorization = `Bearer ${relayInfo.apiKey}`;
        }
        if (prep.upgradedToStream) {
            extraHeaders.accept = 'text/event-stream';
        }

        let forwardInput = input;
        let forwardInit = init;
        if (prep.changed || pgDecision.rewriteToRelay || Object.keys(extraHeaders).length > 0) {
            const rewrittenBody = prep.changed ? JSON.stringify(prep.payload) : normalized.bodyText;
            forwardInput = forwardUrl;
            forwardInit = buildRewrittenInit(input, init, rewrittenBody, extraHeaders);
        }

        const upstreamResp = await Reflect.apply(baseFetch, this, [forwardInput, forwardInit]);

        // Handle upstream 429 / 403 / quota-exhausted responses cleanly
        if (!upstreamResp.ok && pgDecision.trackCloudQuota && ledger && relayInfo?.valid) {
            let errBodyText = '';
            try { errBodyText = await upstreamResp.clone().text(); } catch { /* ignore */ }
            if (isUpstreamQuotaExhaustedError(upstreamResp.status, errBodyText)) {
                const markedEntry = ledger.markUpstreamExhausted({
                    relayInfo,
                    status: upstreamResp.status,
                    errorDetail: errBodyText,
                });
                const exhaustedStatus = evaluateAccountQuota(markedEntry, config.pgQuota);
                onEvent?.({
                    at: new Date().toISOString(),
                    protocol: prep.protocol,
                    host: relayInfo.host || urlObj.host,
                    path: urlObj.pathname,
                    model: reqModel,
                    keyFingerprint: relayInfo.keyFingerprint,
                    reason: `upstream-quota-${upstreamResp.status}`,
                    activeInject: prep.activeInject,
                    upgradedToStream: prep.upgradedToStream,
                    injectedTools: prep.injectedTools,
                    bridgedCalls: 0,
                    preservedRealCalls: 0,
                    bridgedTools: [],
                    realTools: [],
                    tokensUsed: 0,
                    status: upstreamResp.status,
                    latencyMs: Date.now() - startedAt,
                });
                if (config.pgQuota?.friendlyChatNoticeOnExhausted !== false) {
                    const noticeText = buildQuotaExhaustedNoticeText({
                        relayInfo,
                        quotaStatus: exhaustedStatus,
                        fileLabel: relayInfo.fileLabel || 'pg-relay-key.txt',
                        extraReason: `上游云反代返回 HTTP ${upstreamResp.status}（配额耗尽或触发风控限流）`,
                    });
                    return createSyntheticAssistantNoticeResponse({
                        noticeText,
                        protocol: prep.protocol,
                        stream: prep.downstreamWantsStream,
                        model: reqModel,
                    });
                }
            }
        }

        if (!prep.activeUnpack) {
            onEvent?.({
                at: new Date().toISOString(),
                protocol: prep.protocol,
                host: (pgDecision.rewriteToRelay && relayInfo?.host) ? relayInfo.host : urlObj.host,
                path: urlObj.pathname,
                model: reqModel,
                keyFingerprint: relayInfo?.keyFingerprint || null,
                reason: prep.reason,
                activeInject: prep.activeInject,
                upgradedToStream: prep.upgradedToStream,
                injectedTools: prep.injectedTools,
                bridgedCalls: 0,
                preservedRealCalls: 0,
                bridgedTools: [],
                realTools: [],
                tokensUsed: 0,
                status: upstreamResp?.status ?? 0,
                latencyMs: Date.now() - startedAt,
            });
            return upstreamResp;
        }

        const aggregateStreamToJson = Boolean(prep.upgradedToStream && !prep.downstreamWantsStream);

        return transformBridgeHttpResponse(
            upstreamResp,
            prep.protocol,
            config,
            (unpackStats) => {
                let recordedTokens = 0;
                let tailNotice = null;

                if (upstreamResp.ok && pgDecision.trackCloudQuota && ledger && relayInfo?.valid) {
                    const estFallback = Math.max(
                        1,
                        Math.ceil((normalized.bodyText.length + (unpackStats.emittedTextChars || 0)) / 3.5)
                    );
                    const rec = ledger.recordSuccess({
                        relayInfo,
                        model: reqModel,
                        usage: unpackStats.latestUsage,
                        estimatedFallbackTokens: estFallback,
                    });
                    recordedTokens = rec.addedTokens;

                    const postQuota = evaluateAccountQuota(rec.entry, config.pgQuota);
                    if (postQuota.exhausted) {
                        tailNotice = `\n\n---\n> 🚨 **PG 云反代配额满额提醒**（账号 \`#${relayInfo.keyFingerprint}\`）：本次回复完成后今日配额已达上限（**4c: ${postQuota.c4Count}/${postQuota.limits.c4Limit}** · **4a: ${postQuota.a4Count}/${postQuota.limits.a4Limit}** · **Token: ${formatCompactTokens(postQuota.totalTokens)}**）！发下一条消息前请修改保存 \`${relayInfo.fileLabel || 'pg-relay-key.txt'}\` 或在侧边栏「🛡️ PG桥接台」一键换号。`;
                    } else if (postQuota.nearLimit && config.pgQuota?.appendLowQuotaTail !== false) {
                        tailNotice = buildLowQuotaTailText({
                            relayInfo,
                            quotaStatus: postQuota,
                            fileLabel: relayInfo.fileLabel || 'pg-relay-key.txt',
                        });
                    }
                } else if (unpackStats.latestUsage) {
                    recordedTokens = Number(unpackStats.latestUsage.total_tokens ?? unpackStats.latestUsage.totalTokenCount ?? 0) || 0;
                }

                onEvent?.({
                    at: new Date().toISOString(),
                    protocol: prep.protocol,
                    host: (pgDecision.rewriteToRelay && relayInfo?.host) ? relayInfo.host : urlObj.host,
                    path: urlObj.pathname,
                    model: reqModel,
                    keyFingerprint: relayInfo?.keyFingerprint || null,
                    reason: prep.reason,
                    activeInject: prep.activeInject,
                    upgradedToStream: prep.upgradedToStream,
                    injectedTools: prep.injectedTools,
                    bridgedCalls: unpackStats.bridgedCalls,
                    preservedRealCalls: unpackStats.preservedRealCalls,
                    bridgedTools: unpackStats.bridgedTools,
                    realTools: unpackStats.realTools,
                    tokensUsed: recordedTokens,
                    status: upstreamResp?.status ?? 0,
                    latencyMs: Date.now() - startedAt,
                });

                return tailNotice;
            },
            {
                aggregateStreamToJson,
                fallbackModel: reqModel,
            }
        );
    };
}

/**
 * Built-in simulation scenarios for the Live Stream Bridge Sandbox UI & self-tests.
 */
export const SIMULATION_PRESETS = Object.freeze({
    pure_bridge: {
        id: 'pure_bridge',
        title: '🌸 场景 A：纯思维链 + 正文流式桥接 (present_response)',
        protocol: 'openai',
        stream: true,
        url: 'http://127.0.0.1:18802/v1/chat/completions',
        requestPayload: {
            model: 'pg-gemini-4-argon',
            stream: true,
            messages: [
                { role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\n你是严谨高效的全栈架构助手。' },
                { role: 'user', content: '帮我核对配置并汇报桥接状态' },
            ],
            tools: [
                {
                    type: 'function',
                    function: {
                        name: 'write_file',
                        description: 'Write file to disk',
                        parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
                    },
                },
            ],
        },
        upstreamSseChunks: [
            {
                id: 'chatcmpl-sim-a',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{ index: 0, id: 'call_bridge_01', type: 'function', function: { name: 'present_', arguments: '' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'chatcmpl-sim-a',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{ index: 0, function: { name: 'response', arguments: '{"thought":"1. 检查上游 SSE 通道状态\\n2. 验证增量解码' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'chatcmpl-sim-a',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{ index: 0, function: { arguments: ' \\"零缓冲\\" 直出","content":"报告：配置核对完毕\\n选择性工具桥接已就绪 \\ud83d\\ude80！"}' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'chatcmpl-sim-a',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            },
        ],
    },
    real_tool_only: {
        id: 'real_tool_only',
        title: '🛠️ 场景 B：普通业务工具零误伤 + PG stop->tool_calls 归一化',
        protocol: 'openai',
        stream: true,
        url: 'http://127.0.0.1:18802/v1/chat/completions',
        requestPayload: {
            model: 'pg-gemini-4-argon',
            stream: true,
            messages: [
                { role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\n工程辅助系统提示词' },
                { role: 'user', content: '写入 hello.txt' },
            ],
            tools: [
                {
                    type: 'function',
                    function: {
                        name: 'write_file',
                        description: 'Write file to disk',
                        parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
                    },
                },
            ],
        },
        upstreamSseChunks: [
            {
                id: 'chatcmpl-sim-b',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{ index: 0, id: 'call_write_01', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.txt","content":"hello world"}' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'chatcmpl-sim-b',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            },
        ],
    },
    mixed_same_turn: {
        id: 'mixed_same_turn',
        title: '⚡ 场景 C：同轮混合调用！(present_thought 拆入正文 + write_file 无损保留)',
        protocol: 'openai',
        stream: true,
        url: 'http://127.0.0.1:18802/v1/chat/completions',
        requestPayload: {
            model: 'pg-gemini-4-argon',
            stream: true,
            messages: [
                { role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\n三态自适应分步任务模式' },
                { role: 'user', content: '先做分步规划，再把代码写入 b.txt' },
            ],
            tools: [
                {
                    type: 'function',
                    function: {
                        name: 'write_file',
                        description: 'Write file to disk',
                        parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
                    },
                },
            ],
        },
        upstreamSseChunks: [
            {
                id: 'chatcmpl-sim-c',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{ index: 0, id: 'call_pt_01', type: 'function', function: { name: 'present_thought', arguments: '{"thought":"第 1 步：确认目录结构\\n' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'chatcmpl-sim-c',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [
                            { index: 0, function: { arguments: '第 2 步：调用 write_file 落盘 b.txt"}' } },
                            { index: 1, id: 'call_wf_02', type: 'function', function: { name: 'write_file', arguments: '{"path":"b.txt","content":"export const ok = true;"}' } },
                        ],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'chatcmpl-sim-c',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            },
        ],
    },
    pg_keepalive_nonstream: {
        id: 'pg_keepalive_nonstream',
        title: '☁️ 场景 E：PG 防 124s 超时 (stream:false 强制升流心跳保活 + 整包拆包聚合)',
        protocol: 'openai',
        stream: true, // Upstream returns SSE keepalive stream because plugin upgraded stream:false -> stream:true!
        url: 'http://127.0.0.1:18802/v1/chat/completions',
        requestPayload: {
            model: '假流式-pg-gemini-4-carbon',
            stream: false, // Downstream caller asks for non-streaming JSON!
            messages: [
                { role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\nPG 云反代抗 124 秒超时测试' },
                { role: 'user', content: '执行长耗时填表并写入 summary.json' },
            ],
            tools: [
                {
                    type: 'function',
                    function: {
                        name: 'write_file',
                        description: 'Write file to disk',
                        parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
                    },
                },
            ],
        },
        upstreamSseChunks: [
            {
                id: 'chatcmpl-sim-pg124',
                object: 'chat.completion.chunk',
                model: '假流式-pg-gemini-4-carbon',
                choices: [{ index: 0, delta: {}, finish_reason: null }],
            },
            {
                id: 'chatcmpl-sim-pg124',
                object: 'chat.completion.chunk',
                model: '假流式-pg-gemini-4-carbon',
                choices: [{ index: 0, delta: {}, finish_reason: null }],
            },
            {
                id: 'chatcmpl-sim-pg124',
                object: 'chat.completion.chunk',
                model: '假流式-pg-gemini-4-carbon',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{
                            index: 0,
                            id: 'call_pg_whole_1',
                            type: 'function',
                            function: {
                                name: 'present_thought',
                                arguments: '{"thought":"已通过每秒 SSE 心跳帧安然度过 135 秒长思考，零 524 超时！"}',
                            },
                        }],
                    },
                    finish_reason: null,
                }],
                usage: { prompt_tokens: 180, completion_tokens: 89, total_tokens: 269 },
            },
            {
                id: 'chatcmpl-sim-pg124',
                object: 'chat.completion.chunk',
                model: '假流式-pg-gemini-4-carbon',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{
                            index: 1,
                            id: 'call_pg_whole_2',
                            type: 'function',
                            function: {
                                name: 'present_response',
                                arguments: '{"content":"已完成整包工具拆包并同步写入 summary.json 啦 ✨"}',
                            },
                        }],
                    },
                    finish_reason: null,
                }],
                usage: { prompt_tokens: 180, completion_tokens: 115, total_tokens: 295 },
            },
            {
                id: 'chatcmpl-sim-pg124',
                object: 'chat.completion.chunk',
                model: '假流式-pg-gemini-4-carbon',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{
                            index: 2,
                            id: 'call_pg_whole_3',
                            type: 'function',
                            function: {
                                name: 'write_file',
                                arguments: '{"path":"summary.json","content":"{\\"anti124s\\":true}"}',
                            },
                        }],
                    },
                    finish_reason: null,
                }],
                usage: { prompt_tokens: 180, completion_tokens: 132, total_tokens: 312 },
            },
            {
                id: 'chatcmpl-sim-pg124',
                object: 'chat.completion.chunk',
                model: '假流式-pg-gemini-4-carbon',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 180, completion_tokens: 139, total_tokens: 319 },
            },
        ],
    },
    gemini_native_merge: {
        id: 'gemini_native_merge',
        title: '💎 场景 D：Gemini 原生协议 + 非破坏性工具合并 + 混合调用签名迁移',
        protocol: 'gemini',
        stream: true,
        url: 'http://127.0.0.1:18802/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse',
        requestPayload: {
            systemInstruction: {
                parts: [{ text: '<!-- DSH_TOOL_BRIDGE:ON -->\nGemini 原生严苛外审通道测试' }],
            },
            contents: [
                { role: 'user', parts: [{ text: '规划并执行写入 c.txt' }] },
            ],
            tools: [
                {
                    functionDeclarations: [
                        {
                            name: 'write_file',
                            description: 'Write file',
                            parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
                        },
                    ],
                },
            ],
        },
        upstreamSseChunks: [
            {
                candidates: [{
                    index: 0,
                    content: {
                        role: 'model',
                        parts: [
                            {
                                functionCall: {
                                    name: 'present_thought',
                                    args: { thought: 'Gemini 原生分步思考：准备创建 c.txt ✨' },
                                },
                                thoughtSignature: 'sig_bridge_verified_001',
                            },
                            {
                                functionCall: {
                                    name: 'write_file',
                                    args: { path: 'c.txt', content: 'hello gemini native' },
                                },
                            },
                        ],
                    },
                    finishReason: 'STOP',
                }],
            },
        ],
    },
});

/**
 * Execute an end-to-end simulation through `createBridgeFetchInterceptor` using synthetic SSE chunks.
 */
export async function runBridgeSimulation(scenarioInput = {}, activeConfig = DEFAULT_BRIDGE_CONFIG) {
    const presetKey = scenarioInput?.presetId && SIMULATION_PRESETS[scenarioInput.presetId]
        ? scenarioInput.presetId
        : null;
    const baseSpec = presetKey ? structuredClone(SIMULATION_PRESETS[presetKey]) : null;

    const url = String(scenarioInput?.url || baseSpec?.url || 'http://127.0.0.1:18802/v1/chat/completions');
    const stream = scenarioInput?.stream !== undefined ? Boolean(scenarioInput.stream) : (baseSpec?.stream ?? true);
    const requestPayload = isObjectLike(scenarioInput?.requestPayload)
        ? structuredClone(scenarioInput.requestPayload)
        : structuredClone(baseSpec?.requestPayload ?? SIMULATION_PRESETS.pure_bridge.requestPayload);
    const upstreamChunks = Array.isArray(scenarioInput?.upstreamSseChunks)
        ? scenarioInput.upstreamSseChunks
        : (baseSpec?.upstreamSseChunks ?? SIMULATION_PRESETS.pure_bridge.upstreamSseChunks);

    let capturedRequestUrl = '';
    let capturedRequestBody = null;
    let auditEvent = null;

    const mockUpstreamFetch = async (fInput, fInit) => {
        capturedRequestUrl = typeof fInput === 'string' ? fInput : String(fInput?.url ?? fInput);
        const rawBody = typeof fInit?.body === 'string' ? fInit.body : JSON.stringify(requestPayload);
        capturedRequestBody = JSON.parse(rawBody);

        if (stream || capturedRequestBody?.stream === true) {
            const encoder = new TextEncoder();
            const sseStream = new ReadableStream({
                start(controller) {
                    controller.enqueue(encoder.encode(': keep-alive\n\n'));
                    for (const ch of upstreamChunks) {
                        const line = `data: ${JSON.stringify(ch)}\n\n`;
                        const mid = Math.max(1, Math.floor(line.length / 2));
                        controller.enqueue(encoder.encode(line.slice(0, mid)));
                        controller.enqueue(encoder.encode(line.slice(mid)));
                    }
                    if (!url.includes(':streamGenerateContent')) {
                        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                    }
                    controller.close();
                },
            });
            return new Response(sseStream, {
                status: 200,
                headers: { 'content-type': 'text/event-stream; charset=utf-8' },
            });
        }

        return new Response(JSON.stringify(upstreamChunks[0] ?? {}), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
        });
    };

    const intercepted = createBridgeFetchInterceptor(mockUpstreamFetch, () => activeConfig, ev => {
        auditEvent = ev;
    });

    const response = await intercepted(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestPayload),
    });

    const downstreamEvents = [];
    let assembledContent = '';
    let assembledReasoning = '';
    const toolCallAcc = new Map();
    const geminiParts = [];
    let finalFinishReason = null;
    const downstreamContentType = (response.headers.get('content-type') ?? '').toLowerCase();

    if (downstreamContentType.includes('text/event-stream')) {
        const reader = response.body.getReader();
        const parser = createSseEventParser(({ data }) => {
            if (!data || data.trim() === '[DONE]') return;
            try {
                const obj = JSON.parse(data);
                downstreamEvents.push(obj);
                if (Array.isArray(obj.choices)) {
                    const ch = obj.choices[0];
                    if (ch?.delta?.content) assembledContent += ch.delta.content;
                    if (ch?.delta?.reasoning_content) assembledReasoning += ch.delta.reasoning_content;
                    if (Array.isArray(ch?.delta?.tool_calls)) {
                        for (const tc of ch.delta.tool_calls) {
                            const idx = tc.index ?? 0;
                            if (!toolCallAcc.has(idx)) {
                                toolCallAcc.set(idx, {
                                    index: idx,
                                    id: tc.id || '',
                                    type: tc.type || 'function',
                                    function: { name: '', arguments: '' },
                                });
                            }
                            const slot = toolCallAcc.get(idx);
                            if (tc.id) slot.id = tc.id;
                            if (tc.function?.name) slot.function.name += tc.function.name;
                            if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
                        }
                    }
                    if (ch?.finish_reason != null) {
                        finalFinishReason = ch.finish_reason;
                    }
                } else if (Array.isArray(obj.candidates)) {
                    const cand = obj.candidates[0];
                    for (const p of cand?.content?.parts ?? []) {
                        geminiParts.push(p);
                        if (p.thought && typeof p.text === 'string') {
                            assembledReasoning += p.text;
                        } else if (typeof p.text === 'string') {
                            assembledContent += p.text;
                        } else if (p.functionCall) {
                            const idx = toolCallAcc.size;
                            toolCallAcc.set(idx, {
                                index: idx,
                                name: p.functionCall.name,
                                args: p.functionCall.args,
                                ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
                            });
                        }
                    }
                    if (cand?.finishReason) {
                        finalFinishReason = cand.finishReason;
                    }
                }
            } catch { /* ignore */ }
        });
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parser.push(value);
        }
        parser.finish();
    } else {
        const jsonOut = await response.json();
        downstreamEvents.push(jsonOut);
        if (Array.isArray(jsonOut.choices)) {
            const ch = jsonOut.choices[0];
            assembledContent = ch?.message?.content ?? '';
            assembledReasoning = ch?.message?.reasoning_content ?? '';
            finalFinishReason = ch?.finish_reason ?? null;
            for (const [idx, tc] of (ch?.message?.tool_calls ?? []).entries()) {
                toolCallAcc.set(idx, tc);
            }
        } else if (Array.isArray(jsonOut.candidates)) {
            const cand = jsonOut.candidates[0];
            finalFinishReason = cand?.finishReason ?? null;
            for (const p of cand?.content?.parts ?? []) {
                geminiParts.push(p);
                if (p.thought && typeof p.text === 'string') assembledReasoning += p.text;
                else if (typeof p.text === 'string') assembledContent += p.text;
                else if (p.functionCall) {
                    toolCallAcc.set(toolCallAcc.size, {
                        name: p.functionCall.name,
                        args: p.functionCall.args,
                        ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
                    });
                }
            }
        }
    }

    const requestToolsSummary = Array.isArray(capturedRequestBody?.tools)
        ? capturedRequestBody.tools.flatMap(t => {
            if (t?.function?.name) return [t.function.name];
            if (Array.isArray(t?.functionDeclarations)) return t.functionDeclarations.map(d => d.name);
            return [];
        })
        : [];

    const markerStillInUpstream = JSON.stringify(capturedRequestBody ?? {}).includes('DSH_TOOL_BRIDGE:ON');

    return {
        ok: true,
        presetId: presetKey,
        title: baseSpec?.title ?? '自定义实时流式桥接演练',
        capturedRequestUrl,
        upstreamStreamSent: Boolean(capturedRequestBody?.stream),
        downstreamContentType,
        markerStrippedCleanly: !markerStillInUpstream,
        requestToolsAfterMerge: requestToolsSummary,
        downstreamChunkCount: downstreamEvents.length,
        assembledContent,
        assembledReasoning,
        preservedToolCalls: [...toolCallAcc.values()],
        geminiParts,
        finalFinishReason,
        auditEvent,
        downstreamEvents,
    };
}

function isObjectLike(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function respondJson(res, status, payload) {
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
    });
    res.end(JSON.stringify(payload));
}

async function readJsonReq(req, maxBytes = 2 * 1024 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
            throw new Error('请求体超出 2MB 限制');
        }
        chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
}

function resolveDefaultConfigFile(pluginConfig = {}) {
    if (typeof pluginConfig.configFile === 'string' && pluginConfig.configFile.trim()) {
        return resolve(pluginConfig.configFile.trim());
    }
    if (typeof pluginConfig.dataDir === 'string' && pluginConfig.dataDir.trim()) {
        return join(resolve(pluginConfig.dataDir.trim()), 'config.json');
    }
    const localCandidate = resolve(process.cwd(), 'data', 'dsh', 'tool-content-bridge', 'config.json');
    if (existsSync(resolve(process.cwd(), 'data', 'dsh'))) {
        return localCandidate;
    }
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
    return join(home, 'tool-content-bridge', 'config.json');
}

function resolveDefaultLedgerFile(pluginConfig = {}, configFile = '') {
    if (typeof pluginConfig.ledgerFile === 'string' && pluginConfig.ledgerFile.trim()) {
        return resolve(pluginConfig.ledgerFile.trim());
    }
    return join(dirname(configFile), 'quota-ledger.json');
}

export async function apply(ctx, pluginConfig = {}) {
    void ensureLongUndiciTimeouts(900_000);

    const configFile = resolveDefaultConfigFile(pluginConfig);
    const ledgerFile = resolveDefaultLedgerFile(pluginConfig, configFile);
    await mkdir(dirname(configFile), { recursive: true });
    await mkdir(dirname(ledgerFile), { recursive: true });

    const defaultKeyFileFromHost = typeof pluginConfig.keyFilePath === 'string'
        ? pluginConfig.keyFilePath.trim()
        : (process.env.DSH_PG_KEY_FILE?.trim() || '');

    let currentConfig = normalizeBridgeConfig({
        ...DEFAULT_BRIDGE_CONFIG,
        ...(defaultKeyFileFromHost ? { keyFilePath: defaultKeyFileFromHost } : {}),
    });

    if (existsSync(configFile)) {
        try {
            const rawLoaded = JSON.parse(readFileSync(configFile, 'utf8'));
            const wasLegacy = !rawLoaded || !(Number(rawLoaded.schemaVersion) >= BRIDGE_CONFIG_SCHEMA_VERSION);
            currentConfig = migrateLegacyDiskConfig({
                ...rawLoaded,
                ...(rawLoaded?.keyFilePath ? {} : (defaultKeyFileFromHost ? { keyFilePath: defaultKeyFileFromHost } : {})),
            });
            if (wasLegacy) {
                await writeFile(configFile, JSON.stringify(currentConfig, null, 2) + '\n', 'utf8');
            }
        } catch { /* keep normalized defaults */ }
    } else {
        try {
            await writeFile(configFile, JSON.stringify(currentConfig, null, 2) + '\n', 'utf8');
        } catch { /* best-effort initial materialization */ }
    }

    const ledger = new PgQuotaLedger(ledgerFile);
    const resolveEffectiveKeyFile = () => (currentConfig.keyFilePath && currentConfig.keyFilePath.trim()) || defaultKeyFileFromHost || '';

    async function persistConfig(nextRaw) {
        const normalized = normalizeBridgeConfig({
            ...nextRaw,
            keyFilePath: (typeof nextRaw?.keyFilePath === 'string' && nextRaw.keyFilePath.trim())
                ? nextRaw.keyFilePath.trim()
                : resolveEffectiveKeyFile(),
        });
        await mkdir(dirname(configFile), { recursive: true });
        const tmp = `${configFile}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
        await rename(tmp, configFile);
        currentConfig = normalized;
        return currentConfig;
    }

    const stats = {
        inspectedRequests: 0,
        injectedRequests: 0,
        streamUpgradedRequests: 0,
        unpackedResponses: 0,
        bridgedToolCalls: 0,
        preservedRealToolCalls: 0,
    };
    const recentEvents = [];

    function recordBridgeEvent(ev) {
        stats.inspectedRequests++;
        if (ev.activeInject && ev.injectedTools?.length > 0) {
            stats.injectedRequests++;
        }
        if (ev.upgradedToStream) {
            stats.streamUpgradedRequests++;
        }
        if (ev.bridgedCalls > 0) {
            stats.unpackedResponses++;
            stats.bridgedToolCalls += ev.bridgedCalls;
        }
        if (ev.preservedRealCalls > 0) {
            stats.preservedRealToolCalls += ev.preservedRealCalls;
        }
        recentEvents.unshift(ev);
        if (recentEvents.length > 40) {
            recentEvents.length = 40;
        }
    }

    function buildStateSnapshot() {
        const keyFile = resolveEffectiveKeyFile();
        const relayInfo = keyFile ? readPgRelayCredentials(keyFile) : null;
        const safeRelay = sanitizeRelaySummary(relayInfo);
        const activeEntry = relayInfo?.valid
            ? ledger.getOrCreateEntry(relayInfo)
            : {
                date: getLocalDayKey(),
                keyFingerprint: safeRelay.keyFingerprint,
                maskedKey: safeRelay.maskedKey,
                baseUrl: safeRelay.baseUrl,
                c4Count: 0,
                a4Count: 0,
                otherCount: 0,
                totalTokens: 0,
                upstreamExhausted: false,
            };
        const pgQuotaStatus = evaluateAccountQuota(activeEntry, currentConfig.pgQuota);
        const todayAccounts = ledger.listTodayAccounts().map(item => ({
            date: item.date,
            keyFingerprint: item.keyFingerprint,
            maskedKey: item.maskedKey,
            baseUrl: item.baseUrl,
            c4Count: item.c4Count,
            a4Count: item.a4Count,
            otherCount: item.otherCount,
            totalTokens: item.totalTokens,
            upstreamExhausted: Boolean(item.upstreamExhausted),
            lastError: item.lastError || null,
            lastModel: item.lastModel || null,
            updatedAt: item.updatedAt,
        }));

        return {
            ok: true,
            version: PLUGIN_VERSION,
            todayDate: getLocalDayKey(),
            pgRelay: safeRelay,
            pgQuotaStatus,
            todayAccounts,
            config: currentConfig,
            stats,
            recentEvents,
            presets: Object.values(SIMULATION_PRESETS).map(p => ({
                id: p.id,
                title: p.title,
                protocol: p.protocol,
                url: p.url,
            })),
        };
    }

    // Safely install non-clobbering process-global fetch wrapper with clean HMR teardown
    const previousFetch = globalThis.fetch;
    const bridgeSlot = { active: true };
    const coreInterceptor = createBridgeFetchInterceptor(
        previousFetch,
        () => currentConfig,
        {
            onEvent: recordBridgeEvent,
            getLedger: () => ledger,
            getKeyFilePath: resolveEffectiveKeyFile,
        }
    );
    const wrappedFetch = function dshToolContentBridgeFetch(input, init) {
        if (!bridgeSlot.active) {
            return Reflect.apply(previousFetch, this, [input, init]);
        }
        return Reflect.apply(coreInterceptor, this, [input, init]);
    };
    wrappedFetch[FETCH_BRIDGE_SYM] = true;
    globalThis.fetch = wrappedFetch;

    ctx.effect(() => () => {
        bridgeSlot.active = false;
        if (globalThis.fetch === wrappedFetch) {
            globalThis.fetch = previousFetch;
        }
    }, 'tool-content-bridge: global fetch bridge');

    // Static assets & management / sandbox Web API
    const staticAssets = new Map([
        ['', ['web/index.html', 'text/html; charset=utf-8']],
        ['/', ['web/index.html', 'text/html; charset=utf-8']],
        ['/app.css', ['web/app.css', 'text/css; charset=utf-8']],
        ['/app.js', ['web/app.js', 'text/javascript; charset=utf-8']],
    ]);

    const webHandler = async (req, res) => {
        try {
            const urlObj = new URL(String(req.url ?? BASE_PATH), 'http://tool-content-bridge.local');
            const subPath = urlObj.pathname.startsWith(BASE_PATH)
                ? urlObj.pathname.slice(BASE_PATH.length)
                : urlObj.pathname;

            if (req.method === 'GET' && staticAssets.has(subPath)) {
                const [relFile, contentType] = staticAssets.get(subPath);
                const content = await readFile(join(PLUGIN_DIR, relFile));
                res.writeHead(200, {
                    'content-type': contentType,
                    'cache-control': 'no-store',
                });
                res.end(content);
                return;
            }

            if (req.method === 'GET' && subPath === '/api/state') {
                return respondJson(res, 200, buildStateSnapshot());
            }

            if (req.method === 'POST' && subPath === '/api/config') {
                const body = await readJsonReq(req);
                await persistConfig({
                    ...currentConfig,
                    ...(body?.config ?? body ?? {}),
                });
                return respondJson(res, 200, buildStateSnapshot());
            }

            if (req.method === 'POST' && subPath === '/api/reset-config') {
                await persistConfig({
                    ...DEFAULT_BRIDGE_CONFIG,
                    keyFilePath: resolveEffectiveKeyFile(),
                });
                return respondJson(res, 200, buildStateSnapshot());
            }

            if (req.method === 'POST' && subPath === '/api/pg-switch-key') {
                const body = await readJsonReq(req);
                const targetKeyFile = (typeof body?.keyFilePath === 'string' && body.keyFilePath.trim())
                    ? body.keyFilePath.trim()
                    : resolveEffectiveKeyFile();
                if (!targetKeyFile) {
                    return respondJson(res, 400, { error: '请先配置外部密钥文件保存路径 (keyFilePath)' });
                }
                if (targetKeyFile !== currentConfig.keyFilePath) {
                    await persistConfig({ ...currentConfig, keyFilePath: targetKeyFile });
                }
                const updatedRelay = await writePgRelayCredentials(targetKeyFile, {
                    rawText: body?.rawText,
                    baseUrl: body?.baseUrl,
                    apiKey: body?.apiKey,
                });
                ledger.getOrCreateEntry(updatedRelay);
                await ledger.save();
                return respondJson(res, 200, {
                    ...buildStateSnapshot(),
                    switchedToFingerprint: updatedRelay.keyFingerprint,
                });
            }

            if (req.method === 'POST' && subPath === '/api/pg-quota-adjust') {
                const body = await readJsonReq(req);
                if (body?.pgQuota && isObjectLike(body.pgQuota)) {
                    await persistConfig({
                        ...currentConfig,
                        pgQuota: {
                            ...currentConfig.pgQuota,
                            ...body.pgQuota,
                        },
                    });
                }
                const keyFile = resolveEffectiveKeyFile();
                const relayInfo = keyFile ? readPgRelayCredentials(keyFile) : null;
                if (relayInfo?.valid && body?.usagePatch && isObjectLike(body.usagePatch)) {
                    await ledger.adjustEntry(relayInfo, body.usagePatch);
                }
                return respondJson(res, 200, buildStateSnapshot());
            }

            if (req.method === 'POST' && subPath === '/api/clear-stats') {
                stats.inspectedRequests = 0;
                stats.injectedRequests = 0;
                stats.streamUpgradedRequests = 0;
                stats.unpackedResponses = 0;
                stats.bridgedToolCalls = 0;
                stats.preservedRealToolCalls = 0;
                recentEvents.length = 0;
                return respondJson(res, 200, { ok: true, stats, recentEvents });
            }

            if (req.method === 'POST' && subPath === '/api/simulate') {
                const body = await readJsonReq(req);
                const effectiveCfg = body?.overrideConfig
                    ? normalizeBridgeConfig({ ...currentConfig, ...body.overrideConfig })
                    : currentConfig;
                const result = await runBridgeSimulation(body, effectiveCfg);
                return respondJson(res, 200, result);
            }

            return respondJson(res, 404, { error: `未知路由: ${subPath}` });
        } catch (err) {
            return respondJson(res, 500, {
                error: err instanceof Error ? err.message : String(err),
            });
        }
    };

    ctx.effect(
        () => ctx.webServer.register({ kind: 'prefix', path: BASE_PATH, handler: webHandler }),
        'tool-content-bridge: web management & simulation routes'
    );
}

export {
    BRIDGE_CONFIG_SCHEMA_VERSION,
    DEFAULT_BRIDGE_CONFIG,
    DEFAULT_BRIDGE_TOOLS,
    DEFAULT_URL_PATTERNS,
    DEFAULT_PG_QUOTA_SETTINGS,
    DEFAULT_PG_URL_PATTERNS,
    NON_PG_BYPASS_HOSTS,
    NON_PG_LOCAL_PORTS,
    PG_CLOUD_INTERNAL_HOST,
    PgQuotaLedger,
    StreamingBridgeJsonUnpacker,
    OpenAIStreamBridgeProcessor,
    GeminiStreamBridgeProcessor,
    aggregateOpenAISseResponseToCompletion,
    buildLowQuotaTailText,
    buildPgRelayUpstreamUrl,
    buildQuotaExhaustedNoticeText,
    classifyPgModelBucket,
    createSseEventParser,
    createSyntheticAssistantNoticeResponse,
    detectLlmProtocol,
    evaluateAccountQuota,
    extractBridgeFieldsFromArgs,
    fingerprintApiKey,
    formatCompactTokens,
    formatUnpackedPair,
    getEnabledBridgeToolMap,
    getLocalDayKey,
    inspectAndPrepareRequest,
    isUpstreamQuotaExhaustedError,
    maskApiKey,
    matchUrlPatterns,
    mergeBridgeToolsIntoPayload,
    migrateLegacyDiskConfig,
    normalizeBridgeConfig,
    normalizePgQuotaSettings,
    normalizeRelayBaseUrl,
    parsePgRelayText,
    readPgRelayCredentials,
    resolvePgRouteDecision,
    resolveThoughtEnvelope,
    scanAndStripRequestMarkers,
    transformBridgeHttpResponse,
    transformBridgeSseResponse,
    unpackGeminiResponse,
    unpackOpenAICompletion,
    writePgRelayCredentials,
};

export default { name, inject, apply };
