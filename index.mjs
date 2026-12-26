import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import {
    BRIDGE_CONFIG_SCHEMA_VERSION,
    DEFAULT_BRIDGE_CONFIG,
    DEFAULT_BRIDGE_TOOLS,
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
    stabilizeMultiTurnCotSuppression,
    transformBridgeHttpResponse,
    transformBridgeSseResponse,
    unpackGeminiResponse,
    unpackOpenAICompletion,
} from './lib/stream-unpacker.mjs';

import {
    DEFAULT_ROUTE_RULES,
    UPSTREAM_QUOTA_NOTICE_HEADLINE,
    UsageStatsStore,
    VALID_ROUTE_MATCH_TYPES,
    buildPgRelayUpstreamUrl,
    buildQuotaExhaustedNoticeText,
    buildRewrittenUpstreamUrl,
    buildUpstreamQuotaNoticeText,
    classifyModelBucket,
    classifyPgModelBucket,
    createSyntheticAssistantNoticeResponse,
    extractCleanUpstreamErrorSummary,
    formatCompactTokens,
    inferRouteMatchType,
    isUpstreamQuotaExhaustedError,
    maskApiKey,
    matchSingleRouteRule,
    normalizeRelayBaseUrl,
    normalizeRouteRule,
    normalizeRouteRules,
    parsePgRelayText,
    readPgRelayCredentials,
    resolveCustomRouteDecision,
    resolvePgRouteDecision,
} from './lib/pg-relay.mjs';

export const name = 'tool-content-bridge';
export const inject = ['webServer'];

export const PLUGIN_VERSION = '1.2.2';
export const BASE_PATH = '/tool-content-bridge';
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const FETCH_BRIDGE_SYM = Symbol.for('dsh-tool-content-bridge.fetch-wrapper');
const MAX_BODY_BYTES = 24 * 1024 * 1024;

/**
 * Extend Node/undici global fetch dispatcher headersTimeout & bodyTimeout to 15 minutes (900,000 ms)
 * so 200+ second long-generation streams are never prematurely aborted client-side.
 */
async function ensureLongUndiciTimeouts(timeoutMs = 900_000) {
    try {
        const defaultSym = Symbol.for('undici.globalDispatcher.1');
        if (!globalThis[defaultSym] && typeof globalThis.fetch === 'function') {
            await globalThis.fetch('data:text/plain,').catch(() => {});
        }
        const candidateSymbols = new Set([
            defaultSym,
            ...Object.getOwnPropertySymbols(globalThis).filter(s =>
                String(s.description || '').includes('undici.globalDispatcher')
            ),
        ]);
        for (const sym of candidateSymbols) {
            const cur = globalThis[sym];
            if (cur?.constructor) {
                const optSym = Object.getOwnPropertySymbols(cur).find(s => s.description === 'options');
                const curOpts = optSym ? cur[optSym] : null;
                if (
                    !curOpts ||
                    (curOpts.headersTimeout ?? 300_000) < timeoutMs ||
                    (curOpts.bodyTimeout ?? 300_000) < timeoutMs
                ) {
                    globalThis[sym] = new cur.constructor({
                        headersTimeout: timeoutMs,
                        bodyTimeout: timeoutMs,
                    });
                }
            }
        }
    } catch { /* best-effort undici idle timeout extension */ }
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
    return {
        ...(isReq ? {
            method: input.method,
            signal: input.signal,
            redirect: input.redirect,
        } : {}),
        ...(init ?? {}),
        headers,
        ...(newBodyString !== undefined ? { body: newBodyString } : {}),
    };
}

