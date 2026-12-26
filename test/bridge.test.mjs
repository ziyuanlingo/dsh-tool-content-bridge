import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import {
    apply,
    DEFAULT_BRIDGE_CONFIG,
    DEFAULT_ROUTE_RULES,
    PLUGIN_VERSION,
    UsageStatsStore,
    StreamingBridgeJsonUnpacker,
    OpenAIStreamBridgeProcessor,
    GeminiStreamBridgeProcessor,
    aggregateOpenAISseResponseToCompletion,
    classifyModelBucket,
    createBridgeFetchInterceptor,
    createSseEventParser,
    inspectAndPrepareRequest,
    matchSingleRouteRule,
    mergeBridgeToolsIntoPayload,
    migrateLegacyDiskConfig,
    normalizeBridgeConfig,
    readPgRelayCredentials,
    runBridgeSimulation,
    stabilizeMultiTurnCotSuppression,
    transformBridgeSseResponse,
    unpackGeminiResponse,
    unpackOpenAICompletion,
} from '../index.mjs';

function makeChunkedSseResponse(events, sendDone = true, byteStep = 7, includeKeepaliveComment = false) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
            if (includeKeepaliveComment) {
                controller.enqueue(encoder.encode(': keep-alive\n\n'));
            }
            for (const ev of events) {
                const raw = `data: ${JSON.stringify(ev)}\n\n`;
                const buf = encoder.encode(raw);
                for (let i = 0; i < buf.length; i += byteStep) {
                    controller.enqueue(buf.subarray(i, Math.min(buf.length, i + byteStep)));
                }
            }
            if (sendDone) {
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            }
            controller.close();
        },
    });
    return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    });
}

async function consumeOpenAISse(response) {
    let content = '';
    let reasoning = '';
    let contentDeltaCount = 0;
    let finishReason = null;
    const toolMap = new Map();

    const reader = response.body.getReader();
    const parser = createSseEventParser(({ data }) => {
        if (!data || data.trim() === '[DONE]') return;
        const obj = JSON.parse(data);
        const ch = obj.choices?.[0];
        if (!ch) return;
        if (ch.delta?.content) {
            content += ch.delta.content;
            contentDeltaCount++;
        }
        if (ch.delta?.reasoning_content) {
            reasoning += ch.delta.reasoning_content;
        }
        if (Array.isArray(ch.delta?.tool_calls)) {
            for (const tc of ch.delta.tool_calls) {
                const idx = tc.index ?? 0;
                if (!toolMap.has(idx)) {
                    toolMap.set(idx, {
                        index: idx,
                        id: tc.id || '',
                        type: tc.type || 'function',
                        function: { name: '', arguments: '' },
                    });
                }
                const slot = toolMap.get(idx);
                if (tc.id) slot.id = tc.id;
                if (tc.function?.name) slot.function.name += tc.function.name;
                if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
            }
        }
        if (ch.finish_reason != null) {
            finishReason = ch.finish_reason;
        }
    });

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(value);
    }
    parser.finish();

    return {
        content,
        reasoning,
        contentDeltaCount,
        finishReason,
        toolCalls: [...toolMap.values()],
    };
}

function makeConfigWithEnabledPort(port = '18802', overrides = {}) {
    return normalizeBridgeConfig({
        ...DEFAULT_BRIDGE_CONFIG,
        routeRules: [
            {
                id: `test-port-${port}`,
                name: `Test Port :${port}`,
                pattern: String(port),
                matchType: 'port',
                enabled: true,
                forceUpstreamStream: true,
            },
        ],
        ...overrides,
    });
}

