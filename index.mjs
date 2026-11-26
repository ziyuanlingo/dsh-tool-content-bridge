import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import {
    DEFAULT_BRIDGE_CONFIG,
    DEFAULT_BRIDGE_TOOLS,
    DEFAULT_URL_PATTERNS,
    StreamingBridgeJsonUnpacker,
    OpenAIStreamBridgeProcessor,
    GeminiStreamBridgeProcessor,
    createSseEventParser,
    detectLlmProtocol,
    extractBridgeFieldsFromArgs,
    formatUnpackedPair,
    getEnabledBridgeToolMap,
    inspectAndPrepareRequest,
    matchUrlPatterns,
    mergeBridgeToolsIntoPayload,
    normalizeBridgeConfig,
    resolveThoughtEnvelope,
    scanAndStripRequestMarkers,
    transformBridgeHttpResponse,
    transformBridgeSseResponse,
    unpackGeminiResponse,
    unpackOpenAICompletion,
} from './lib/stream-unpacker.mjs';

export const name = 'tool-content-bridge';
export const inject = ['webServer'];

export const BASE_PATH = '/tool-content-bridge';
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const FETCH_BRIDGE_SYM = Symbol.for('dsh-tool-content-bridge.fetch-wrapper');
const MAX_BODY_BYTES = 24 * 1024 * 1024;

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

function buildRewrittenInit(input, init, newBodyString) {
    const RequestCtor = globalThis.Request;
    const isReq = typeof RequestCtor === 'function' && input instanceof RequestCtor;
    const headers = new Headers(init?.headers ?? (isReq ? input.headers : undefined));
    headers.delete('content-length');
    if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json');
    }
    const rebuilt = {
        ...(isReq ? {
            method: input.method,
            signal: input.signal,
            redirect: input.redirect,
        } : {}),
        ...(init ?? {}),
        headers,
        body: newBodyString,
    };
    return rebuilt;
}

/**
 * Create a standalone fetch interceptor around any `baseFetch` implementation.
 * Exported directly so both the live DSH runtime and automated end-to-end tests
 * can exercise the exact same request/response pipeline.
 */