function inspectRouteRuleStatus(rule) {
    const hasKeyFile = typeof rule?.keyFilePath === 'string' && rule.keyFilePath.trim().length > 0;
    if (!hasKeyFile) {
        return {
            ruleId: rule.id,
            hasKeyFile: false,
            valid: true,
            fileLabel: null,
            resolvedBaseUrl: rule.rewriteBaseUrl || '',
            maskedKey: null,
            error: null,
        };
    }
    const relay = readPgRelayCredentials(rule.keyFilePath);
    return {
        ruleId: rule.id,
        hasKeyFile: true,
        valid: Boolean(relay.valid),
        fileLabel: relay.fileLabel || 'relay-key.txt',
        resolvedBaseUrl: rule.rewriteBaseUrl || relay.baseUrl || '',
        maskedKey: relay.maskedKey || '(not configured)',
        error: relay.error || null,
    };
}

/**
 * Create a standalone fetch interceptor around any `baseFetch` implementation (v1.2.0):
 * 1. Global plugin switch (`config.enabled === false` -> line-1 zero-touch physical passthrough!)
 * 2. Flexible custom `routeRules` matching (`substring` | `host` | `port` | `regex`):
 *    unmatched ordinary channels (`vertex-direct`, `:8317`, official endpoints, etc.) take line-1 physical bypass!
 * 3. Optional per-rule `rewriteBaseUrl` & read-only hot-read `keyFilePath`
 * 4. Force upstream `stream: true` anti-124s keepalive + automatic `stream: false` JSON aggregation
 * 5. Pure request & token usage statistics (ZERO local blocking!) + notice ONLY on genuine upstream 429 / quota errors!
 */
