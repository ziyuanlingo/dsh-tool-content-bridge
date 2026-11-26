import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_BRIDGE_CONFIG,
    StreamingBridgeJsonUnpacker,
    OpenAIStreamBridgeProcessor,
    GeminiStreamBridgeProcessor,
    createBridgeFetchInterceptor,
    createSseEventParser,
    inspectAndPrepareRequest,
    mergeBridgeToolsIntoPayload,
    normalizeBridgeConfig,
    runBridgeSimulation,
    unpackGeminiResponse,
    unpackOpenAICompletion,
} from '../index.mjs';

function makeChunkedSseResponse(events, sendDone = true, byteStep = 7) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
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

describe('dsh-tool-content-bridge core test suite', () => {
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

        // Deliberately slice every 3 chars so \, n, ", \u6d4b, and surrogate pairs are split across SSE chunks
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
                model: 'gemini-2.5-pro',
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

        // Also verify truncated stream auto-closes open custom XML thought tag cleanly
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

    it('2. preserves ordinary workbench tools (write_file, bash) 100% intact with zero content pollution', async () => {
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
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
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
                model: 'gemini-2.5-pro',
                stream: true,
                messages: [{ role: 'user', content: 'write src/index.js' }],
            }),
        });

        const out = await consumeOpenAISse(resp);
        assert.equal(out.content, '', 'ordinary tool call must produce zero content text');
        assert.equal(out.finishReason, 'tool_calls');
        assert.equal(out.toolCalls.length, 1);
        assert.equal(out.toolCalls[0].index, 0);
        assert.equal(out.toolCalls[0].function.name, 'write_file');
        assert.deepEqual(JSON.parse(out.toolCalls[0].function.arguments), {
            path: 'src/index.js',
            content: 'export default 42;\n',
        });

        // Non-streaming ordinary tool check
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
                finish_reason: 'tool_calls',
            }],
        };
        const { completion, stats } = unpackOpenAICompletion(nonStreamInput);
        assert.equal(completion, nonStreamInput);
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
        assert.equal(finalReason, 'tool_calls', 'mixed turn with real tools must retain finish_reason: tool_calls');
        assert.equal(keptCalls.length, 2);
        assert.equal(keptCalls[0].index, 0, 'write_file at upstream index 1 must re-index to 0');
        assert.equal(keptCalls[0].function.name, 'write_file');
        assert.equal(keptCalls[1].index, 1, 'bash at upstream index 2 must re-index to 1');
        assert.equal(keptCalls[1].function.name, 'bash');
    });

    it('4. supports Gemini native protocol unpacking (args, partialArgs, thoughtSignature migration) and non-destructive tools merging + marker stripping', async () => {
        // 4a. Request-side marker scan + non-destructive Gemini functionDeclarations merge via Request object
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
            normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG)
        );
        assert.equal(prep.protocol, 'gemini');
        assert.equal(prep.activeInject, true);
        assert.equal(prep.reason, 'marker-on');
        assert.ok(!prep.payload.systemInstruction.parts[0].text.includes('DSH_TOOL_BRIDGE:ON'));
        assert.deepEqual(
            prep.payload.tools[0].functionDeclarations.map(d => d.name),
            ['write_file', 'present_thought', 'present_response']
        );

        // Also check mergeBridgeToolsIntoPayload deduplicates existing tool names
        const dedupMerge = mergeBridgeToolsIntoPayload(prep.payload, 'gemini', normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG));
        assert.deepEqual(dedupMerge.injectedTools, []);

        // 4b. Gemini same-turn mixed response + thoughtSignature migration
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

        // 4c. Gemini Vertex partialArgs streaming + pure bridge finishReason -> STOP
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

    it('5. passes all 4 built-in sandbox simulation presets end-to-end (including Request instance & reasoning_content style)', async () => {
        const resA = await runBridgeSimulation({ presetId: 'pure_bridge' });
        assert.equal(resA.finalFinishReason, 'stop');
        assert.equal(resA.preservedToolCalls.length, 0);
        assert.equal(resA.markerStrippedCleanly, true);
        assert.ok(resA.assembledContent.includes('<thinking>') && resA.assembledContent.includes('选择性工具桥接已就绪 ✨！'));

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
    });
});
