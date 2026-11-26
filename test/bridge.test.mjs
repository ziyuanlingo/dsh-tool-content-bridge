import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    DEFAULT_BRIDGE_CONFIG,
    PgQuotaLedger,
    StreamingBridgeJsonUnpacker,
    OpenAIStreamBridgeProcessor,
    GeminiStreamBridgeProcessor,
    classifyPgModelBucket,
    createBridgeFetchInterceptor,
    createSseEventParser,
    inspectAndPrepareRequest,
    mergeBridgeToolsIntoPayload,
    migrateLegacyDiskConfig,
    normalizeBridgeConfig,
    readPgRelayCredentials,
    runBridgeSimulation,
    unpackGeminiResponse,
    unpackOpenAICompletion,
    writePgRelayCredentials,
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

describe('dsh-tool-content-bridge v1.1.0 test suite', () => {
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

        const bridgedFetch = createBridgeFetchInterceptor(mockFetch, () => normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG));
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

    it('2. preserves ordinary workbench tools (write_file, bash) 100% intact and normalizes PG finish_reason "stop" -> "tool_calls"', async () => {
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
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], // PG quirk: emits "stop" after tool_calls
            },
        ];

        const bridgedFetch = createBridgeFetchInterceptor(
            async () => makeChunkedSseResponse(sseChunks, true),
            () => normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG)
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
        assert.equal(out.finishReason, 'tool_calls', 'PG finish_reason "stop" must normalize to "tool_calls"');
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

    it('3. selectively strips present_thought into content while re-indexing write_file & bash to contiguous indices in same-turn mixed calls', async () => {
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

    it('4. supports Gemini native protocol unpacking (args, partialArgs, thoughtSignature migration) and smart-mode marker merging', async () => {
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

        const prep = inspectAndPrepareRequest(
            'https://neutral-gateway.example.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
            geminiPayload,
            normalizeBridgeConfig({ ...DEFAULT_BRIDGE_CONFIG, mode: 'smart' })
        );
        assert.equal(prep.protocol, 'gemini');
        assert.equal(prep.activeInject, true);
        assert.equal(prep.reason, 'marker-on');
        assert.ok(!prep.payload.systemInstruction.parts[0].text.includes('DSH_TOOL_BRIDGE:ON'));
        assert.deepEqual(
            prep.payload.tools[0].functionDeclarations.map(d => d.name),
            ['write_file', 'present_thought', 'present_response']
        );

        const dedupMerge = mergeBridgeToolsIntoPayload(prep.payload, 'gemini', normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG));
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
        assert.ok(resA.assembledContent.includes('<thinking>') && resA.assembledContent.includes('选择性工具桥接已就绪'));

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
        assert.ok(resC.assembledReasoning.includes('第 1 步：确认目录结构'));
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
        assert.ok(resE.assembledContent.includes('135 秒长思考') && resE.assembledContent.includes('summary.json'));
        assert.equal(resE.preservedToolCalls.length, 1);
        assert.equal(resE.preservedToolCalls[0].function.name, 'write_file');
        assert.equal(resE.auditEvent.tokensUsed, 319);
    });

    it('6. enforces strict pg_only physical isolation: 100% zero-touch bypass on non-PG channels even with <!-- DSH_TOOL_BRIDGE:ON -->', async () => {
        // Legacy v1.0.0 config without schemaVersion migrates to pg_only automatically
        const migrated = migrateLegacyDiskConfig({ mode: 'smart', urlPatterns: ['pg-bridge', 'aistudio', ':18802', ':8318'] });
        assert.equal(migrated.mode, 'pg_only');
        assert.ok(!migrated.urlPatterns.includes('aistudio'));
        assert.ok(migrated.urlPatterns.includes('pg-cloud.dsh.internal'));

        const nonPgUrls = [
            'https://vertex-direct.dsh.internal/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse',
            'http://127.0.0.1:8317/v1/chat/completions',
            'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
            'https://aiplatform.googleapis.com/v1/projects/demo/locations/global/publishers/google/models/gemini-4-neon:streamGenerateContent',
            'http://127.0.0.1:4781/v1/chat/completions',
            'https://api.deepseek.com/v1/chat/completions',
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

        for (const url of nonPgUrls) {
            const req = new Request(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    model: 'gemini-4-argon',
                    stream: false,
                    messages: [{ role: 'system', content: '<!-- DSH_TOOL_BRIDGE:ON -->\nOrdinary Vertex route' }],
                }),
            });
            const res = await interceptor(req);
            assert.equal(capturedInput, req, `Must forward exact Request object untouched for ${url}`);
            assert.equal(req.bodyUsed, false, `Must NOT read Request body on non-PG channel ${url}`);
            assert.equal(res, upstreamRawResp, `Must NOT wrap Response stream on non-PG channel ${url}`);
        }
        assert.equal(auditCount, 0);
    });

    it('7. upgrades stream:false -> upstream stream:true with SSE keepalives on pg-cloud to defeat 124s timeout and aggregates back to JSON', async () => {
        const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-pg-bridge-up-'));
        try {
            const keyFile = join(tmpDir, 'pg-relay-key.txt');
            const ledgerFile = join(tmpDir, 'quota-ledger.json');
            await writePgRelayCredentials(keyFile, {
                rawText: 'https://pg-relay-node.example.com\nsk-pg-demoKeyForKeepaliveTest1234',
            });
            const ledger = new PgQuotaLedger(ledgerFile);

            let capturedUrl = '';
            let capturedHeaders = null;
            let capturedBody = null;

            const mockPgUpstream = async (inp, init) => {
                capturedUrl = String(inp);
                capturedHeaders = new Headers(init.headers);
                capturedBody = JSON.parse(init.body);

                const pseudoStreamChunks = [
                    // 1s pseudo-stream empty delta heartbeats while waiting >124s
                    { id: 'cmpl-124s', object: 'chat.completion.chunk', model: '假流式-pg-gemini-4-carbon', choices: [{ index: 0, delta: {}, finish_reason: null }] },
                    { id: 'cmpl-124s', object: 'chat.completion.chunk', model: '假流式-pg-gemini-4-carbon', choices: [{ index: 0, delta: {}, finish_reason: null }] },
                    {
                        id: 'cmpl-124s',
                        object: 'chat.completion.chunk',
                        model: '假流式-pg-gemini-4-carbon',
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
                        model: '假流式-pg-gemini-4-carbon',
                        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 200, completion_tokens: 55, total_tokens: 255 },
                    },
                ];
                return makeChunkedSseResponse(pseudoStreamChunks, true, 19, true);
            };

            const cfg = normalizeBridgeConfig({ ...DEFAULT_BRIDGE_CONFIG, keyFilePath: keyFile });
            const interceptor = createBridgeFetchInterceptor(mockPgUpstream, () => cfg, {
                ledger,
                keyFilePath: keyFile,
            });

            const resp = await interceptor('https://pg-cloud.dsh.internal/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    model: '假流式-pg-gemini-4-carbon',
                    stream: false, // Downstream caller asks for non-streaming JSON!
                    messages: [{ role: 'user', content: 'run long database form fill' }],
                }),
            });

            assert.equal(capturedUrl, 'https://pg-relay-node.example.com/v1/chat/completions');
            assert.equal(capturedHeaders.get('authorization'), 'Bearer sk-pg-demoKeyForKeepaliveTest1234');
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

            const acct = ledger.getOrCreateEntry(readPgRelayCredentials(keyFile));
            assert.equal(acct.c4Count, 1);
            assert.equal(acct.totalTokens, 255, 'Cumulative per-chunk usage must overwrite, never double-count');
        } finally {
            rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('8. unpacks PG whole-packet large JSON tool calls cleanly without double-counting cumulative chunk usage', () => {
        const proc = new OpenAIStreamBridgeProcessor(normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG));
        const bigBody = 'Paragraph-'.repeat(400) + 'End';

        // Real PG frame sequence: one complete tool per chunk + cumulative usage on every chunk + finish_reason: "stop"
        const pgWholeFrames = [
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

        const outChunks = pgWholeFrames.flatMap(f => proc.processChunk(f));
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
        assert.equal(proc.getStats().latestUsage.total_tokens, 1130, 'Must retain final 1130 instead of summing intermediate chunks');
    });

    it('9. tracks daily 4c:150 / 4a:150 / 20M-token quotas per SHA-256 key fingerprint, triggers exhaustion notices, and hot-switches keys without restart', async () => {
        assert.equal(classifyPgModelBucket('pg-gemini-4-carbon'), 'c4');
        assert.equal(classifyPgModelBucket('假流式-pg-gemini-4-carbon'), 'c4');
        assert.equal(classifyPgModelBucket('抗截断-pg-gemini-4-argon'), 'a4');
        assert.equal(classifyPgModelBucket('pg-gemini-3.8-flash'), 'other');

        const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-pg-quota-'));
        try {
            const keyFile = join(tmpDir, 'pg-relay-key.txt');
            const ledgerFile = join(tmpDir, 'quota-ledger.json');
            await writePgRelayCredentials(keyFile, {
                rawText: 'https://pg-relay-node.example.com\nsk-pg-accountOneAlphaKey111111',
            });
            const ledger = new PgQuotaLedger(ledgerFile);
            let upstreamCalls = 0;

            const mockUpstream = async () => {
                upstreamCalls++;
                return makeChunkedSseResponse([
                    {
                        id: 'cmpl-q',
                        object: 'chat.completion.chunk',
                        choices: [{ index: 0, delta: { role: 'assistant', content: 'Fresh account reply' }, finish_reason: null }],
                    },
                    {
                        id: 'cmpl-q',
                        object: 'chat.completion.chunk',
                        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
                    },
                ], true);
            };

            const cfg = normalizeBridgeConfig({ ...DEFAULT_BRIDGE_CONFIG, keyFilePath: keyFile });
            const interceptor = createBridgeFetchInterceptor(mockUpstream, () => cfg, {
                ledger,
                keyFilePath: keyFile,
            });

            // Reach 150 on 4c -> account exhausted even though 4a is 0
            const acct1 = readPgRelayCredentials(keyFile);
            await ledger.adjustEntry(acct1, { c4Count: 150, a4Count: 0, totalTokens: 500_000 });

            const blocked1 = await interceptor('https://pg-cloud.dsh.internal/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: 'pg-gemini-4-argon', stream: true, messages: [{ role: 'user', content: 'ping' }] }),
            });
            assert.equal(blocked1.headers.get('x-dsh-pg-quota-exhausted'), '1');
            const notice1 = await consumeOpenAISse(blocked1);
            assert.equal(upstreamCalls, 0, 'Exhausted account must be short-circuited before upstream');
            assert.ok(notice1.content.includes('150 / 150'));

            // Reach 20,000,000 tokens -> exhausted as well
            await ledger.adjustEntry(acct1, { c4Count: 10, a4Count: 10, totalTokens: 20_000_000 });
            const blocked2 = await interceptor('https://pg-cloud.dsh.internal/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: 'pg-gemini-4-argon', stream: false, messages: [{ role: 'user', content: 'ping' }] }),
            });
            const notice2 = await blocked2.json();
            assert.equal(upstreamCalls, 0);
            assert.ok(notice2.choices[0].message.content.includes('20.00M'));

            // Hot-switch key file to Account Two without recreating interceptor -> immediately switches ledger & succeeds!
            await writePgRelayCredentials(keyFile, {
                rawText: 'https://pg-relay-node.example.com\nsk-pg-accountTwoBetaKey222222',
            });
            const acct2 = readPgRelayCredentials(keyFile);
            assert.notEqual(acct2.keyFingerprint, acct1.keyFingerprint);

            const okResp = await interceptor('https://pg-cloud.dsh.internal/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: 'pg-gemini-4-argon', stream: false, messages: [{ role: 'user', content: 'ping' }] }),
            });
            assert.equal(upstreamCalls, 1);
            const okJson = await okResp.json();
            assert.equal(okJson.choices[0].message.content, 'Fresh account reply');
            assert.equal(ledger.getOrCreateEntry(acct2).a4Count, 1);
            assert.equal(ledger.getOrCreateEntry(acct2).totalTokens, 30);
            assert.equal(ledger.getOrCreateEntry(acct1).totalTokens, 20_000_000);
        } finally {
            rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