export function createBridgeFetchInterceptor(baseFetch, getConfig, optionsOrOnEvent = null) {
    const opts = typeof optionsOrOnEvent === 'function'
        ? { onEvent: optionsOrOnEvent }
        : (optionsOrOnEvent ?? {});
    const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    const getStatsStore = typeof opts.getStatsStore === 'function'
        ? opts.getStatsStore
        : () => opts.statsStore ?? null;

    return async function bridgedFetch(input, init) {
        const config = typeof getConfig === 'function' ? getConfig() : DEFAULT_BRIDGE_CONFIG;
        // 1. Global plugin toggle: 100% physical bypass on line 1 when disabled!
        if (!config || config.enabled === false) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const urlObj = parseTargetUrl(input);
        if (!urlObj) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        // Skip DSH local UI management routes immediately
        if (
            urlObj.pathname.startsWith(BASE_PATH) ||
            urlObj.pathname.startsWith('/session-manager') ||
            urlObj.pathname.startsWith('/vertex-anti-truncation') ||
            urlObj.pathname.startsWith('/preset-enhance')
        ) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        // 2. Custom route rule evaluation: 100% physical bypass on line 1 when no enabled rule matches!
        const routeDecision = resolveCustomRouteDecision(urlObj, config);
        if (!routeDecision.matched) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const method = (
            init?.method ??
            (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
        ).toUpperCase();

        // Support GET /v1/models on rewritten custom routes (e.g. `pg-cloud.dsh.internal` -> relay BaseURL)
        if (method !== 'POST') {
            if (routeDecision.needsRewrite) {
                if (routeDecision.hasKeyFile && !routeDecision.relayInfo?.valid) {
                    return new Response(JSON.stringify({
                        error: {
                            message: routeDecision.relayInfo?.error || 'External credential file bound to this route is invalid or unavailable.',
                            type: 'route_credential_file_error',
                        },
                    }), { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } });
                }
                if (routeDecision.targetBaseUrl) {
                    const targetUrl = buildRewrittenUpstreamUrl(urlObj, routeDecision.targetBaseUrl);
                    const getInit = buildRewrittenInit(input, init, undefined, {
                        ...(routeDecision.bearerApiKey ? { authorization: `Bearer ${routeDecision.bearerApiKey}` } : {}),
                    });
                    return Reflect.apply(baseFetch, this, [targetUrl, getInit]);
                }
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

        const prep = inspectAndPrepareRequest(normalized.urlString, parsedPayload, config, routeDecision);
        if (!prep.protocol || prep.bypassed) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const startedAt = Date.now();
        const statsStore = getStatsStore();
        const reqModel = typeof parsedPayload.model === 'string' ? parsedPayload.model : 'custom-route';
        const matchedRule = routeDecision.rule;

        // Verify external credential file ONLY if the matched route rule explicitly requires `keyFilePath`
        if (routeDecision.hasKeyFile && !routeDecision.relayInfo?.valid) {
            const errNotice = [
                `### ⚠️ Route External Credential File Not Ready`,
                ``,
                `The matched custom route rule **${matchedRule?.name || matchedRule?.pattern}** could not read its bound credential file (\`${routeDecision.relayInfo?.error || 'invalid file'}\`).`,
                `Please ensure Line 1 contains your relay BaseURL (\`https://...\`) and Line 2 contains your API Key, then retry.`,
            ].join('\n');
            return createSyntheticAssistantNoticeResponse({
                noticeText: errNotice,
                protocol: prep.protocol,
                stream: prep.downstreamWantsStream,
                model: reqModel,
                upstreamStatus: 503,
            });
        }

        if (!prep.activeInject && !prep.activeUnpack && !prep.changed && !routeDecision.needsRewrite) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        let forwardUrl = normalized.urlString;
        const extraHeaders = {};
        if (routeDecision.targetBaseUrl) {
            forwardUrl = buildRewrittenUpstreamUrl(urlObj, routeDecision.targetBaseUrl);
        }
        if (routeDecision.bearerApiKey) {
            extraHeaders.authorization = `Bearer ${routeDecision.bearerApiKey}`;
        }
        if (prep.upgradedToStream) {
            extraHeaders.accept = 'text/event-stream';
        }

        let forwardInput = input;
        let forwardInit = init;
        if (prep.changed || routeDecision.targetBaseUrl || Object.keys(extraHeaders).length > 0) {
            const rewrittenBody = prep.changed ? JSON.stringify(prep.payload) : normalized.bodyText;
            forwardInput = forwardUrl;
            forwardInit = buildRewrittenInit(input, init, rewrittenBody, extraHeaders);
        }

        const upstreamResp = await Reflect.apply(baseFetch, this, [forwardInput, forwardInit]);

        // ONLY when upstream genuinely returns HTTP 429 / quota-exhausted error:
        // update Web status bar alert and display a non-destructive key-rotation hint!
        if (!upstreamResp.ok) {
            let errBodyText = '';
            try { errBodyText = await upstreamResp.clone().text(); } catch { /* ignore */ }
            if (isUpstreamQuotaExhaustedError(upstreamResp.status, errBodyText)) {
                const snapAfterErr = statsStore
                    ? statsStore.recordUpstreamQuotaError({
                        status: upstreamResp.status,
                        errorDetail: errBodyText,
                        model: reqModel,
                        routeName: matchedRule?.name || matchedRule?.pattern || urlObj.host,
                    })
                    : null;

                onEvent?.({
                    at: new Date().toISOString(),
                    protocol: prep.protocol,
                    host: routeDecision.targetHost || urlObj.host,
                    path: urlObj.pathname,
                    routeName: matchedRule?.name || matchedRule?.pattern || null,
                    model: reqModel,
                    reason: `upstream-quota-${upstreamResp.status}`,
                    activeInject: prep.activeInject,
                    upgradedToStream: prep.upgradedToStream,
                    injectedTools: prep.injectedTools,
                    bridgedCalls: 0,
                    preservedRealCalls: 0,
                    bridgedTools: [],
                    realTools: [],
                    promptTokens: 0,
                    completionTokens: 0,
                    tokensUsed: 0,
                    status: upstreamResp.status,
                    latencyMs: Date.now() - startedAt,
                });

                const noticeText = buildUpstreamQuotaNoticeText({
                    status: upstreamResp.status,
                    errorDetail: errBodyText,
                    statsSnapshot: snapAfterErr,
                    routeName: matchedRule?.name || matchedRule?.pattern || urlObj.host,
                });

                if (config.friendlyChatNoticeOnQuotaError !== false) {
                    return createSyntheticAssistantNoticeResponse({
                        noticeText,
                        protocol: prep.protocol,
                        stream: prep.downstreamWantsStream,
                        model: reqModel,
                        upstreamStatus: upstreamResp.status,
                    });
                }

                return new Response(JSON.stringify({
                    error: {
                        code: 'upstream_quota_exhausted',
                        status: upstreamResp.status,
                        message: `${UPSTREAM_QUOTA_NOTICE_HEADLINE} (${extractCleanUpstreamErrorSummary(errBodyText, upstreamResp.status)})`,
                    },
                }), {
                    status: upstreamResp.status,
                    headers: {
                        'content-type': 'application/json; charset=utf-8',
                        'x-dsh-upstream-quota-alert': '1',
                    },
                });
            }
        }

        if (!prep.activeUnpack) {
            onEvent?.({
                at: new Date().toISOString(),
                protocol: prep.protocol,
                host: routeDecision.targetHost || urlObj.host,
                path: urlObj.pathname,
                routeName: matchedRule?.name || matchedRule?.pattern || null,
                model: reqModel,
                reason: prep.reason,
                activeInject: prep.activeInject,
                upgradedToStream: prep.upgradedToStream,
                injectedTools: prep.injectedTools,
                bridgedCalls: 0,
                preservedRealCalls: 0,
                bridgedTools: [],
                realTools: [],
                promptTokens: 0,
                completionTokens: 0,
                tokensUsed: 0,
                status: upstreamResp?.status ?? 0,
                latencyMs: Date.now() - startedAt,
            });
            return upstreamResp;
        }

        const aggregateStreamToJson = Boolean(prep.upgradedToStream && !prep.downstreamWantsStream);
        let streamQuotaTriggered = false;

        return transformBridgeHttpResponse(
            upstreamResp,
            prep.protocol,
            config,
            (unpackStats) => {
                let recordedPrompt = 0;
                let recordedCompletion = 0;
                let recordedTotal = 0;

                if (upstreamResp.ok && !streamQuotaTriggered && statsStore) {
                    const estFallback = Math.max(
                        1,
                        Math.ceil((normalized.bodyText.length + (unpackStats.emittedTextChars || 0)) / 3.5)
                    );
                    const rec = statsStore.recordSuccess({
                        model: reqModel,
                        routeName: matchedRule?.name || matchedRule?.pattern || urlObj.host,
                        usage: unpackStats.latestUsage,
                        estimatedFallbackTokens: estFallback,
                    });
                    recordedPrompt = rec.promptTokens;
                    recordedCompletion = rec.completionTokens;
                    recordedTotal = rec.addedTokens;
                } else if (unpackStats.latestUsage) {
                    recordedPrompt = Number(unpackStats.latestUsage.prompt_tokens ?? unpackStats.latestUsage.promptTokenCount ?? 0) || 0;
                    recordedCompletion = Number(unpackStats.latestUsage.completion_tokens ?? unpackStats.latestUsage.candidatesTokenCount ?? 0) || 0;
                    recordedTotal = Number(unpackStats.latestUsage.total_tokens ?? unpackStats.latestUsage.totalTokenCount ?? 0) || 0;
                }

                onEvent?.({
                    at: new Date().toISOString(),
                    protocol: prep.protocol,
                    host: routeDecision.targetHost || urlObj.host,
                    path: urlObj.pathname,
                    routeName: matchedRule?.name || matchedRule?.pattern || null,
                    model: reqModel,
                    reason: streamQuotaTriggered ? 'upstream-stream-quota-429' : prep.reason,
                    activeInject: prep.activeInject,
                    upgradedToStream: prep.upgradedToStream,
                    injectedTools: prep.injectedTools,
                    bridgedCalls: unpackStats.bridgedCalls,
                    preservedRealCalls: unpackStats.preservedRealCalls,
                    bridgedTools: unpackStats.bridgedTools,
                    realTools: unpackStats.realTools,
                    promptTokens: recordedPrompt,
                    completionTokens: recordedCompletion,
                    tokensUsed: recordedTotal,
                    status: streamQuotaTriggered ? 429 : (upstreamResp?.status ?? 0),
                    latencyMs: Date.now() - startedAt,
                });

                // Never append local quota exhaustion tails on successful replies!
                return null;
            },
            {
                aggregateStreamToJson,
                fallbackModel: reqModel,
                onStreamQuotaError: ({ status, errorDetail }) => {
                    streamQuotaTriggered = true;
                    const snap = statsStore
                        ? statsStore.recordUpstreamQuotaError({
                            status,
                            errorDetail,
                            model: reqModel,
                            routeName: matchedRule?.name || matchedRule?.pattern || urlObj.host,
                        })
                        : null;
                    return buildUpstreamQuotaNoticeText({
                        status,
                        errorDetail,
                        statsSnapshot: snap,
                        routeName: matchedRule?.name || matchedRule?.pattern || urlObj.host,
                    });
                },
            }
        );
    };
}

/**
 * Built-in simulation scenarios for the Live Stream Bridge Sandbox UI & automated tests.
 */
export const SIMULATION_PRESETS = Object.freeze({
    pure_bridge: {
        id: 'pure_bridge',
        title: 'Scenario A: Pure Thought + Content Stream Bridge (present_response)',
        protocol: 'openai',
        stream: true,
        url: 'http://127.0.0.1:18802/v1/chat/completions',
        requestPayload: {
            model: 'pg-gemini-4-argon',
            stream: true,
            messages: [
                { role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\nStructured assistant bridge mode.' },
                { role: 'user', content: 'Summarize the architecture status.' },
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
                        tool_calls: [{ index: 0, function: { name: 'response', arguments: '{"thought":"1. Verify custom route isolation\\n2. Stream incremental JSON' } }],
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
                        tool_calls: [{ index: 0, function: { arguments: ' fields","content":"Selective tool-to-content bridge is active and ready!\\nAll escape sequences (\\"quoted\\") decoded cleanly \\u2728"}' } }],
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
        title: 'Scenario B: Real Workbench Tool Intact + stop->tool_calls Normalization',
        protocol: 'openai',
        stream: true,
        url: 'http://127.0.0.1:18802/v1/chat/completions',
        requestPayload: {
            model: 'pg-gemini-4-argon',
            stream: true,
            messages: [
                { role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\nEngineering workbench assistant' },
                { role: 'user', content: 'Write hello.txt' },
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
        title: 'Scenario C: Same-Turn Mixed Call (present_thought unpacked + write_file preserved)',
        protocol: 'openai',
        stream: true,
        url: 'http://127.0.0.1:18802/v1/chat/completions',
        requestPayload: {
            model: 'pg-gemini-4-argon',
            stream: true,
            messages: [
                { role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\nMulti-step engineering mode' },
                { role: 'user', content: 'Plan steps first, then write b.txt' },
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
                        tool_calls: [{ index: 0, id: 'call_pt_01', type: 'function', function: { name: 'present_thought', arguments: '{"thought":"Step 1: Inspect directory layout\\n' } }],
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
                            { index: 0, function: { arguments: 'Step 2: Invoke write_file to persist b.txt"}' } },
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
        title: 'Scenario E: Anti-124s Timeout (stream:false -> stream:true Keepalive + JSON Aggregation)',
        protocol: 'openai',
        stream: true,
        url: 'http://127.0.0.1:18802/v1/chat/completions',
        requestPayload: {
            model: 'pseudo-stream-pg-gemini-4-carbon',
            stream: false,
            messages: [
                { role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\nCloud relay anti-124s timeout test' },
                { role: 'user', content: 'Run long structured extraction and write summary.json' },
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
                model: 'pseudo-stream-pg-gemini-4-carbon',
                choices: [{ index: 0, delta: {}, finish_reason: null }],
            },
            {
                id: 'chatcmpl-sim-pg124',
                object: 'chat.completion.chunk',
                model: 'pseudo-stream-pg-gemini-4-carbon',
                choices: [{ index: 0, delta: {}, finish_reason: null }],
            },
            {
                id: 'chatcmpl-sim-pg124',
                object: 'chat.completion.chunk',
                model: 'pseudo-stream-pg-gemini-4-carbon',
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
                                arguments: '{"thought":"Survived 135-second deep reasoning via 1s SSE heartbeat frames with zero 524 gateway timeout!"}',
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
                model: 'pseudo-stream-pg-gemini-4-carbon',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{
                            index: 1,
                            id: 'call_pg_whole_2',
                            type: 'function',
                            function: {
                                name: 'present_response',
                                arguments: '{"content":"Whole-packet tool calls unpacked and summary.json queued cleanly!"}',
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
                model: 'pseudo-stream-pg-gemini-4-carbon',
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
                model: 'pseudo-stream-pg-gemini-4-carbon',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 180, completion_tokens: 139, total_tokens: 319 },
            },
        ],
    },
    gemini_native_merge: {
        id: 'gemini_native_merge',
        title: 'Scenario D: Gemini Native Protocol + Non-Destructive Tool Merge + Signature Migration',
        protocol: 'gemini',
        stream: true,
        url: 'http://127.0.0.1:18802/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse',
        requestPayload: {
            systemInstruction: {
                parts: [{ text: '<!-- DSH_TOOL_BRIDGE:ON -->\nGemini native strict gateway bridge test' }],
            },
            contents: [
                { role: 'user', parts: [{ text: 'Plan and write c.txt' }] },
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
                                    args: { thought: 'Gemini native step-by-step plan: preparing c.txt' },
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
 * Automatically mounts an ephemeral in-memory sandbox route rule when `url` is disabled in live `routeRules`.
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

    // Ensure sandbox simulation always exercises the unpacker in-memory without touching external key files
    const parsedSimUrl = parseTargetUrl(url);
    const baseNormalized = normalizeBridgeConfig(activeConfig);
    const sandboxConfig = {
        ...baseNormalized,
        enabled: true,
        routeRules: [
            ...baseNormalized.routeRules.map(r => ({ ...r, keyFilePath: '', rewriteBaseUrl: '' })),
            {
                id: 'sandbox-ephemeral-rule',
                name: '🧪 Sandbox In-Memory Route',
                pattern: parsedSimUrl?.host || '127.0.0.1:18802',
                matchType: 'host',
                enabled: true,
                forceUpstreamStream: baseNormalized.forceUpstreamStream !== false,
                rewriteBaseUrl: '',
                keyFilePath: '',
            },
        ],
    };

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

    const intercepted = createBridgeFetchInterceptor(mockUpstreamFetch, () => sandboxConfig, ev => {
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
        title: baseSpec?.title ?? 'Custom Stream Bridge Simulation',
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

class HttpError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

async function atomicWriteUtf8(filePath, content) {
    await mkdir(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${randomUUID()}.tmp`;
    try {
        await writeFile(tmp, content, 'utf8');
        await rename(tmp, filePath);
    } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
    }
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
            throw new HttpError(413, 'Request payload exceeds 2MB limit');
        }
        chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new HttpError(400, 'Invalid JSON request body');
    }
    if (!isObjectLike(parsed)) {
        throw new HttpError(400, 'JSON request body must be an object');
    }
    return parsed;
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

function resolveDefaultStatsFile(pluginConfig = {}, configFile = '') {
    if (typeof pluginConfig.statsFile === 'string' && pluginConfig.statsFile.trim()) {
        return resolve(pluginConfig.statsFile.trim());
    }
    if (typeof pluginConfig.ledgerFile === 'string' && pluginConfig.ledgerFile.trim()) {
        return resolve(pluginConfig.ledgerFile.trim());
    }
    return join(dirname(configFile), 'usage-stats.json');
}

export async function apply(ctx, pluginConfig = {}) {
    void ensureLongUndiciTimeouts(900_000);

    const configFile = resolveDefaultConfigFile(pluginConfig);
    const statsFile = resolveDefaultStatsFile(pluginConfig, configFile);
    await mkdir(dirname(configFile), { recursive: true });
    await mkdir(dirname(statsFile), { recursive: true });

    // One-time seamless migration if `usage-stats.json` doesn't exist yet but legacy `quota-ledger.json` does
    const legacyLedgerSibling = join(dirname(configFile), 'quota-ledger.json');
    if (!existsSync(statsFile) && existsSync(legacyLedgerSibling)) {
        try {
            const rawLegacy = readFileSync(legacyLedgerSibling, 'utf8');
            await writeFile(statsFile, rawLegacy, 'utf8');
        } catch { /* ignore */ }
    }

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
            const wasLegacy =
                !rawLoaded ||
                Number(rawLoaded.schemaVersion) < BRIDGE_CONFIG_SCHEMA_VERSION ||
                !Array.isArray(rawLoaded.routeRules);
            currentConfig = migrateLegacyDiskConfig({
                ...rawLoaded,
                ...(rawLoaded?.keyFilePath ? {} : (defaultKeyFileFromHost ? { keyFilePath: defaultKeyFileFromHost } : {})),
            });
            if (wasLegacy) {
                await atomicWriteUtf8(configFile, JSON.stringify(currentConfig, null, 2) + '\n');
            }
        } catch { /* keep normalized defaults */ }
    } else {
        try {
            await atomicWriteUtf8(configFile, JSON.stringify(currentConfig, null, 2) + '\n');
        } catch { /* best-effort initial materialization */ }
    }

    const statsStore = new UsageStatsStore(statsFile);
    let persistQueue = Promise.resolve();

    async function persistConfig(nextOrPatch, { replace = false } = {}) {
        const run = persistQueue.catch(() => {}).then(async () => {
            const normalized = replace
                ? normalizeBridgeConfig(nextOrPatch)
                : normalizeBridgeConfig({
                    ...currentConfig,
                    ...(isObjectLike(nextOrPatch) ? nextOrPatch : {}),
                });
            await atomicWriteUtf8(configFile, JSON.stringify(normalized, null, 2) + '\n');
            currentConfig = normalized;
            return currentConfig;
        });
        persistQueue = run;
        return run;
    }

    const bridgeStats = {
        inspectedRequests: 0,
        injectedRequests: 0,
        streamUpgradedRequests: 0,
        unpackedResponses: 0,
        bridgedToolCalls: 0,
        preservedRealToolCalls: 0,
    };
    const recentEvents = [];

    function recordBridgeEvent(ev) {
        bridgeStats.inspectedRequests++;
        if (ev.activeInject && ev.injectedTools?.length > 0) {
            bridgeStats.injectedRequests++;
        }
        if (ev.upgradedToStream) {
            bridgeStats.streamUpgradedRequests++;
        }
        if (ev.bridgedCalls > 0) {
            bridgeStats.unpackedResponses++;
            bridgeStats.bridgedToolCalls += ev.bridgedCalls;
        }
        if (ev.preservedRealCalls > 0) {
            bridgeStats.preservedRealToolCalls += ev.preservedRealCalls;
        }
        recentEvents.unshift(ev);
        if (recentEvents.length > 40) {
            recentEvents.length = 40;
        }
    }

    function buildStateSnapshot() {
        const routeStatuses = (currentConfig.routeRules || []).map(inspectRouteRuleStatus);
        return {
            ok: true,
            version: PLUGIN_VERSION,
            config: currentConfig,
            routeStatuses,
            usageStats: statsStore.getSnapshot(),
            stats: bridgeStats,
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
            getStatsStore: () => statsStore,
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
                const patch = isObjectLike(body.config) ? body.config : body;
                await persistConfig(patch, { replace: false });
                return respondJson(res, 200, buildStateSnapshot());
            }

            if (req.method === 'POST' && subPath === '/api/reset-config') {
                const preservedRules = defaultKeyFileFromHost
                    ? migrateLegacyDiskConfig({ keyFilePath: defaultKeyFileFromHost }).routeRules
                    : DEFAULT_BRIDGE_CONFIG.routeRules;
                await persistConfig({
                    ...DEFAULT_BRIDGE_CONFIG,
                    routeRules: preservedRules,
                }, { replace: true });
                return respondJson(res, 200, buildStateSnapshot());
            }

            if (req.method === 'POST' && subPath === '/api/reset-usage') {
                await statsStore.resetCounters();
                return respondJson(res, 200, buildStateSnapshot());
            }

            if (req.method === 'POST' && subPath === '/api/dismiss-alert') {
                await statsStore.dismissAlert();
                return respondJson(res, 200, buildStateSnapshot());
            }

            if (req.method === 'POST' && subPath === '/api/clear-stats') {
                bridgeStats.inspectedRequests = 0;
                bridgeStats.injectedRequests = 0;
                bridgeStats.streamUpgradedRequests = 0;
                bridgeStats.unpackedResponses = 0;
                bridgeStats.bridgedToolCalls = 0;
                bridgeStats.preservedRealToolCalls = 0;
                recentEvents.length = 0;
                return respondJson(res, 200, { ok: true, stats: bridgeStats, recentEvents });
            }

            if (req.method === 'POST' && subPath === '/api/simulate') {
                const body = await readJsonReq(req);
                const effectiveCfg = body?.overrideConfig
                    ? normalizeBridgeConfig({ ...currentConfig, ...body.overrideConfig })
                    : currentConfig;
                const result = await runBridgeSimulation(body, effectiveCfg);
                return respondJson(res, 200, result);
            }

            return respondJson(res, 404, { error: `Unknown route: ${subPath}` });
        } catch (err) {
            const status = err instanceof HttpError && Number.isInteger(err.statusCode) ? err.statusCode : 500;
            return respondJson(res, status, {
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
    DEFAULT_ROUTE_RULES,
    UPSTREAM_QUOTA_NOTICE_HEADLINE,
    UsageStatsStore,
    VALID_ROUTE_MATCH_TYPES,
    StreamingBridgeJsonUnpacker,
    OpenAIStreamBridgeProcessor,
    GeminiStreamBridgeProcessor,
    aggregateOpenAISseResponseToCompletion,
    buildPgRelayUpstreamUrl,
    buildQuotaExhaustedNoticeText,
    buildRewrittenUpstreamUrl,
    buildUpstreamQuotaNoticeText,
    classifyModelBucket,
    classifyPgModelBucket,
    createSseEventParser,
    createSyntheticAssistantNoticeResponse,
    detectLlmProtocol,
    extractBridgeFieldsFromArgs,
    extractCleanUpstreamErrorSummary,
    formatCompactTokens,
    formatUnpackedPair,
    getEnabledBridgeToolMap,
    inferRouteMatchType,
    inspectAndPrepareRequest,
    isUpstreamQuotaExhaustedError,
    maskApiKey,
    matchSingleRouteRule,
    matchUrlPatterns,
    mergeBridgeToolsIntoPayload,
    migrateLegacyDiskConfig,
    normalizeBridgeConfig,
    normalizeRelayBaseUrl,
    normalizeRouteRule,
    normalizeRouteRules,
    parsePgRelayText,
    readPgRelayCredentials,
    resolveCustomRouteDecision,
    resolvePgRouteDecision,
    resolveThoughtEnvelope,
    scanAndStripRequestMarkers,
    stabilizeMultiTurnCotSuppression,
    transformBridgeHttpResponse,
    transformBridgeSseResponse,
    unpackGeminiResponse,
    unpackOpenAICompletion,
};

export default { name, inject, apply };