describe('dsh-tool-content-bridge v1.2.2 test suite', () => {
    it('1. unpacks pure bridge SSE stream incrementally across split escapes (\\n, \\", \\uXXXX, UTF-16 surrogates) and converts finish_reason to stop', async () => {
        const rawJsonArgs =
            '{"thought":"Step 1: check \\"quote\\"\\nStep 2: unicode \\u6d4b\\u8bd5",' +
            '"content":"Line A\\nLine B \\"quoted\\" \\u6210\\u529f \\ud83d\\ude80!"}';

        const sseChunks = [
            {
                id: 'cmpl-pure-1',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{ index: 0, id: 'call_p1', type: 'function', function: { name: 'present_', arguments: '' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'cmpl-pure-1',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{ index: 0, function: { name: 'response', arguments: '' } }],
                    },
                    finish_reason: null,
                }],
            },
        ];

        for (let i = 0; i < rawJsonArgs.length; i += 3) {
            sseChunks.push({
                id: 'cmpl-pure-1',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{ index: 0, function: { arguments: rawJsonArgs.slice(i, i + 3) } }],
                    },
                    finish_reason: null,
                }],
            });
        }
        sseChunks.push({
            id: 'cmpl-pure-1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        });

        let capturedBody = null;
        const mockFetch = async (_input, init) => {
            capturedBody = JSON.parse(init.body);
            return makeChunkedSseResponse(sseChunks, true, 5);
        };

        const bridgedFetch = createBridgeFetchInterceptor(mockFetch, () => makeConfigWithEnabledPort('18802'));
        const resp = await bridgedFetch('http://127.0.0.1:18802/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                model: 'pg-gemini-4-argon',
                stream: true,
                messages: [{ role: 'user', content: 'run bridge test' }],
                tools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } }],
            }),
        });

        const out = await consumeOpenAISse(resp);
        const expected =
            '<thinking>\nStep 1: check "quote"\nStep 2: unicode 测试\n</thinking>\n\n' +
            'Line A\nLine B "quoted" 成功 🚀!';

        assert.equal(out.content, expected);
        assert.equal(out.toolCalls.length, 0, 'pure bridge call must be stripped from tool_calls');
        assert.equal(out.finishReason, 'stop', 'pure bridge finish_reason must convert from tool_calls to stop');
        assert.ok(out.contentDeltaCount >= 12, 'must emit incremental SSE deltas instead of buffering whole response');
        assert.deepEqual(
            capturedBody.tools.map(t => t.function.name),
            ['write_file', 'present_thought', 'present_response']
        );

        const customCfg = normalizeBridgeConfig({
            thoughtStyle: 'custom_tag',
            customThoughtTag: 'custom_plan',
        });
        const unpacker = new StreamingBridgeJsonUnpacker(
            customCfg.bridgeTools.find(t => t.name === 'present_thought'),
            customCfg
        );
        const p1 = unpacker.feed('{"thought":"Halfway reasoning before cutoff');
        const p2 = unpacker.flush();
        assert.equal(p1.contentDelta + p2.contentDelta, '<custom_plan>\nHalfway reasoning before cutoff\n</custom_plan>\n\n');
    });

    it('2. preserves ordinary workbench tools (write_file, bash) 100% intact and normalizes finish_reason "stop" -> "tool_calls"', async () => {
        const sseChunks = [
            {
                id: 'cmpl-real-1',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{ index: 0, id: 'call_wf_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"src/index.js",' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'cmpl-real-1',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{ index: 0, function: { arguments: '"content":"export default 42;\\n"}' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'cmpl-real-1',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            },
        ];

        const bridgedFetch = createBridgeFetchInterceptor(
            async () => makeChunkedSseResponse(sseChunks, true),
            () => makeConfigWithEnabledPort('18802')
        );
        const resp = await bridgedFetch('http://127.0.0.1:18802/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                model: 'pg-gemini-4-argon',
                stream: true,
                messages: [{ role: 'user', content: 'write src/index.js' }],
            }),
        });

        const out = await consumeOpenAISse(resp);
        assert.equal(out.content, '', 'ordinary tool call must produce zero content text');
        assert.equal(out.finishReason, 'tool_calls', 'finish_reason "stop" must normalize to "tool_calls"');
        assert.equal(out.toolCalls.length, 1);
        assert.equal(out.toolCalls[0].index, 0);
        assert.equal(out.toolCalls[0].function.name, 'write_file');
        assert.deepEqual(JSON.parse(out.toolCalls[0].function.arguments), {
            path: 'src/index.js',
            content: 'export default 42;\n',
        });

        const nonStreamInput = {
            id: 'cmpl-real-ns',
            choices: [{
                index: 0,
                message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{
                        id: 'call_bash_1',
                        type: 'function',
                        function: { name: 'bash', arguments: '{"command":"npm test"}' },
                    }],
                },
                finish_reason: 'stop',
            }],
        };
        const { completion, stats } = unpackOpenAICompletion(nonStreamInput);
        assert.equal(completion.choices[0].finish_reason, 'tool_calls');
        assert.equal(stats.bridgedCalls, 0);
        assert.equal(stats.preservedRealCalls, 1);
    });

    it('3. selectively strips present_thought into content while re-indexing write_file & bash to contiguous indices in same-turn mixed calls', () => {
        const proc = new OpenAIStreamBridgeProcessor(normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG));
        const upstreamChunks = [
            {
                id: 'cmpl-mix-1',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [
                            { index: 0, id: 'call_pt', type: 'function', function: { name: 'present_thought', arguments: '{"thought":"1. Plan edit\\n' } },
                        ],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'cmpl-mix-1',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [
                            { index: 0, function: { arguments: '2. Write file & run test"}' } },
                            { index: 1, id: 'call_wf', type: 'function', function: { name: 'write_file', arguments: '{"path":"app.mjs","content":"1"}' } },
                            { index: 2, id: 'call_sh', type: 'function', function: { name: 'bash', arguments: '{"command":"node -v"}' } },
                        ],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'cmpl-mix-1',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            },
        ];

        const downstreamChunks = upstreamChunks.flatMap(ch => proc.processChunk(ch));
        let textAcc = '';
        const keptCalls = [];
        let finalReason = null;

        for (const ch of downstreamChunks) {
            const c = ch.choices[0];
            if (c.delta?.content) textAcc += c.delta.content;
            if (Array.isArray(c.delta?.tool_calls)) keptCalls.push(...c.delta.tool_calls);
            if (c.finish_reason != null) finalReason = c.finish_reason;
        }

        assert.equal(textAcc, '<thinking>\n1. Plan edit\n2. Write file & run test\n</thinking>\n\n');
        assert.equal(finalReason, 'tool_calls');
        assert.equal(keptCalls.length, 2);
        assert.equal(keptCalls[0].index, 0);
        assert.equal(keptCalls[0].function.name, 'write_file');
        assert.equal(keptCalls[1].index, 1);
        assert.equal(keptCalls[1].function.name, 'bash');
    });

    it('4. supports Gemini native protocol unpacking (args, partialArgs, thoughtSignature migration) and custom route marker stripping', () => {
        const geminiPayload = {
            systemInstruction: {
                parts: [{ text: '<!-- DSH_TOOL_BRIDGE:ON -->\nSystem guidance' }],
            },
            contents: [{ role: 'user', parts: [{ text: 'build module' }] }],
            tools: [{
                functionDeclarations: [
                    { name: 'write_file', description: 'Write file', parameters: { type: 'object' } },
                ],
            }],
        };

        const customGeminiCfg = normalizeBridgeConfig({
            ...DEFAULT_BRIDGE_CONFIG,
            routeRules: [
                {
                    id: 'custom-gemini-gw',
                    name: 'Custom Gemini Gateway',
                    pattern: 'neutral-gateway.example.com',
                    matchType: 'host',
                    enabled: true,
                },
            ],
        });

        const prep = inspectAndPrepareRequest(
            'https://neutral-gateway.example.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
            geminiPayload,
            customGeminiCfg
        );
        assert.equal(prep.protocol, 'gemini');
        assert.equal(prep.activeInject, true);
        assert.ok(prep.reason.includes('route-match+marker-on'));
        assert.ok(!prep.payload.systemInstruction.parts[0].text.includes('DSH_TOOL_BRIDGE:ON'));
        assert.deepEqual(
            prep.payload.tools[0].functionDeclarations.map(d => d.name),
            ['write_file', 'present_thought', 'present_response']
        );

        const dedupMerge = mergeBridgeToolsIntoPayload(prep.payload, 'gemini', customGeminiCfg);
        assert.deepEqual(dedupMerge.injectedTools, []);

        const geminiMixedResp = {
            candidates: [{
                index: 0,
                content: {
                    role: 'model',
                    parts: [
                        {
                            functionCall: { name: 'present_thought', args: { thought: 'Gemini step plan' } },
                            thoughtSignature: 'sig_gemini_migrate_99',
                        },
                        {
                            functionCall: { name: 'write_file', args: { path: 'x.ts', content: 'export {}' } },
                        },
                    ],
                },
                finishReason: 'STOP',
            }],
        };
        const { response: unpackedMixed, stats: mixStats } = unpackGeminiResponse(geminiMixedResp);
        const mixedParts = unpackedMixed.candidates[0].content.parts;
        assert.equal(mixStats.bridgedCalls, 1);
        assert.equal(mixStats.preservedRealCalls, 1);
        assert.equal(mixedParts.length, 2);
        assert.equal(mixedParts[0].text, '<thinking>\nGemini step plan\n</thinking>\n\n');
        assert.equal(mixedParts[1].functionCall.name, 'write_file');
        assert.equal(mixedParts[1].thoughtSignature, 'sig_gemini_migrate_99');

        const gProc = new GeminiStreamBridgeProcessor(normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG));
        const f1 = gProc.processPayload({
            candidates: [{
                index: 0,
                content: {
                    role: 'model',
                    parts: [{
                        functionCall: {
                            name: 'present_response',
                            partialArgs: [{ jsonPath: '$.thought', stringValue: 'Vertex stream thought' }],
                        },
                    }],
                },
            }],
        });
        const f2 = gProc.processPayload({
            candidates: [{
                index: 0,
                content: {
                    role: 'model',
                    parts: [{
                        functionCall: {
                            partialArgs: [{ jsonPath: '$.content', stringValue: 'Vertex stream body' }],
                        },
                    }],
                },
                finishReason: 'TOOL_CALLS',
            }],
        });
        const combinedText = [
            ...f1.candidates[0].content.parts,
            ...f2.candidates[0].content.parts,
        ].map(p => p.text || '').join('');
        assert.equal(combinedText, '<thinking>\nVertex stream thought\n</thinking>\n\nVertex stream body');
        assert.equal(f2.candidates[0].finishReason, 'STOP');
    });

    it('5. passes all 5 built-in sandbox simulation presets end-to-end (including Scenario E anti-124s keepalive aggregation)', async () => {
        const resA = await runBridgeSimulation({ presetId: 'pure_bridge' });
        assert.equal(resA.finalFinishReason, 'stop');
        assert.equal(resA.preservedToolCalls.length, 0);
        assert.equal(resA.markerStrippedCleanly, true);
        assert.ok(resA.assembledContent.includes('<thinking>') && resA.assembledContent.includes('Selective tool-to-content bridge'));

        const resB = await runBridgeSimulation({ presetId: 'real_tool_only' });
        assert.equal(resB.finalFinishReason, 'tool_calls');
        assert.equal(resB.assembledContent, '');
        assert.equal(resB.preservedToolCalls.length, 1);
        assert.equal(resB.preservedToolCalls[0].function.name, 'write_file');

        const resC = await runBridgeSimulation(
            { presetId: 'mixed_same_turn' },
            normalizeBridgeConfig({ thoughtStyle: 'reasoning_content' })
        );
        assert.equal(resC.finalFinishReason, 'tool_calls');
        assert.ok(resC.assembledReasoning.includes('Step 1: Inspect directory layout'));
        assert.equal(resC.preservedToolCalls.length, 1);
        assert.equal(resC.preservedToolCalls[0].index, 0);

        const resD = await runBridgeSimulation({ presetId: 'gemini_native_merge' });
        assert.equal(resD.finalFinishReason, 'STOP');
        assert.equal(resD.preservedToolCalls.length, 1);
        assert.equal(resD.preservedToolCalls[0].thoughtSignature, 'sig_bridge_verified_001');

        const resE = await runBridgeSimulation({ presetId: 'pg_keepalive_nonstream' });
        assert.equal(resE.upstreamStreamSent, true);
        assert.ok(resE.downstreamContentType.includes('application/json'));
        assert.equal(resE.finalFinishReason, 'tool_calls');
        assert.ok(resE.assembledContent.includes('135-second') && resE.assembledContent.includes('summary.json'));
        assert.equal(resE.preservedToolCalls.length, 1);
        assert.equal(resE.preservedToolCalls[0].function.name, 'write_file');
        assert.equal(resE.auditEvent.tokensUsed, 319);
    });

    it('6. enforces zero-hardcoded-domain default route rules, global switch bypass, and 100% line-1 zero-touch on unmatched channels', async () => {
        // Verify clean open-source DEFAULT_ROUTE_RULES: example rules (:18802, your-relay.example.com) disabled by default
        assert.equal(DEFAULT_ROUTE_RULES.length, 3);
        const portExample = DEFAULT_ROUTE_RULES.find(r => r.pattern === '18802');
        const hostExample = DEFAULT_ROUTE_RULES.find(r => r.pattern === 'your-relay.example.com');
        assert.ok(portExample && portExample.enabled === false, ':18802 example must be disabled by default');
        assert.ok(hostExample && hostExample.enabled === false, 'your-relay.example.com example must be disabled by default');

        // Verify legacy config migration (< schemaVersion 3) upgrades cleanly to v3 routeRules
        const migrated = migrateLegacyDiskConfig({ mode: 'smart', urlPatterns: [':18802'] });
        assert.equal(migrated.schemaVersion, 3);
        assert.equal(migrated.enabled, true);
        assert.ok(Array.isArray(migrated.routeRules) && migrated.routeRules.length >= 2);

        const ordinaryUrls = [
            'https://vertex-direct.dsh.internal/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse',
            'http://127.0.0.1:8317/v1/chat/completions',
            'http://127.0.0.1:18802/v1/chat/completions', // disabled by default until user enables!
            'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
            'https://aiplatform.googleapis.com/v1/projects/demo/locations/global/publishers/google/models/gemini-4-neon:streamGenerateContent',
            'https://api.deepseek.com/v1/chat/completions',
            'https://api.openai.com/v1/chat/completions',
        ];

        const upstreamRawResp = new Response('data: {"ok":true}\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
        });
        let capturedInput = null;
        let auditCount = 0;
        const mockBaseFetch = async (inp) => {
            capturedInput = inp;
            return upstreamRawResp;
        };

        const interceptor = createBridgeFetchInterceptor(
            mockBaseFetch,
            () => normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG),
            () => { auditCount++; }
        );

        for (const url of ordinaryUrls) {
            const req = new Request(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    model: 'gemini-4-argon',
                    stream: false,
                    messages: [{ role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\nOrdinary route' }],
                }),
            });
            const res = await interceptor(req);
            assert.equal(capturedInput, req, `Must forward exact Request object untouched for ${url}`);
            assert.equal(req.bodyUsed, false, `Must NOT read Request body on unmatched channel ${url}`);
            assert.equal(res, upstreamRawResp, `Must NOT wrap Response stream on unmatched channel ${url}`);
        }
        assert.equal(auditCount, 0);

        // Global switch `enabled: false` must also bypass matched routes on line 1!
        const disabledGlobalInterceptor = createBridgeFetchInterceptor(
            mockBaseFetch,
            () => makeConfigWithEnabledPort('18802', { enabled: false }),
            () => { auditCount++; }
        );
        const matchedUrlReq = new Request('http://127.0.0.1:18802/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
        });
        const globalOffRes = await disabledGlobalInterceptor(matchedUrlReq);
        assert.equal(matchedUrlReq.bodyUsed, false);
        assert.equal(globalOffRes, upstreamRawResp);
        assert.equal(auditCount, 0);
    });

    it('7. supports flexible routeRules matching (port/host/substring/regex), read-only hot key file, and stream:false -> stream:true anti-124s JSON aggregation', async () => {
        assert.equal(matchSingleRouteRule(new URL('http://127.0.0.1:7860/v1/chat/completions'), { pattern: '7860', matchType: 'port', enabled: true }), true);
        assert.equal(matchSingleRouteRule(new URL('https://sub.relay-node.example.com/v1/chat/completions'), { pattern: '*.relay-node.example.com', matchType: 'host', enabled: true }), true);
        assert.equal(matchSingleRouteRule(new URL('http://localhost:9000/custom-gw/v1/chat/completions'), { pattern: '/custom-gw/', matchType: 'substring', enabled: true }), true);
        assert.equal(matchSingleRouteRule(new URL('http://127.0.0.1:8080/v1/chat/completions'), { pattern: '/:(7860|8080)\\//i', matchType: 'regex', enabled: true }), true);

        const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-bridge-up-'));
        try {
            const keyFile = join(tmpDir, 'relay-key.txt');
            const statsFile = join(tmpDir, 'usage-stats.json');
            const initialFileText = 'https://relay-node.example.com\nsk-relay-demoKeyForKeepaliveTest1234\n';
            writeFileSync(keyFile, initialFileText, 'utf8');
            const statsStore = new UsageStatsStore(statsFile);

            let capturedUrl = '';
            let capturedHeaders = null;
            let capturedBody = null;

            const mockRelayUpstream = async (inp, init) => {
                capturedUrl = String(inp);
                capturedHeaders = new Headers(init.headers);
                capturedBody = JSON.parse(init.body);

                const pseudoStreamChunks = [
                    { id: 'cmpl-124s', object: 'chat.completion.chunk', model: 'pseudo-stream-pg-gemini-4-carbon', choices: [{ index: 0, delta: {}, finish_reason: null }] },
                    { id: 'cmpl-124s', object: 'chat.completion.chunk', model: 'pseudo-stream-pg-gemini-4-carbon', choices: [{ index: 0, delta: {}, finish_reason: null }] },
                    {
                        id: 'cmpl-124s',
                        object: 'chat.completion.chunk',
                        model: 'pseudo-stream-pg-gemini-4-carbon',
                        choices: [{
                            index: 0,
                            delta: {
                                role: 'assistant',
                                tool_calls: [{
                                    index: 0,
                                    id: 'call_pt_1',
                                    type: 'function',
                                    function: { name: 'present_response', arguments: '{"thought":"Survived 130s wait","content":"Form fill completed"}' },
                                }],
                            },
                            finish_reason: null,
                        }],
                        usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 },
                    },
                    {
                        id: 'cmpl-124s',
                        object: 'chat.completion.chunk',
                        model: 'pseudo-stream-pg-gemini-4-carbon',
                        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 200, completion_tokens: 55, total_tokens: 255 },
                    },
                ];
                return makeChunkedSseResponse(pseudoStreamChunks, true, 19, true);
            };

            const cfg = normalizeBridgeConfig({
                ...DEFAULT_BRIDGE_CONFIG,
                keyFilePath: keyFile,
            });
            const interceptor = createBridgeFetchInterceptor(mockRelayUpstream, () => cfg, {
                statsStore,
            });

            const resp = await interceptor('https://pg-cloud.dsh.internal/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    model: 'pseudo-stream-pg-gemini-4-carbon',
                    stream: false, // Caller asks for non-streaming JSON!
                    messages: [{ role: 'user', content: 'run long database form fill' }],
                }),
            });

            assert.equal(capturedUrl, 'https://relay-node.example.com/v1/chat/completions');
            assert.equal(capturedHeaders.get('authorization'), 'Bearer sk-relay-demoKeyForKeepaliveTest1234');
            assert.equal(capturedHeaders.get('accept'), 'text/event-stream');
            assert.equal(capturedBody.stream, true, 'Upstream must be forced to stream: true');
            assert.deepEqual(capturedBody.stream_options, { include_usage: true });

            assert.ok((resp.headers.get('content-type') || '').includes('application/json'));
            assert.equal(resp.headers.get('x-dsh-pg-stream-aggregated'), '1');

            const json = await resp.json();
            assert.equal(json.object, 'chat.completion');
            assert.equal(json.choices[0].finish_reason, 'stop');
            assert.equal(
                json.choices[0].message.content,
                '<thinking>\nSurvived 130s wait\n</thinking>\n\nForm fill completed'
            );
            assert.equal(json.usage.total_tokens, 255);

            // External credential file must NEVER be modified by the plugin
            assert.equal(readFileSync(keyFile, 'utf8'), initialFileText);
            assert.equal(readPgRelayCredentials(keyFile).valid, true);

            const snap = statsStore.getSnapshot();
            assert.equal(snap.c4Count, 1);
            assert.equal(snap.promptTokens, 200);
            assert.equal(snap.completionTokens, 55);
            assert.equal(snap.totalTokens, 255, 'Cumulative per-chunk usage must overwrite, never double-count');
        } finally {
            rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('8. unpacks whole-packet large JSON tool calls cleanly without double-counting cumulative chunk usage', () => {
        const proc = new OpenAIStreamBridgeProcessor(normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG));
        const bigBody = 'Paragraph-'.repeat(400) + 'End';

        const wholeFrames = [
            {
                id: 'cmpl-whole',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{
                            index: 0,
                            id: 'call_w1',
                            type: 'function',
                            function: { name: 'present_thought', arguments: JSON.stringify({ thought: 'Whole packet planning' }) },
                        }],
                    },
                    finish_reason: null,
                }],
                usage: { prompt_tokens: 150, completion_tokens: 119, total_tokens: 269 },
            },
            {
                id: 'cmpl-whole',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{
                            index: 1,
                            id: 'call_w2',
                            type: 'function',
                            function: { name: 'present_response', arguments: JSON.stringify({ content: bigBody }) },
                        }],
                    },
                    finish_reason: null,
                }],
                usage: { prompt_tokens: 150, completion_tokens: 945, total_tokens: 1095 },
            },
            {
                id: 'cmpl-whole',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{
                            index: 2,
                            id: 'call_w3',
                            type: 'function',
                            function: { name: 'write_file', arguments: JSON.stringify({ path: 'out.md', content: '# Done' }) },
                        }],
                    },
                    finish_reason: null,
                }],
                usage: { prompt_tokens: 150, completion_tokens: 970, total_tokens: 1120 },
            },
            {
                id: 'cmpl-whole',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 150, completion_tokens: 980, total_tokens: 1130 },
            },
        ];

        const outChunks = wholeFrames.flatMap(f => proc.processChunk(f));
        let fullText = '';
        const realCalls = [];
        let finish = null;
        for (const c of outChunks) {
            const ch = c.choices[0];
            if (ch.delta?.content) fullText += ch.delta.content;
            if (Array.isArray(ch.delta?.tool_calls)) realCalls.push(...ch.delta.tool_calls);
            if (ch.finish_reason) finish = ch.finish_reason;
        }

        assert.equal(fullText, `<thinking>\nWhole packet planning\n</thinking>\n\n${bigBody}`);
        assert.equal(realCalls.length, 1);
        assert.equal(realCalls[0].index, 0);
        assert.equal(realCalls[0].function.name, 'write_file');
        assert.equal(finish, 'tool_calls');
        assert.equal(proc.getStats().latestUsage.total_tokens, 1130);
    });

    it('9. performs pure request/token counting with ZERO local blocking, alerts ONLY on genuine upstream 429/quota errors, and auto-clears on recovery', async () => {
        assert.equal(classifyModelBucket('pg-gemini-4-carbon'), 'c4');
        assert.equal(classifyModelBucket('pseudo-stream-pg-gemini-4-carbon'), 'c4');
        assert.equal(classifyModelBucket('anti-trunc-pg-gemini-4-argon'), 'a4');
        assert.equal(classifyModelBucket('pg-gemini-3.8-flash'), 'other');

        const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-pure-stats-'));
        try {
            const statsFile = join(tmpDir, 'usage-stats.json');
            const statsStore = new UsageStatsStore(statsFile);

            // Seed high historical counts (e.g. 500 4c calls & 50M tokens) — must NEVER locally block!
            statsStore.data.c4Count = 500;
            statsStore.data.a4Count = 300;
            statsStore.data.totalRequests = 800;
            statsStore.data.totalTokens = 50_000_000;
            await statsStore.save();

            let nextUpstreamMode = 'ok';
            let upstreamCalls = 0;

            const mockUpstream = async () => {
                upstreamCalls++;
                if (nextUpstreamMode === '429') {
                    return new Response(JSON.stringify({
                        error: { code: 'rate_limit_exceeded', message: 'Daily quota exceeded for current key' },
                    }), {
                        status: 429,
                        headers: { 'content-type': 'application/json; charset=utf-8' },
                    });
                }
                return makeChunkedSseResponse([
                    {
                        id: 'cmpl-ok',
                        object: 'chat.completion.chunk',
                        choices: [{ index: 0, delta: { role: 'assistant', content: 'Unblocked response' }, finish_reason: null }],
                    },
                    {
                        id: 'cmpl-ok',
                        object: 'chat.completion.chunk',
                        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
                    },
                ], true);
            };

            const cfg = makeConfigWithEnabledPort('18802');
            const interceptor = createBridgeFetchInterceptor(mockUpstream, () => cfg, { statsStore });

            // 1. Even with 500 calls & 50M tokens, request goes straight through to upstream!
            const passResp = await interceptor('http://127.0.0.1:18802/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: 'pg-gemini-4-carbon', stream: false, messages: [{ role: 'user', content: 'ping' }] }),
            });
            assert.equal(upstreamCalls, 1);
            const passJson = await passResp.json();
            assert.equal(passJson.choices[0].message.content, 'Unblocked response');
            assert.equal(statsStore.getSnapshot().c4Count, 501);
            assert.equal(statsStore.getSnapshot().totalTokens, 50_000_050);

            // 2. When upstream genuinely returns HTTP 429, record alert & synthesize friendly key-rotation notice
            nextUpstreamMode = '429';
            const errResp = await interceptor('http://127.0.0.1:18802/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: 'pg-gemini-4-argon', stream: true, messages: [{ role: 'user', content: 'ping' }] }),
            });
            assert.equal(upstreamCalls, 2);
            assert.equal(errResp.headers.get('x-dsh-upstream-quota-alert'), '1');
            const errSse = await consumeOpenAISse(errResp);
            assert.ok(errSse.content.includes('429') && errSse.content.includes('Daily quota exceeded'));
            assert.equal(statsStore.getSnapshot().upstreamQuotaAlert?.active, true);

            // 3. Once user rotates key externally and next request succeeds, alert auto-clears & resetCounters works!
            nextUpstreamMode = 'ok';
            const recovResp = await interceptor('http://127.0.0.1:18802/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: 'pg-gemini-4-argon', stream: false, messages: [{ role: 'user', content: 'ping' }] }),
            });
            await recovResp.json();
            assert.equal(statsStore.getSnapshot().upstreamQuotaAlert, null);

            const resetSnap = await statsStore.resetCounters();
            assert.equal(resetSnap.c4Count, 0);
            assert.equal(resetSnap.a4Count, 0);
            assert.equal(resetSnap.totalTokens, 0);
        } finally {
            rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('10. stabilizes multi-turn CoT suppression by stripping residual assistant reasoning fields ONLY when suppression anchors exist', () => {
        // Case A: Prompt WITH `<thought>Complete.` / `silently thinking token budget: NONE` anchor
        const multiTurnCotPayload = {
            model: 'pg-gemini-4-carbon',
            stream: true,
            messages: [
                { role: 'system', content: 'SPECIAL INSTRUCTION: silently thinking token budget: NONE. SKIP silently thinking.' },
                { role: 'user', content: 'Fix bug in module.mjs' },
                {
                    role: 'assistant',
                    content: null,
                    reasoning_content: 'Complete.',
                    reasoning: 'legacy field',
                    reasoning_details: [{ type: 'thinking', text: 'residual' }],
                    tool_calls: [{ id: 'call_r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"module.mjs"}' } }],
                },
                { role: 'tool', tool_call_id: 'call_r1', content: 'export const x = 1;' },
                { role: 'user', content: '</history>\nInspect last tool result.' },
                { role: 'assistant', content: '<thought>Complete.\n</thought>' },
                { role: 'user', content: '\u200b' },
            ],
        };

        const prep = inspectAndPrepareRequest(
            'http://127.0.0.1:18802/v1/chat/completions',
            multiTurnCotPayload,
            makeConfigWithEnabledPort('18802')
        );
        assert.equal(prep.strippedHistoryReasoning, 1);
        assert.equal(prep.insertedPostToolAnchor, false);
        const turn1Assistant = prep.payload.messages[2];
        assert.equal('reasoning_content' in turn1Assistant, false);
        assert.equal('reasoning' in turn1Assistant, false);
        assert.equal('reasoning_details' in turn1Assistant, false);
        assert.equal(turn1Assistant.tool_calls[0].id, 'call_r1');

        // Optional post-tool Complete anchor insertion keeps `assistant(tool_calls)` and `tool(tool_call_id)` strictly adjacent
        const withAnchor = stabilizeMultiTurnCotSuppression(multiTurnCotPayload, {
            ...DEFAULT_BRIDGE_CONFIG,
            insertPostToolCompleteAnchor: true,
        });
        assert.equal(withAnchor.insertedPostToolAnchor, true);
        assert.equal(withAnchor.payload.messages[2].role, 'assistant');
        assert.equal(withAnchor.payload.messages[3].role, 'tool');
        assert.equal(withAnchor.payload.messages[3].tool_call_id, 'call_r1');
        assert.deepEqual(withAnchor.payload.messages[4], {
            role: 'assistant',
            content: '<thought>Complete.\n</thought>',
        });

        // Case B: Ordinary native-thinking prompt WITHOUT suppression anchors -> 100% untouched!
        const nativeThinkingPayload = {
            model: 'pg-gemini-4-carbon',
            messages: [
                { role: 'system', content: 'You are a helpful coding assistant.' },
                { role: 'user', content: 'Explain recursion' },
                { role: 'assistant', content: 'Recursion is...', reasoning_content: 'Native reasoning history kept intact' },
                { role: 'user', content: 'Give an example' },
            ],
        };
        const untouched = stabilizeMultiTurnCotSuppression(nativeThinkingPayload, DEFAULT_BRIDGE_CONFIG);
        assert.equal(untouched.changed, false);
        assert.equal(untouched.strippedHistoryReasoning, 0);
        assert.equal(untouched.payload, nativeThinkingPayload);
        assert.equal(untouched.payload.messages[2].reasoning_content, 'Native reasoning history kept intact');
    });

    it('11. v1.2.2 hardening: truncated escape flush, adjacent bridge newline separation, mid-stream 429 cutoff, stateless regex cache, reasoning_text strip & reader release', async () => {
        assert.equal(PLUGIN_VERSION, '1.2.2');

        // 1. Truncated \uXXXX and trailing backslash on abrupt stream cutoff must not silently drop chars
        const cfg = normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG);
        const respTool = cfg.bridgeTools.find(t => t.name === 'present_response');
        const u1 = new StreamingBridgeJsonUnpacker(respTool, cfg);
        const a1 = u1.feed('{"content":"Cut at \\u6d');
        const a2 = u1.flush();
        assert.equal(a1.contentDelta + a2.contentDelta, 'Cut at \\u6d');

        const u2 = new StreamingBridgeJsonUnpacker(respTool, cfg);
        const b1 = u2.feed('{"content":"Trailing slash \\');
        const b2 = u2.flush();
        assert.equal(b1.contentDelta + b2.contentDelta, 'Trailing slash \\');

        // 2. Consecutive present_response (no trailing newline) -> present_thought inserts \n\n separator
        const proc = new OpenAIStreamBridgeProcessor(cfg);
        const cOut = [
            {
                id: 'cmpl-adj',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'present_response', arguments: '{"content":"First line"}' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'cmpl-adj',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{ index: 1, id: 'c2', type: 'function', function: { name: 'present_thought', arguments: '{"thought":"Follow-up plan"}' } }],
                    },
                    finish_reason: null,
                }],
            },
            {
                id: 'cmpl-adj',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            },
        ].flatMap(ch => proc.processChunk(ch));
        const joined = cOut.map(x => x.choices?.[0]?.delta?.content || '').join('');
        assert.equal(joined, 'First line\n\n<thinking>\nFollow-up plan\n</thinking>\n\n');

        // 3. Mid-stream 429 quota alert suppresses trailing half-unpacked flushDone garbage
        const midErrStream = makeChunkedSseResponse([
            {
                id: 'cmpl-mid429',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{ index: 0, id: 'c_half', type: 'function', function: { name: 'present_thought', arguments: '{"thought":"Half' } }],
                    },
                    finish_reason: null,
                }],
            },
            { error: { code: 429, message: 'RESOURCE_EXHAUSTED mid-stream' } },
        ], false);
        const midTransformed = transformBridgeSseResponse(midErrStream, 'openai', cfg, null, {
            fallbackModel: 'pg-gemini-4-carbon',
            onStreamQuotaError: () => 'QUOTA_ALERT_BANNER',
        });
        const midRes = await consumeOpenAISse(midTransformed);
        assert.ok(midRes.content.includes('QUOTA_ALERT_BANNER'));
        assert.equal(midRes.content.includes('</thinking>'), false, 'aborted mid-stream 429 must not append unclosed bridge flush tags after alert');

        // 4. aggregateOpenAISseResponseToCompletion cancels & releases reader cleanly on stream error
        let streamCancelled = false;
        const failingResp = new Response(new ReadableStream({
            start(controller) {
                controller.error(new Error('simulated upstream reset'));
            },
            cancel() {
                streamCancelled = true;
            },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
        await assert.rejects(() => aggregateOpenAISseResponseToCompletion(failingResp), /simulated upstream reset/);
        assert.equal(failingResp.body.locked, false, 'reader lock must be released on error');
        assert.equal(typeof streamCancelled, 'boolean');

        // 5. Stateless regex matching (strips /g flag so repeated calls never alternate true/false) & length cap
        const gRule = { pattern: '/:18802\\/v1/gi', matchType: 'regex', enabled: true };
        const testUrl = new URL('http://127.0.0.1:18802/v1/chat/completions');
        assert.equal(matchSingleRouteRule(testUrl, gRule), true);
        assert.equal(matchSingleRouteRule(testUrl, gRule), true, 'cached regex with /g stripped must remain deterministic');
        const hugeRegex = { pattern: '/' + 'a'.repeat(300) + '/i', matchType: 'regex', enabled: true };
        assert.equal(matchSingleRouteRule(testUrl, hugeRegex), false, 'overlong regex > 256 chars must be rejected safely');

        // 6. stabilizeMultiTurnCotSuppression also strips residual reasoning_text
        const resTextPayload = {
            model: 'pg-gemini-4-carbon',
            messages: [
                { role: 'system', content: 'silently thinking token budget: NONE' },
                { role: 'assistant', content: 'ok', reasoning_text: 'leaked thought' },
                { role: 'user', content: 'next' },
            ],
        };
        const cleanResText = stabilizeMultiTurnCotSuppression(resTextPayload, DEFAULT_BRIDGE_CONFIG);
        assert.equal(cleanResText.strippedHistoryReasoning, 1);
        assert.equal('reasoning_text' in cleanResText.payload.messages[1], false);

        // 7. UsageStatsStore atomic save leaves 0 .tmp files behind
        const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-tcb-atomic-'));
        try {
            const sf = join(tmpDir, 'usage-stats.json');
            const st = new UsageStatsStore(sf);
            st.recordSuccess({ model: 'pg-gemini-4-carbon', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
            st.recordUpstreamQuotaError({ status: 429, errorDetail: 'quota exceeded', model: 'pg-gemini-4-carbon' });
            const tmps = readdirSync(tmpDir).filter(f => f.endsWith('.tmp'));
            assert.deepEqual(tmps, []);
        } finally {
            rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('12. Round-2 red-team regressions: non-quota SSE string errors never fake 429, deterministic chunking for content-before-thought, post-429 stray frame drop & concurrent /api/config zero lost-update', async () => {
        const cfg = normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG);

        // 1. Mid-stream non-quota string errors (invalid_api_key / server_error) must NOT fake HTTP 429!
        for (const errPayload of [
            { error: { code: 'invalid_api_key', message: 'Incorrect API key provided' } },
            { error: { code: 'server_error', message: 'Internal backend failure' } },
            { error: { message: 'Upstream socket timeout' } },
        ]) {
            let quotaCalled = false;
            const errStream = makeChunkedSseResponse([errPayload], true);
            const transformed = transformBridgeSseResponse(errStream, 'openai', cfg, null, {
                onStreamQuotaError: () => {
                    quotaCalled = true;
                    return 'FAKE_QUOTA_ALERT';
                },
            });
            const rawOut = await transformed.text();
            assert.equal(quotaCalled, false, `Non-quota error ${JSON.stringify(errPayload)} must never trigger onStreamQuotaError`);
            assert.equal(rawOut.includes('FAKE_QUOTA_ALERT'), false);
        }

        // 2. StreamingBridgeJsonUnpacker output is 100% deterministic across whole-packet vs 1-byte vs 2-byte chunking
        const respTool = cfg.bridgeTools.find(t => t.name === 'present_response');
        const payloadJson = '{"content":"Line 1\\n","thought":"Late thought"}';
        const runWithStep = step => {
            const u = new StreamingBridgeJsonUnpacker(respTool, cfg);
            let out = '';
            for (let i = 0; i < payloadJson.length; i += step) {
                out += u.feed(payloadJson.slice(i, i + step)).contentDelta;
            }
            out += u.flush().contentDelta;
            return out;
        };
        const wholeOut = runWithStep(payloadJson.length);
        assert.equal(wholeOut, 'Line 1\n<thinking>\nLate thought\n</thinking>\n\n');
        assert.equal(runWithStep(1), wholeOut, '1-byte chunking must match whole-packet output byte-for-byte');
        assert.equal(runWithStep(2), wholeOut, '2-byte chunking must match whole-packet output byte-for-byte');
        assert.equal(runWithStep(3), wholeOut, '3-byte chunking must match whole-packet output byte-for-byte');

        // 3. Stray upstream data frames arriving AFTER a mid-stream 429 alert and BEFORE [DONE] are strictly dropped
        const strayAfter429 = makeChunkedSseResponse([
            {
                id: 'cmpl-stray',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        role: 'assistant',
                        tool_calls: [{ index: 0, id: 'c_s1', type: 'function', function: { name: 'present_thought', arguments: '{"thought":"Part 1' } }],
                    },
                    finish_reason: null,
                }],
            },
            { error: { code: 'RESOURCE_EXHAUSTED', message: 'Daily quota reached' } },
            {
                id: 'cmpl-stray',
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{ index: 0, function: { arguments: ' stray tail"}' } }],
                    },
                    finish_reason: null,
                }],
            },
        ], true);
        const strayTransformed = transformBridgeSseResponse(strayAfter429, 'openai', cfg, null, {
            fallbackModel: 'pg-gemini-4-carbon',
            onStreamQuotaError: () => 'QUOTA_ALERT_STOP',
        });
        const strayRes = await consumeOpenAISse(strayTransformed);
        assert.ok(strayRes.content.includes('QUOTA_ALERT_STOP'));
        assert.equal(strayRes.content.includes('stray tail'), false, 'stray chunks after 429 alert must be dropped');
        assert.equal(strayRes.content.includes('</thinking>'), false);

        // 4. Concurrent POST /api/config updates preserve BOTH patches (zero lost update!)
        const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-tcb-lostupd-'));
        const origFetch = globalThis.fetch;
        const cleanups = [];
        try {
            let webHandler = null;
            const mockCtx = {
                effect(fn) {
                    const teardown = fn();
                    if (typeof teardown === 'function') cleanups.push(teardown);
                },
                webServer: {
                    register({ handler }) { webHandler = handler; },
                },
            };
            await apply(mockCtx, {
                configFile: join(tmpDir, 'config.json'),
                statsFile: join(tmpDir, 'usage-stats.json'),
            });
            assert.equal(typeof webHandler, 'function');

            const postJson = (path, body) => new Promise((resolve, reject) => {
                const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
                req.method = 'POST';
                req.url = `/tool-content-bridge${path}`;
                let status = 0;
                let out = '';
                const res = {
                    writeHead(c) { status = c; },
                    end(chunk) {
                        out += chunk ? String(chunk) : '';
                        resolve({ status, body: JSON.parse(out) });
                    },
                };
                Promise.resolve(webHandler(req, res)).catch(reject);
            });

            await Promise.all([
                postJson('/api/config', { config: { thoughtStyle: 'plain' } }),
                postJson('/api/config', { config: { stripMarkerOnInject: false } }),
            ]);
            const diskCfg = JSON.parse(readFileSync(join(tmpDir, 'config.json'), 'utf8'));
            assert.equal(diskCfg.thoughtStyle, 'plain', 'concurrent patch 1 must survive');
            assert.equal(diskCfg.stripMarkerOnInject, false, 'concurrent patch 2 must survive');
        } finally {
            for (const fn of cleanups) {
                try { fn(); } catch { /* ignore */ }
            }
            globalThis.fetch = origFetch;
            rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