export function createBridgeFetchInterceptor(baseFetch, getConfig, onEvent = null) {
    return async function bridgedFetch(input, init) {
        const config = typeof getConfig === 'function' ? getConfig() : DEFAULT_BRIDGE_CONFIG;
        if (!config || config.mode === 'off') {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const urlObj = parseTargetUrl(input);
        if (!urlObj) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const method = (
            init?.method ??
            (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
        ).toUpperCase();
        if (method !== 'POST') {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        // Skip DSH local UI management APIs
        if (
            urlObj.pathname.startsWith(BASE_PATH) ||
            urlObj.pathname.startsWith('/session-manager') ||
            urlObj.pathname.startsWith('/vertex-anti-truncation') ||
            urlObj.pathname.startsWith('/preset-enhance')
        ) {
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

        const prep = inspectAndPrepareRequest(normalized.urlString, parsedPayload, config);
        if (!prep.protocol || (!prep.activeInject && !prep.activeUnpack && !prep.changed)) {
            return Reflect.apply(baseFetch, this, [input, init]);
        }

        const startedAt = Date.now();
        let forwardInput = input;
        let forwardInit = init;

        if (prep.changed) {
            const rewrittenBody = JSON.stringify(prep.payload);
            forwardInput = normalized.urlString;
            forwardInit = buildRewrittenInit(input, init, rewrittenBody);
        }

        const upstreamResp = await Reflect.apply(baseFetch, this, [forwardInput, forwardInit]);
        if (!prep.activeUnpack) {
            onEvent?.({
                at: new Date().toISOString(),
                protocol: prep.protocol,
                host: urlObj.host,
                path: urlObj.pathname,
                reason: prep.reason,
                activeInject: prep.activeInject,
                injectedTools: prep.injectedTools,
                bridgedCalls: 0,
                preservedRealCalls: 0,
                bridgedTools: [],
                realTools: [],
                status: upstreamResp?.status ?? 0,
                latencyMs: Date.now() - startedAt,
            });
            return upstreamResp;
        }

        return transformBridgeHttpResponse(upstreamResp, prep.protocol, config, (unpackStats) => {
            onEvent?.({
                at: new Date().toISOString(),
                protocol: prep.protocol,
                host: urlObj.host,
                path: urlObj.pathname,
                reason: prep.reason,
                activeInject: prep.activeInject,
                injectedTools: prep.injectedTools,
                bridgedCalls: unpackStats.bridgedCalls,
                preservedRealCalls: unpackStats.preservedRealCalls,
                bridgedTools: unpackStats.bridgedTools,
                realTools: unpackStats.realTools,
                status: upstreamResp?.status ?? 0,
                latencyMs: Date.now() - startedAt,
            });
        });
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
            model: 'gemini-2.5-pro',
            stream: true,
            messages: [
                { role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\n你是一位严谨清晰的架构设计与研发助手。' },
                { role: 'user', content: '请简述流式工具桥接的核心优势并给出结论。' },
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
                        tool_calls: [{ index: 0, function: { name: 'response', arguments: '{"thought":"1. 规避严苛网关对普通文本流的后置截断\\n2. 为无原生思考通道提供结构化推演' } }],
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
                        tool_calls: [{ index: 0, function: { arguments: '\\", 保持流式低延迟","content":"架构核验完成：\\n选择性工具桥接已就绪 \\u2728！"}' } }],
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
        title: '🛠️ 场景 B：普通业务工具零误伤 (write_file 原样透传)',
        protocol: 'openai',
        stream: true,
        url: 'http://127.0.0.1:18802/v1/chat/completions',
        requestPayload: {
            model: 'gemini-2.5-pro',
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
                        tool_calls: [{ index: 0, id: 'call_write_01', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.txt",' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'chatcmpl-sim-b',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{ index: 0, function: { arguments: '"content":"hello world"}' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'chatcmpl-sim-b',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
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
            model: 'gemini-2.5-pro',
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
                            { index: 0, function: { arguments: '第 2 步：调用 write_file 写入 b.txt"}' } },
                            { index: 1, id: 'call_wf_02', type: 'function', function: { name: 'write_file', arguments: '{"path":"b.txt","content":"export const ok = true;"}' } },
                        ],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'chatcmpl-sim-c',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            },
        ],
    },
    gemini_native_merge: {
        id: 'gemini_native_merge',
        title: '💎 场景 D：Gemini 原生协议 + 非破坏性工具合并 + 混合调用签名迁移',
        protocol: 'gemini',
        stream: true,
        url: 'http://127.0.0.1:18802/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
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

        if (stream) {
            const encoder = new TextEncoder();
            const sseStream = new ReadableStream({
                start(controller) {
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

    const respType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (respType.includes('text/event-stream')) {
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

export async function apply(ctx, pluginConfig = {}) {
    const configFile = resolveDefaultConfigFile(pluginConfig);
    await mkdir(dirname(configFile), { recursive: true });

    let currentConfig = normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG);
    if (existsSync(configFile)) {
        try {
            const loaded = JSON.parse(readFileSync(configFile, 'utf8'));
            currentConfig = normalizeBridgeConfig(loaded);
        } catch { /* keep normalized defaults */ }
    } else {
        try {
            await writeFile(configFile, JSON.stringify(currentConfig, null, 2) + '\n', 'utf8');
        } catch { /* best-effort initial materialization */ }
    }

    async function persistConfig(nextRaw) {
        const normalized = normalizeBridgeConfig(nextRaw);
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

    // Safely install non-clobbering process-global fetch wrapper with clean HMR teardown
    const previousFetch = globalThis.fetch;
    const bridgeSlot = { active: true };
    const coreInterceptor = createBridgeFetchInterceptor(
        previousFetch,
        () => currentConfig,
        recordBridgeEvent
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
                return respondJson(res, 200, {
                    ok: true,
                    version: '1.0.0',
                    configFile,
                    config: currentConfig,
                    stats,
                    recentEvents,
                    presets: Object.values(SIMULATION_PRESETS).map(p => ({
                        id: p.id,
                        title: p.title,
                        protocol: p.protocol,
                        url: p.url,
                    })),
                });
            }

            if (req.method === 'POST' && subPath === '/api/config') {
                const body = await readJsonReq(req);
                const merged = await persistConfig({
                    ...currentConfig,
                    ...(body?.config ?? body ?? {}),
                });
                return respondJson(res, 200, {
                    ok: true,
                    config: merged,
                    stats,
                });
            }

            if (req.method === 'POST' && subPath === '/api/reset-config') {
                const reset = await persistConfig(DEFAULT_BRIDGE_CONFIG);
                return respondJson(res, 200, {
                    ok: true,
                    config: reset,
                    stats,
                });
            }

            if (req.method === 'POST' && subPath === '/api/clear-stats') {
                stats.inspectedRequests = 0;
                stats.injectedRequests = 0;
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
    DEFAULT_BRIDGE_CONFIG,
    DEFAULT_BRIDGE_TOOLS,
    DEFAULT_URL_PATTERNS,
    StreamingBridgeJsonUnpacker,
    OpenAIStreamBridgeProcessor,
    GeminiStreamBridgeProcessor,
    createSseEventParser,
    detectLlmProtocol,
    extractBridgeFieldsFromArgs,
    formatUnpackedPair,
    getEnabledBridgeToolMap,
    inspectAndPrepareRequest,
    matchUrlPatterns,
    mergeBridgeToolsIntoPayload,
    normalizeBridgeConfig,
    resolveThoughtEnvelope,
    scanAndStripRequestMarkers,
    transformBridgeHttpResponse,
    transformBridgeSseResponse,
    unpackGeminiResponse,
    unpackOpenAICompletion,
};

export default { name, inject, apply };
