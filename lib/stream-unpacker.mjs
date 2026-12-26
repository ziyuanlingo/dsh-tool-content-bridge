/**
 * Selective Tool-to-Content Bridge & Anti-124s Stream Keepalive Engine (`lib/stream-unpacker.mjs`)
 *
 * Provides:
 * - Global plugin toggle (`enabled: boolean`) + flexible `routeRules` matching (100% zero-touch bypass on unmatched ordinary channels)
 * - Zero-buffering incremental & whole-packet JSON string unpacking for whitelisted bridge tools
 *   (`present_thought`, `present_response`, `output_story`, `izumi_content`, etc.)
 * - 100% preservation of real workbench tools (`write_file`, `edit_file`, `read_file`, `bash`, `pwsh`, ...)
 * - Automatic upstream `stream: true` upgrade + SSE-to-JSON aggregation so `stream: false` callers
 *   are completely immune to Cloudflare 124-second gateway timeouts!
 */

import {
    DEFAULT_ROUTE_RULES,
    UPSTREAM_QUOTA_NOTICE_HEADLINE,
    isUpstreamQuotaExhaustedError,
    matchSingleRouteRule,
    normalizeRouteRules,
    readPgRelayCredentials,
    resolveCustomRouteDecision,
} from './pg-relay.mjs';

export const BRIDGE_CONFIG_SCHEMA_VERSION = 3;

export const BRIDGE_MARKER_ON_REGEX = /<!--\s*DSH_TOOL_BRIDGE\s*:\s*ON\s*-->/gi;
export const BRIDGE_MARKER_OFF_REGEX = /<!--\s*DSH_TOOL_BRIDGE\s*:\s*OFF\s*-->/gi;

export const DEFAULT_BRIDGE_TOOLS = Object.freeze([
    {
        name: 'present_thought',
        enabled: true,
        inject: true,
        kind: 'thought_only',
        description: 'Present structured step-by-step reasoning or planning notes into the conversation view before or alongside actions.',
        thoughtFields: ['thought', 'thinking'],
        contentFields: [],
    },
    {
        name: 'present_response',
        enabled: true,
        inject: true,
        kind: 'thought_and_content',
        description: 'Deliver the user-facing response content (and optional reasoning notes) cleanly into the conversation view.',
        thoughtFields: ['thought', 'thinking'],
        contentFields: ['content', 'text', 'response'],
    },
    {
        name: 'output_story',
        enabled: true,
        inject: false,
        kind: 'thought_and_content',
        description: 'Compatible story/reply transport tool that delivers optional reasoning and main narrative text.',
        thoughtFields: ['thought', 'thinking'],
        contentFields: ['content', 'text', 'story'],
    },
    {
        name: 'izumi_content',
        enabled: true,
        inject: false,
        kind: 'thought_and_content',
        description: 'Compatible streaming content transport tool.',
        thoughtFields: ['thought', 'thinking'],
        contentFields: ['content', 'text'],
    },
]);

export const DEFAULT_BRIDGE_CONFIG = Object.freeze({
    schemaVersion: BRIDGE_CONFIG_SCHEMA_VERSION,
    enabled: true,
    injectBridgeTools: true,
    forceUpstreamStream: true,
    includeStreamUsage: true,
    friendlyChatNoticeOnQuotaError: true,
    stabilizeMultiTurnCot: true,
    insertPostToolCompleteAnchor: false,
    thoughtStyle: 'thinking_tag', // 'thinking_tag' | 'details' | 'reasoning_content' | 'custom_tag' | 'plain'
    customThoughtTag: 'thinking',
    stripMarkerOnInject: true,
    routeRules: DEFAULT_ROUTE_RULES.map(r => ({ ...r })),
    bridgeTools: DEFAULT_BRIDGE_TOOLS.map(t => ({
        ...t,
        thoughtFields: [...t.thoughtFields],
        contentFields: [...t.contentFields],
    })),
});

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Migrate legacy v1.0 / v1.1 disk configs (`schemaVersion < 3`, `mode` + `urlPatterns` + `keyFilePath`)
 * cleanly into v1.2.0 `enabled` + `routeRules` without hardcoding private domains in plugin source.
 */
export function migrateLegacyDiskConfig(loadedRaw = {}) {
    if (!isPlainObject(loadedRaw)) return normalizeBridgeConfig(DEFAULT_BRIDGE_CONFIG);
    if (Number(loadedRaw.schemaVersion) >= BRIDGE_CONFIG_SCHEMA_VERSION && Array.isArray(loadedRaw.routeRules)) {
        return normalizeBridgeConfig(loadedRaw);
    }

    const enabled = loadedRaw.enabled !== undefined
        ? Boolean(loadedRaw.enabled)
        : (loadedRaw.mode !== 'off');
    const injectBridgeTools = loadedRaw.injectBridgeTools !== undefined
        ? Boolean(loadedRaw.injectBridgeTools)
        : (loadedRaw.mode !== 'unpack_only');

    const legacyKeyFile = typeof loadedRaw.keyFilePath === 'string' ? loadedRaw.keyFilePath.trim() : '';
    const migratedRules = [];

    // 1. Primary DSH internal relay virtual host rule (hot-reads legacy keyFilePath if present)
    migratedRules.push({
        id: 'dsh-virtual-relay',
        name: legacyKeyFile
            ? '☁️ DSH Virtual Relay Route (Hot-Read Key File)'
            : '☁️ DSH Virtual Relay Route',
        pattern: 'pg-cloud.dsh.internal',
        matchType: 'host',
        enabled: true,
        forceUpstreamStream: loadedRaw.forceUpstreamStream !== false,
        rewriteBaseUrl: '',
        keyFilePath: legacyKeyFile,
    });

    // 2. If legacy keyFilePath points to a valid relay file, add its direct host rule enabled as well
    if (legacyKeyFile) {
        const relay = readPgRelayCredentials(legacyKeyFile);
        if (relay.valid && relay.hostname && relay.hostname !== 'pg-cloud.dsh.internal') {
            migratedRules.push({
                id: 'relay-direct-host',
                name: `🌐 Direct Relay Host (${relay.hostname})`,
                pattern: relay.hostname,
                matchType: 'host',
                enabled: true,
                forceUpstreamStream: loadedRaw.forceUpstreamStream !== false,
                rewriteBaseUrl: '',
                keyFilePath: '',
            });
        }
    }

    // 3. Example local proxy (:18802) and custom relay host disabled by default
    migratedRules.push({
        id: 'local-proxy-18802',
        name: '🔌 Local Proxy Port Example (:18802)',
        pattern: '18802',
        matchType: 'port',
        enabled: false,
        forceUpstreamStream: true,
        rewriteBaseUrl: '',
        keyFilePath: '',
    });
    migratedRules.push({
        id: 'custom-relay-example',
        name: '🌐 Custom Relay Example (https://your-relay.example.com)',
        pattern: 'your-relay.example.com',
        matchType: 'host',
        enabled: false,
        forceUpstreamStream: true,
        rewriteBaseUrl: 'https://your-relay.example.com',
        keyFilePath: '',
    });

    return normalizeBridgeConfig({
        ...loadedRaw,
        schemaVersion: BRIDGE_CONFIG_SCHEMA_VERSION,
        enabled,
        injectBridgeTools,
        routeRules: Array.isArray(loadedRaw.routeRules) ? loadedRaw.routeRules : migratedRules,
    });
}

export function normalizeBridgeConfig(raw = {}) {
    const src = isPlainObject(raw) ? raw : {};
    const validStyles = new Set(['thinking_tag', 'details', 'reasoning_content', 'custom_tag', 'plain']);

    const enabled = src.enabled !== undefined
        ? Boolean(src.enabled)
        : (src.mode ? src.mode !== 'off' : true);
    const injectBridgeTools = src.injectBridgeTools !== undefined
        ? Boolean(src.injectBridgeTools)
        : (src.mode ? src.mode !== 'unpack_only' : true);
    const forceUpstreamStream = src.forceUpstreamStream !== false;
    const includeStreamUsage = src.includeStreamUsage !== false;
    const friendlyChatNoticeOnQuotaError = src.friendlyChatNoticeOnQuotaError !== false;
    const stabilizeMultiTurnCot = src.stabilizeMultiTurnCot !== false;
    const insertPostToolCompleteAnchor = Boolean(src.insertPostToolCompleteAnchor);

    const thoughtStyle = validStyles.has(src.thoughtStyle)
        ? src.thoughtStyle
        : DEFAULT_BRIDGE_CONFIG.thoughtStyle;

    let customThoughtTag = String(src.customThoughtTag ?? DEFAULT_BRIDGE_CONFIG.customThoughtTag)
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '');
    if (!customThoughtTag) customThoughtTag = 'thinking';

    const stripMarkerOnInject = src.stripMarkerOnInject !== false;
    const fallbackKeyFile = typeof src.keyFilePath === 'string' ? src.keyFilePath.trim() : '';
    const routeRules = normalizeRouteRules(src.routeRules, fallbackKeyFile);

    let bridgeTools;
    if (Array.isArray(src.bridgeTools) && src.bridgeTools.length > 0) {
        const seen = new Set();
        bridgeTools = [];
        for (const item of src.bridgeTools) {
            const name = String(item?.name ?? '').trim().replace(/[^a-zA-Z0-9_.-]/g, '');
            if (!name || seen.has(name)) continue;
            seen.add(name);
            const kind = item.kind === 'thought_only' ? 'thought_only' : 'thought_and_content';
            const defaultMatch = DEFAULT_BRIDGE_TOOLS.find(d => d.name === name);
            const thoughtFields = Array.isArray(item.thoughtFields) && item.thoughtFields.length
                ? item.thoughtFields.map(f => String(f).trim()).filter(Boolean)
                : (defaultMatch ? [...defaultMatch.thoughtFields] : ['thought', 'thinking']);
            const contentFields = kind === 'thought_only'
                ? []
                : (Array.isArray(item.contentFields) && item.contentFields.length
                    ? item.contentFields.map(f => String(f).trim()).filter(Boolean)
                    : (defaultMatch ? [...defaultMatch.contentFields] : ['content', 'text']));
            bridgeTools.push({
                name,
                enabled: item.enabled !== false,
                inject: Boolean(item.inject),
                kind,
                description: String(item.description ?? defaultMatch?.description ?? `Selective bridge tool ${name}`).trim(),
                thoughtFields,
                contentFields,
            });
        }
    } else {
        bridgeTools = DEFAULT_BRIDGE_TOOLS.map(t => ({
            ...t,
            thoughtFields: [...t.thoughtFields],
            contentFields: [...t.contentFields],
        }));
    }

    return {
        schemaVersion: BRIDGE_CONFIG_SCHEMA_VERSION,
        enabled,
        injectBridgeTools,
        forceUpstreamStream,
        includeStreamUsage,
        friendlyChatNoticeOnQuotaError,
        stabilizeMultiTurnCot,
        insertPostToolCompleteAnchor,
        thoughtStyle,
        customThoughtTag,
        stripMarkerOnInject,
        routeRules,
        bridgeTools,
    };
}

export function getEnabledBridgeToolMap(config) {
    const map = new Map();
    for (const tool of config?.bridgeTools ?? DEFAULT_BRIDGE_TOOLS) {
        if (tool?.enabled !== false && tool?.name) {
            map.set(tool.name, tool);
        }
    }
    return map;
}

/**
 * Resolve wrapper prefix/suffix and target channel for thought segments.
 */
export function resolveThoughtEnvelope(config) {
    const style = config?.thoughtStyle ?? 'thinking_tag';
    if (style === 'reasoning_content') {
        return { channel: 'reasoning', open: '', close: '' };
    }
    if (style === 'details') {
        return {
            channel: 'content',
            open: '<details class="dsh-bridge-thought"><summary>💭 Reasoning</summary>\n\n',
            close: '\n\n</details>\n\n',
        };
    }
    if (style === 'plain') {
        return {
            channel: 'content',
            open: '',
            close: '\n\n',
        };
    }
    const tag = style === 'custom_tag'
        ? (String(config?.customThoughtTag || 'thinking').replace(/[^a-zA-Z0-9_-]/g, '') || 'thinking')
        : 'thinking';
    return {
        channel: 'content',
        open: `<${tag}>\n`,
        close: `\n</${tag}>\n\n`,
    };
}

/**
 * Format a complete non-streaming thought + content pair according to config.
 */
export function formatUnpackedPair(thoughtText, contentText, config) {
    const env = resolveThoughtEnvelope(config);
    const hasThought = typeof thoughtText === 'string' && thoughtText.length > 0;
    const cleanContent = typeof contentText === 'string' ? contentText : '';

    if (!hasThought) {
        return { content: cleanContent, reasoning: '' };
    }
    if (env.channel === 'reasoning') {
        return { content: cleanContent, reasoning: thoughtText };
    }
    return {
        content: `${env.open}${thoughtText}${env.close}${cleanContent}`,
        reasoning: '',
    };
}

/**
 * Incremental JSON object string field unpacker.
 * Works identically whether SSE delivers 1-byte fragments OR upstream delivers whole-tool JSON strings at once!
 */
export class StreamingBridgeJsonUnpacker {
    constructor(toolRule, config = DEFAULT_BRIDGE_CONFIG) {
        this.toolRule = toolRule;
        this.thoughtFieldSet = new Set(toolRule?.thoughtFields ?? ['thought', 'thinking']);
        this.contentFieldSet = toolRule?.kind === 'thought_only'
            ? new Set()
            : new Set(toolRule?.contentFields ?? ['content', 'text']);
        this.envelope = resolveThoughtEnvelope(config);

        this.stack = [];
        this.rootStarted = false;
        this.complete = false;
        this.mode = 'normal';
        this.stringRole = 'ignore';
        this.currentKey = '';
        this.escape = false;
        this.unicodeHex = null;
        this.highSurrogate = '';
        this.token = '';

        this.thoughtOpened = false;
        this.thoughtClosed = false;
        this.emittedContentChars = 0;
        this.emittedThoughtChars = 0;
        this.lastContentEndedWithNewline = true;
        this.rawPreview = '';
        this.flushed = false;
    }

    _appendOut(target, text, bucket) {
        if (!text) return;
        if (target === 'thought') {
            this.emittedThoughtChars += text.length;
            if (this.envelope.channel === 'reasoning') {
                bucket.reasoningDelta += text;
            } else {
                if (!this.thoughtOpened) {
                    if (this.emittedContentChars > 0 && !this.lastContentEndedWithNewline) {
                        bucket.contentDelta += '\n\n';
                    }
                    bucket.contentDelta += this.envelope.open;
                    this.thoughtOpened = true;
                    this.thoughtClosed = false;
                }
                bucket.contentDelta += text;
                this.lastContentEndedWithNewline = text.endsWith('\n');
            }
        } else if (target === 'content') {
            if (this.thoughtOpened && !this.thoughtClosed && this.envelope.channel === 'content') {
                bucket.contentDelta += this.envelope.close;
                this.thoughtClosed = true;
            }
            this.emittedContentChars += text.length;
            bucket.contentDelta += text;
            this.lastContentEndedWithNewline = text.endsWith('\n');
        }
    }

    _emitDecodedChar(ch, bucket) {
        if (this.stringRole === 'key') {
            if (this.currentKey.length < 128) {
                this.currentKey += ch;
            }
            return;
        }
        if (this.stringRole !== 'thought' && this.stringRole !== 'content') {
            return;
        }
        const code = ch.charCodeAt(0);
        if (this.highSurrogate) {
            const high = this.highSurrogate;
            this.highSurrogate = '';
            if (code >= 0xdc00 && code <= 0xdfff) {
                this._appendOut(this.stringRole, high + ch, bucket);
                return;
            }
            this._appendOut(this.stringRole, high, bucket);
        }
        if (code >= 0xd800 && code <= 0xdbff) {
            this.highSurrogate = ch;
            return;
        }
        this._appendOut(this.stringRole, ch, bucket);
    }

    _flushPendingSurrogate(bucket) {
        if (this.highSurrogate) {
            const leftover = this.highSurrogate;
            this.highSurrogate = '';
            if (this.stringRole === 'thought' || this.stringRole === 'content') {
                this._appendOut(this.stringRole, leftover, bucket);
            }
        }
    }

    _closeCurrentString(bucket) {
        this._flushPendingSurrogate(bucket);
        if (this.stringRole === 'thought' && this.thoughtOpened && !this.thoughtClosed && this.envelope.channel === 'content') {
            bucket.contentDelta += this.envelope.close;
            this.lastContentEndedWithNewline = this.envelope.close.endsWith('\n');
            this.thoughtClosed = true;
        }
        this.stringRole = 'ignore';
    }

    _valueDone() {
        const top = this.stack[this.stack.length - 1];
        if (top) {
            top.state = 'commaOrEnd';
        } else {
            this.complete = true;
        }
    }

    _startValue(ch) {
        const top = this.stack[this.stack.length - 1];
        const isTopLevelField = this.stack.length === 1 && top?.type === '{';
        const fieldName = isTopLevelField ? top.key : '';

        if (ch === '"') {
            this.mode = 'string';
            this.escape = false;
            this.unicodeHex = null;
            if (isTopLevelField && this.thoughtFieldSet.has(fieldName)) {
                this.stringRole = 'thought';
                if (this.thoughtClosed) {
                    this.thoughtOpened = false;
                    this.thoughtClosed = false;
                }
            } else if (isTopLevelField && this.contentFieldSet.has(fieldName)) {
                this.stringRole = 'content';
            } else {
                this.stringRole = 'ignore';
            }
            return true;
        }
        if (ch === '{' || ch === '[') {
            if (this.stack.length < 64) {
                this.stack.push({
                    type: ch,
                    state: ch === '{' ? 'keyOrEnd' : 'valueOrEnd',
                    key: '',
                });
            }
            return true;
        }
        if (ch === 't' || ch === 'f' || ch === 'n') {
            this.mode = 'literal';
            this.token = ch;
            return true;
        }
        if (ch === '-' || (ch >= '0' && ch <= '9')) {
            this.mode = 'number';
            this.token = ch;
            return true;
        }
        return false;
    }

    feed(chunkText) {
        const bucket = { contentDelta: '', reasoningDelta: '' };
        if (typeof chunkText !== 'string' || chunkText.length === 0) {
            return bucket;
        }
        if (this.rawPreview.length < 256) {
            this.rawPreview += chunkText.slice(0, 256 - this.rawPreview.length);
        }

        for (let i = 0; i < chunkText.length; i++) {
            const ch = chunkText[i];

            if (this.mode === 'string') {
                if (this.unicodeHex !== null) {
                    if (/^[0-9a-fA-F]$/.test(ch)) {
                        this.unicodeHex += ch;
                        if (this.unicodeHex.length === 4) {
                            const codePoint = parseInt(this.unicodeHex, 16);
                            this.unicodeHex = null;
                            this._emitDecodedChar(String.fromCharCode(codePoint), bucket);
                        }
                    } else {
                        const broken = '\\u' + this.unicodeHex;
                        this.unicodeHex = null;
                        for (const bc of broken) this._emitDecodedChar(bc, bucket);
                        i--;
                    }
                    continue;
                }

                if (this.escape) {
                    this.escape = false;
                    if (ch === 'u') {
                        this.unicodeHex = '';
                    } else {
                        const ESC_MAP = {
                            '"': '"',
                            '\\': '\\',
                            '/': '/',
                            b: '\b',
                            f: '\f',
                            n: '\n',
                            r: '\r',
                            t: '\t',
                        };
                        this._emitDecodedChar(Object.hasOwn(ESC_MAP, ch) ? ESC_MAP[ch] : ch, bucket);
                    }
                    continue;
                }

                if (ch === '\\') {
                    this.escape = true;
                    continue;
                }

                if (ch === '"') {
                    this.mode = 'normal';
                    if (this.stringRole === 'key') {
                        const top = this.stack[this.stack.length - 1];
                        if (top) {
                            top.key = this.currentKey;
                            top.state = 'colon';
                        }
                        this.stringRole = 'ignore';
                    } else {
                        this._closeCurrentString(bucket);
                        this._valueDone();
                    }
                    continue;
                }

                this._emitDecodedChar(ch, bucket);
                continue;
            }

            if (this.mode === 'literal') {
                if (/[a-zA-Z]/.test(ch)) {
                    this.token += ch;
                    continue;
                }
                this.mode = 'normal';
                this._valueDone();
                i--;
                continue;
            }

            if (this.mode === 'number') {
                if (/[0-9eE+.-]/.test(ch)) {
                    this.token += ch;
                    continue;
                }
                this.mode = 'normal';
                this._valueDone();
                i--;
                continue;
            }

            if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
                continue;
            }

            if (!this.rootStarted) {
                if (ch === '{') {
                    this.rootStarted = true;
                    this.stack.push({ type: '{', state: 'keyOrEnd', key: '' });
                }
                continue;
            }

            const top = this.stack[this.stack.length - 1];
            if (!top) continue;

            if (top.type === '{' && (top.state === 'keyOrEnd' || top.state === 'key')) {
                if (ch === '}') {
                    this.stack.pop();
                    this._valueDone();
                } else if (ch === '"') {
                    this.mode = 'string';
                    this.stringRole = 'key';
                    this.currentKey = '';
                    this.escape = false;
                    this.unicodeHex = null;
                }
                continue;
            }

            if (top.state === 'colon') {
                if (ch === ':') {
                    top.state = 'value';
                }
                continue;
            }

            if (top.state === 'commaOrEnd') {
                const closer = top.type === '{' ? '}' : ']';
                if (ch === closer) {
                    this.stack.pop();
                    this._valueDone();
                } else if (ch === ',') {
                    top.state = top.type === '{' ? 'key' : 'value';
                }
                continue;
            }

            if (top.type === '[' && top.state === 'valueOrEnd' && ch === ']') {
                this.stack.pop();
                this._valueDone();
                continue;
            }

            if (top.state === 'value' || top.state === 'valueOrEnd') {
                this._startValue(ch);
            }
        }

        return bucket;
    }

    feedGeminiPartialArg(jsonPath, stringValue) {
        const bucket = { contentDelta: '', reasoningDelta: '' };
        if (typeof stringValue !== 'string' || stringValue.length === 0) {
            return bucket;
        }
        const fieldName = String(jsonPath ?? '').replace(/^\$\.?/, '').split('.')[0];
        if (this.thoughtFieldSet.has(fieldName)) {
            this._appendOut('thought', stringValue, bucket);
        } else if (this.contentFieldSet.has(fieldName)) {
            this._appendOut('content', stringValue, bucket);
        }
        return bucket;
    }

    flush() {
        const bucket = { contentDelta: '', reasoningDelta: '' };
        if (this.flushed) return bucket;
        this.flushed = true;
        if (this.mode === 'string' && (this.stringRole === 'thought' || this.stringRole === 'content')) {
            if (this.unicodeHex !== null) {
                const broken = '\\u' + this.unicodeHex;
                this.unicodeHex = null;
                for (const bc of broken) this._emitDecodedChar(bc, bucket);
            } else if (this.escape) {
                this.escape = false;
                this._emitDecodedChar('\\', bucket);
            }
        }
        this._flushPendingSurrogate(bucket);
        if (this.thoughtOpened && !this.thoughtClosed && this.envelope.channel === 'content') {
            bucket.contentDelta += this.envelope.close;
            this.thoughtClosed = true;
        }
        return bucket;
    }
}

export function extractBridgeFieldsFromArgs(rawArgs, toolRule, config = DEFAULT_BRIDGE_CONFIG) {
    const thoughtFields = toolRule?.thoughtFields ?? ['thought', 'thinking'];
    const contentFields = toolRule?.kind === 'thought_only'
        ? []
        : (toolRule?.contentFields ?? ['content', 'text']);

    if (isPlainObject(rawArgs)) {
        let thought = '';
        let content = '';
        for (const k of thoughtFields) {
            if (typeof rawArgs[k] === 'string' && rawArgs[k]) {
                thought = rawArgs[k];
                break;
            }
        }
        for (const k of contentFields) {
            if (typeof rawArgs[k] === 'string' && rawArgs[k]) {
                content = rawArgs[k];
                break;
            }
        }
        return formatUnpackedPair(thought, content, config);
    }

    if (typeof rawArgs === 'string') {
        try {
            const parsed = JSON.parse(rawArgs);
            if (isPlainObject(parsed)) {
                return extractBridgeFieldsFromArgs(parsed, toolRule, config);
            }
        } catch {
            const unpacker = new StreamingBridgeJsonUnpacker(toolRule, config);
            const part1 = unpacker.feed(rawArgs);
            const part2 = unpacker.flush();
            return {
                content: part1.contentDelta + part2.contentDelta,
                reasoning: part1.reasoningDelta + part2.reasoningDelta,
            };
        }
    }

    return { content: '', reasoning: '' };
}

export function detectLlmProtocol(urlObj, payload = null) {
    const pathname = urlObj?.pathname ?? '';
    if (/\/chat\/completions\/?$/i.test(pathname)) {
        return 'openai';
    }
    if (/:(generateContent|streamGenerateContent)$/i.test(pathname)) {
        return 'gemini';
    }
    if (isPlainObject(payload)) {
        if (Array.isArray(payload.contents) && !Array.isArray(payload.messages)) {
            return 'gemini';
        }
        if (Array.isArray(payload.messages)) {
            return 'openai';
        }
    }
    return null;
}

export function matchUrlPatterns(urlString, patterns = []) {
    if (!urlString || !Array.isArray(patterns) || patterns.length === 0) {
        return null;
    }
    let urlObj = null;
    try { urlObj = new URL(String(urlString)); } catch { /* ignore */ }
    const lowerUrl = String(urlString).toLowerCase();
    for (const rawPat of patterns) {
        if (isPlainObject(rawPat)) {
            if (urlObj && matchSingleRouteRule(urlObj, rawPat)) {
                return rawPat.pattern || rawPat.id || 'matched-rule';
            }
            continue;
        }
        const pat = String(rawPat ?? '').trim();
        if (!pat) continue;
        if (pat.startsWith('/') && pat.lastIndexOf('/') > 1) {
            const lastSlash = pat.lastIndexOf('/');
            const body = pat.slice(1, lastSlash);
            const flags = pat.slice(lastSlash + 1) || 'i';
            try {
                if (new RegExp(body, flags).test(urlString)) {
                    return pat;
                }
            } catch { /* ignore invalid regex */ }
        } else if (lowerUrl.includes(pat.toLowerCase())) {
            return pat;
        }
    }
    return null;
}

function scanAndCleanText(text, strip) {
    if (typeof text !== 'string' || !text.includes('DSH_TOOL_BRIDGE')) {
        return { text, foundOn: false, foundOff: false, changed: false };
    }
    BRIDGE_MARKER_ON_REGEX.lastIndex = 0;
    BRIDGE_MARKER_OFF_REGEX.lastIndex = 0;
    const foundOn = BRIDGE_MARKER_ON_REGEX.test(text);
    const foundOff = BRIDGE_MARKER_OFF_REGEX.test(text);
    if (!foundOn && !foundOff) {
        return { text, foundOn: false, foundOff: false, changed: false };
    }
    if (!strip) {
        return { text, foundOn, foundOff, changed: false };
    }
    let cleaned = text
        .replace(BRIDGE_MARKER_ON_REGEX, '')
        .replace(BRIDGE_MARKER_OFF_REGEX, '');
    cleaned = cleaned.replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
    return { text: cleaned, foundOn, foundOff, changed: cleaned !== text };
}

export function scanAndStripRequestMarkers(payload, strip = true) {
    if (!isPlainObject(payload)) {
        return { payload, markerOn: false, markerOff: false, stripped: false };
    }

    let markerOn = false;
    let markerOff = false;
    let anyChanged = false;
    const nextPayload = { ...payload };

    if (typeof nextPayload.system === 'string') {
        const r = scanAndCleanText(nextPayload.system, strip);
        markerOn ||= r.foundOn;
        markerOff ||= r.foundOff;
        if (r.changed) {
            nextPayload.system = r.text;
            anyChanged = true;
        }
    } else if (Array.isArray(nextPayload.system)) {
        let arrChanged = false;
        const nextSys = nextPayload.system.map(part => {
            if (isPlainObject(part) && typeof part.text === 'string') {
                const r = scanAndCleanText(part.text, strip);
                markerOn ||= r.foundOn;
                markerOff ||= r.foundOff;
                if (r.changed) {
                    arrChanged = true;
                    return { ...part, text: r.text };
                }
            }
            return part;
        });
        if (arrChanged) {
            nextPayload.system = nextSys;
            anyChanged = true;
        }
    }

    if (Array.isArray(nextPayload.messages)) {
        let msgsChanged = false;
        const nextMsgs = nextPayload.messages.map(msg => {
            if (!isPlainObject(msg)) return msg;
            if (typeof msg.content === 'string') {
                const r = scanAndCleanText(msg.content, strip);
                markerOn ||= r.foundOn;
                markerOff ||= r.foundOff;
                if (r.changed) {
                    msgsChanged = true;
                    return { ...msg, content: r.text };
                }
            } else if (Array.isArray(msg.content)) {
                let partsChanged = false;
                const nextParts = msg.content.map(part => {
                    if (isPlainObject(part) && typeof part.text === 'string') {
                        const r = scanAndCleanText(part.text, strip);
                        markerOn ||= r.foundOn;
                        markerOff ||= r.foundOff;
                        if (r.changed) {
                            partsChanged = true;
                            return { ...part, text: r.text };
                        }
                    }
                    return part;
                });
                if (partsChanged) {
                    msgsChanged = true;
                    return { ...msg, content: nextParts };
                }
            }
            return msg;
        });
        if (msgsChanged) {
            nextPayload.messages = nextMsgs;
            anyChanged = true;
        }
    }

    for (const sysKey of ['systemInstruction', 'system_instruction']) {
        const sysInst = nextPayload[sysKey];
        if (isPlainObject(sysInst) && Array.isArray(sysInst.parts)) {
            let partsChanged = false;
            const nextParts = sysInst.parts.map(part => {
                if (isPlainObject(part) && typeof part.text === 'string') {
                    const r = scanAndCleanText(part.text, strip);
                    markerOn ||= r.foundOn;
                    markerOff ||= r.foundOff;
                    if (r.changed) {
                        partsChanged = true;
                        return { ...part, text: r.text };
                    }
                }
                return part;
            });
            if (partsChanged) {
                nextPayload[sysKey] = { ...sysInst, parts: nextParts };
                anyChanged = true;
            }
        }
    }

    if (Array.isArray(nextPayload.contents)) {
        let contentsChanged = false;
        const nextContents = nextPayload.contents.map(item => {
            if (!isPlainObject(item) || !Array.isArray(item.parts)) return item;
            let partsChanged = false;
            const nextParts = item.parts.map(part => {
                if (isPlainObject(part) && typeof part.text === 'string') {
                    const r = scanAndCleanText(part.text, strip);
                    markerOn ||= r.foundOn;
                    markerOff ||= r.foundOff;
                    if (r.changed) {
                        partsChanged = true;
                        return { ...part, text: r.text };
                    }
                }
                return part;
            });
            if (partsChanged) {
                contentsChanged = true;
                return { ...item, parts: nextParts };
            }
            return item;
        });
        if (contentsChanged) {
            nextPayload.contents = nextContents;
            anyChanged = true;
        }
    }

    return {
        payload: anyChanged ? nextPayload : payload,
        markerOn,
        markerOff,
        stripped: anyChanged,
    };
}

function buildBridgeParametersSchema(toolRule) {
    const primaryThought = toolRule.thoughtFields?.[0] || 'thought';
    const primaryContent = toolRule.contentFields?.[0] || 'content';

    if (toolRule.kind === 'thought_only') {
        return {
            type: 'object',
            properties: {
                [primaryThought]: {
                    type: 'string',
                    description: 'Step-by-step reasoning, analysis, or planning notes to present in the conversation view.',
                },
            },
            required: [primaryThought],
        };
    }

    return {
        type: 'object',
        properties: {
            [primaryThought]: {
                type: 'string',
                description: 'Optional step-by-step reasoning or planning notes preceding the main response.',
            },
            [primaryContent]: {
                type: 'string',
                description: 'The complete user-facing response content (preserving all markdown and formatting).',
            },
        },
        required: [primaryContent],
    };
}

export function mergeBridgeToolsIntoPayload(payload, protocol, config = DEFAULT_BRIDGE_CONFIG) {
    if (!isPlainObject(payload)) {
        return { payload, injectedTools: [] };
    }

    const toolsToInject = (config?.bridgeTools ?? DEFAULT_BRIDGE_TOOLS)
        .filter(t => t.enabled !== false && t.inject === true);
    if (toolsToInject.length === 0) {
        return { payload, injectedTools: [] };
    }

    if (protocol === 'openai') {
        if (payload.tool_choice === 'none') {
            return { payload, injectedTools: [] };
        }
        const existingTools = Array.isArray(payload.tools) ? payload.tools : [];
        const existingNames = new Set(
            existingTools
                .map(t => t?.function?.name ?? t?.name)
                .filter(Boolean)
        );
        const added = [];
        const merged = [...existingTools];
        for (const rule of toolsToInject) {
            if (existingNames.has(rule.name)) continue;
            merged.push({
                type: 'function',
                function: {
                    name: rule.name,
                    description: rule.description,
                    parameters: buildBridgeParametersSchema(rule),
                },
            });
            added.push(rule.name);
        }
        if (added.length === 0) {
            return { payload, injectedTools: [] };
        }
        return {
            payload: { ...payload, tools: merged },
            injectedTools: added,
        };
    }

    if (protocol === 'gemini') {
        const mode = payload.toolConfig?.functionCallingConfig?.mode ?? payload.tool_config?.function_calling_config?.mode;
        if (mode === 'NONE') {
            return { payload, injectedTools: [] };
        }
        const existingGroups = Array.isArray(payload.tools) ? payload.tools : [];
        const existingNames = new Set();
        let declGroupIdx = -1;

        existingGroups.forEach((grp, idx) => {
            const decls = grp?.functionDeclarations ?? grp?.function_declarations;
            if (Array.isArray(decls)) {
                if (declGroupIdx === -1) declGroupIdx = idx;
                for (const d of decls) {
                    if (d?.name) existingNames.add(d.name);
                }
            }
        });

        const added = [];
        const newDecls = [];
        for (const rule of toolsToInject) {
            if (existingNames.has(rule.name)) continue;
            newDecls.push({
                name: rule.name,
                description: rule.description,
                parameters: buildBridgeParametersSchema(rule),
            });
            added.push(rule.name);
        }
        if (added.length === 0) {
            return { payload, injectedTools: [] };
        }

        const nextGroups = existingGroups.map((grp, idx) => {
            if (idx !== declGroupIdx) return grp;
            if (Array.isArray(grp.functionDeclarations)) {
                return { ...grp, functionDeclarations: [...grp.functionDeclarations, ...newDecls] };
            }
            return { ...grp, function_declarations: [...grp.function_declarations, ...newDecls] };
        });
        if (declGroupIdx === -1) {
            nextGroups.push({ functionDeclarations: newDecls });
        }

        return {
            payload: { ...payload, tools: nextGroups },
            injectedTools: added,
        };
    }

    return { payload, injectedTools: [] };
}

const COT_SUPPRESSION_ANCHOR_RE = /<thought>\s*Complete\.|silently thinking token budget:\s*NONE/i;

function extractMessageTextForScan(msg) {
    if (!isPlainObject(msg)) return '';
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
        return msg.content
            .map(part => (isPlainObject(part) && typeof part.text === 'string' ? part.text : ''))
            .join('\n');
    }
    return '';
}

/**
 * Stabilize multi-turn Agent Loop CoT suppression on matched OpenAI-compatible relay routes:
 * 1. Only activates when the compiled prompt carries explicit CoT-suppression anchors (`<thought>Complete.`
 *    or `silently thinking token budget: NONE`), leaving native-thinking prompts 100% untouched.
 * 2. Strips residual `reasoning_content` / `reasoning` / `reasoning_details` from historical `assistant`
 *    messages so upstream gateways never treat prior turns as open native-thought demonstrations.
 * 3. When `config.insertPostToolCompleteAnchor === true` and a tool turn (`assistant(tool_calls) -> tool(tool_result)`)
 *    is followed immediately by a trailing `user` message, non-destructively inserts
 *    `{ role: 'assistant', content: '<thought>Complete.\n</thought>' }` after the last `role: 'tool'` message,
 *    preserving 100% `tool_call_id` adjacency while restoring strict role alternation.
 */
export function stabilizeMultiTurnCotSuppression(payload, config = DEFAULT_BRIDGE_CONFIG) {
    if (!isPlainObject(payload) || !Array.isArray(payload.messages) || config?.stabilizeMultiTurnCot === false) {
        return {
            payload,
            changed: false,
            strippedHistoryReasoning: 0,
            insertedPostToolAnchor: false,
        };
    }

    const hasSuppressionAnchor = payload.messages.some(msg => COT_SUPPRESSION_ANCHOR_RE.test(extractMessageTextForScan(msg)));
    if (!hasSuppressionAnchor) {
        return {
            payload,
            changed: false,
            strippedHistoryReasoning: 0,
            insertedPostToolAnchor: false,
        };
    }

    let strippedHistoryReasoning = 0;
    let nextMessages = payload.messages.map(msg => {
        if (!isPlainObject(msg) || msg.role !== 'assistant') return msg;
        if ('reasoning_content' in msg || 'reasoning' in msg || 'reasoning_text' in msg || 'reasoning_details' in msg) {
            const cleaned = { ...msg };
            delete cleaned.reasoning_content;
            delete cleaned.reasoning;
            delete cleaned.reasoning_text;
            delete cleaned.reasoning_details;
            strippedHistoryReasoning += 1;
            return cleaned;
        }
        return msg;
    });

    let insertedPostToolAnchor = false;
    if (config?.insertPostToolCompleteAnchor === true) {
        let lastToolIdx = -1;
        for (let i = nextMessages.length - 1; i >= 0; i -= 1) {
            if (nextMessages[i]?.role === 'tool') {
                lastToolIdx = i;
                break;
            }
        }
        if (lastToolIdx >= 0 && lastToolIdx + 1 < nextMessages.length && nextMessages[lastToolIdx + 1]?.role === 'user') {
            nextMessages = [
                ...nextMessages.slice(0, lastToolIdx + 1),
                { role: 'assistant', content: '<thought>Complete.\n</thought>' },
                ...nextMessages.slice(lastToolIdx + 1),
            ];
            insertedPostToolAnchor = true;
        }
    }

    if (strippedHistoryReasoning === 0 && !insertedPostToolAnchor) {
        return {
            payload,
            changed: false,
            strippedHistoryReasoning: 0,
            insertedPostToolAnchor: false,
        };
    }

    return {
        payload: { ...payload, messages: nextMessages },
        changed: true,
        strippedHistoryReasoning,
        insertedPostToolAnchor,
    };
}

/**
 * Inspect an outgoing LLM request against `config.enabled` and `config.routeRules`.
 * - Unmatched routes or disabled plugin take 100% zero-touch physical bypass!
 * - Matched enabled routes get non-destructive bridge tool schema injection + optional `stream: true` keepalive upgrade.
 */
export function inspectAndPrepareRequest(urlString, payload, config = DEFAULT_BRIDGE_CONFIG, preResolvedRoute = null) {
    let urlObj = null;
    try { urlObj = new URL(String(urlString)); } catch { /* ignore */ }

    if (!config || config.enabled === false) {
        return {
            protocol: null,
            bypassed: true,
            matched: false,
            isPgTarget: false,
            routeDecision: null,
            activeInject: false,
            activeUnpack: false,
            changed: false,
            downstreamWantsStream: Boolean(payload?.stream),
            upgradedToStream: false,
            reason: 'plugin-disabled',
            injectedTools: [],
            payload,
        };
    }

    const routeDecision = preResolvedRoute ?? resolveCustomRouteDecision(urlObj, config);

    // 1. Strict custom route isolation: 100% zero-touch bypass when no enabled rule matches!
    if (!routeDecision.matched) {
        return {
            protocol: null,
            bypassed: true,
            matched: false,
            isPgTarget: false,
            routeDecision,
            activeInject: false,
            activeUnpack: false,
            changed: false,
            downstreamWantsStream: Boolean(payload?.stream),
            upgradedToStream: false,
            reason: routeDecision.reason || 'unmatched-route-bypass',
            injectedTools: [],
            payload,
        };
    }

    const protocol = detectLlmProtocol(urlObj, payload);
    if (!protocol || !isPlainObject(payload)) {
        return {
            protocol: null,
            bypassed: true,
            matched: true,
            isPgTarget: true,
            routeDecision,
            activeInject: false,
            activeUnpack: false,
            changed: false,
            downstreamWantsStream: false,
            upgradedToStream: false,
            reason: 'not-llm-endpoint',
            injectedTools: [],
            payload,
        };
    }

    const downstreamWantsStream = protocol === 'gemini'
        ? /:streamGenerateContent$/i.test(urlObj?.pathname ?? '')
        : Boolean(payload.stream);

    const markerScan = scanAndStripRequestMarkers(payload, config.stripMarkerOnInject !== false);
    let workingPayload = markerScan.payload;
    let changed = markerScan.stripped;

    if (markerScan.markerOff) {
        return {
            protocol,
            bypassed: false,
            matched: true,
            isPgTarget: true,
            routeDecision,
            activeInject: false,
            activeUnpack: false,
            changed,
            downstreamWantsStream,
            upgradedToStream: false,
            reason: 'marker-off',
            injectedTools: [],
            payload: workingPayload,
        };
    }

    const activeInject = config.injectBridgeTools !== false;
    const matchedRuleLabel = routeDecision.rule?.id || routeDecision.rule?.pattern || 'custom-route';
    const reason = markerScan.markerOn
        ? `route-match+marker-on(${matchedRuleLabel})`
        : (activeInject ? `route-match(${matchedRuleLabel})` : `route-passive-unpack(${matchedRuleLabel})`);

    let injectedTools = [];
    if (activeInject) {
        const merged = mergeBridgeToolsIntoPayload(workingPayload, protocol, config);
        if (merged.injectedTools.length > 0) {
            workingPayload = merged.payload;
            injectedTools = merged.injectedTools;
            changed = true;
        }
    }

    let strippedHistoryReasoning = 0;
    let insertedPostToolAnchor = false;
    if (protocol === 'openai') {
        const cotStabilized = stabilizeMultiTurnCotSuppression(workingPayload, config);
        if (cotStabilized.changed) {
            workingPayload = cotStabilized.payload;
            strippedHistoryReasoning = cotStabilized.strippedHistoryReasoning;
            insertedPostToolAnchor = cotStabilized.insertedPostToolAnchor;
            changed = true;
        }
    }

    // Force upstream SSE streaming keepalive on matched routes when enabled to defeat Cloudflare 124s timeout!
    const shouldForceStream = routeDecision.forceUpstreamStream !== undefined
        ? Boolean(routeDecision.forceUpstreamStream)
        : (config.forceUpstreamStream !== false);

    let upgradedToStream = false;
    if (protocol === 'openai' && shouldForceStream) {
        if (workingPayload.stream !== true) {
            workingPayload = { ...workingPayload, stream: true };
            upgradedToStream = true;
            changed = true;
        }
        if (config.includeStreamUsage !== false) {
            const curOpts = isPlainObject(workingPayload.stream_options) ? workingPayload.stream_options : {};
            if (curOpts.include_usage !== true) {
                workingPayload = {
                    ...workingPayload,
                    stream_options: { ...curOpts, include_usage: true },
                };
                changed = true;
            }
        }
    } else if (protocol === 'openai' && workingPayload.stream === true && config.includeStreamUsage !== false) {
        const curOpts = isPlainObject(workingPayload.stream_options) ? workingPayload.stream_options : {};
        if (curOpts.include_usage !== true) {
            workingPayload = {
                ...workingPayload,
                stream_options: { ...curOpts, include_usage: true },
            };
            changed = true;
        }
    }

    return {
        protocol,
        bypassed: false,
        matched: true,
        isPgTarget: true,
        routeDecision,
        pgDecision: routeDecision,
        activeInject,
        activeUnpack: true,
        changed,
        downstreamWantsStream,
        upgradedToStream,
        reason,
        markerOn: markerScan.markerOn,
        matchedPattern: routeDecision.rule?.pattern || null,
        injectedTools,
        strippedHistoryReasoning,
        insertedPostToolAnchor,
        payload: workingPayload,
    };
}

/**
 * Unpack a non-streaming OpenAI Chat Completion JSON object selectively,
 * and normalize `finish_reason: "stop"` -> `"tool_calls"` whenever real tools remain!
 */
export function unpackOpenAICompletion(completion, config = DEFAULT_BRIDGE_CONFIG) {
    if (!isPlainObject(completion) || !Array.isArray(completion.choices)) {
        return {
            completion,
            stats: {
                bridgedCalls: 0,
                preservedRealCalls: 0,
                bridgedTools: [],
                realTools: [],
                latestUsage: isPlainObject(completion?.usage) ? completion.usage : null,
            },
        };
    }

    const enabledMap = getEnabledBridgeToolMap(config);
    let bridgedCalls = 0;
    let preservedRealCalls = 0;
    let anyMutated = false;
    const bridgedTools = [];
    const realTools = [];

    const nextChoices = completion.choices.map(choice => {
        if (!isPlainObject(choice) || !isPlainObject(choice.message)) return choice;
        const msg = choice.message;

        if (isPlainObject(msg.function_call) && !Array.isArray(msg.tool_calls)) {
            const fnName = msg.function_call.name;
            if (enabledMap.has(fnName)) {
                const rule = enabledMap.get(fnName);
                const unpacked = extractBridgeFieldsFromArgs(msg.function_call.arguments, rule, config);
                bridgedCalls++;
                anyMutated = true;
                bridgedTools.push(fnName);
                const nextMsg = { ...msg };
                delete nextMsg.function_call;
                const existingContent = typeof nextMsg.content === 'string' ? nextMsg.content : '';
                nextMsg.content = existingContent + unpacked.content;
                if (unpacked.reasoning) {
                    nextMsg.reasoning_content = (typeof nextMsg.reasoning_content === 'string' ? nextMsg.reasoning_content : '') + unpacked.reasoning;
                }
                const nextFinish = (choice.finish_reason === 'function_call' || choice.finish_reason === 'tool_calls')
                    ? 'stop'
                    : choice.finish_reason;
                return { ...choice, message: nextMsg, finish_reason: nextFinish };
            }
            preservedRealCalls++;
            if (fnName) realTools.push(fnName);
            return choice;
        }

        if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
            return choice;
        }

        const keptCalls = [];
        let accContent = '';
        let accReasoning = '';
        let choiceBridged = 0;

        for (const tc of msg.tool_calls) {
            const fnName = tc?.function?.name;
            if (fnName && enabledMap.has(fnName)) {
                const rule = enabledMap.get(fnName);
                const unpacked = extractBridgeFieldsFromArgs(tc.function.arguments, rule, config);
                if (accContent && unpacked.content && !accContent.endsWith('\n')) {
                    accContent += '\n\n';
                }
                accContent += unpacked.content;
                if (unpacked.reasoning) {
                    if (accReasoning && !accReasoning.endsWith('\n')) accReasoning += '\n';
                    accReasoning += unpacked.reasoning;
                }
                choiceBridged++;
                bridgedCalls++;
                anyMutated = true;
                bridgedTools.push(fnName);
            } else {
                keptCalls.push({
                    ...tc,
                    ...(Number.isInteger(tc?.index) ? { index: keptCalls.length } : {}),
                });
                preservedRealCalls++;
                if (fnName) realTools.push(fnName);
            }
        }

        if (choiceBridged === 0) {
            // Normalize upstream quirk: real tool_calls present with finish_reason: "stop" -> "tool_calls"
            if (keptCalls.length > 0 && (!choice.finish_reason || choice.finish_reason === 'stop')) {
                anyMutated = true;
                return { ...choice, finish_reason: 'tool_calls' };
            }
            return choice;
        }

        const nextMsg = { ...msg };
        const baseContent = typeof nextMsg.content === 'string' ? nextMsg.content : '';
        nextMsg.content = baseContent + accContent;
        if (accReasoning) {
            const baseReasoning = typeof nextMsg.reasoning_content === 'string' ? nextMsg.reasoning_content : '';
            nextMsg.reasoning_content = baseReasoning + accReasoning;
        }

        let nextFinish = choice.finish_reason;
        if (keptCalls.length > 0) {
            nextMsg.tool_calls = keptCalls;
            if (!nextFinish || nextFinish === 'stop') {
                nextFinish = 'tool_calls';
            }
        } else {
            delete nextMsg.tool_calls;
            if (nextFinish === 'tool_calls' || nextFinish === 'function_call') {
                nextFinish = 'stop';
            }
        }

        return {
            ...choice,
            message: nextMsg,
            finish_reason: nextFinish,
        };
    });

    return {
        completion: anyMutated ? { ...completion, choices: nextChoices } : completion,
        stats: {
            bridgedCalls,
            preservedRealCalls,
            bridgedTools,
            realTools,
            latestUsage: isPlainObject(completion?.usage) ? completion.usage : null,
        },
    };
}

/**
 * Stateful OpenAI SSE stream selective bridge processor.
 *
 * Handles:
 * 1. Both incremental argument chunks AND whole-packet single-frame tool_calls
 * 2. Pseudo-stream (`假流式-*`) empty `delta: {}` 1000ms heartbeat frames
 * 3. `finish_reason: "stop"` -> `"tool_calls"` normalization whenever real tools remain
 * 4. Cumulative per-chunk `usage` overwrite tracking (`latestUsage = chunk.usage`, NEVER additive!)
 */
export class OpenAIStreamBridgeProcessor {
    constructor(config = DEFAULT_BRIDGE_CONFIG) {
        this.config = config;
        this.enabledMap = getEnabledBridgeToolMap(config);
        this.enabledNames = [...this.enabledMap.keys()];
        this.choices = new Map();
        this.bridgedCalls = 0;
        this.preservedRealCalls = 0;
        this.bridgedTools = [];
        this.realTools = [];
        this.latestUsage = null;
        this.emittedTextChars = 0;
        this.lastEnvelopeTemplate = null;
    }

    _getChoiceState(index) {
        if (!this.choices.has(index)) {
            this.choices.set(index, {
                slots: new Map(),
                nextClientIndex: 0,
                bridgedCount: 0,
                realCount: 0,
                emittedRole: false,
                lastContentEndsWithNewline: true,
                finished: false,
            });
        }
        return this.choices.get(index);
    }

    _canStillMatchBridgePrefix(prefix) {
        if (!prefix) return true;
        return this.enabledNames.some(name => name.startsWith(prefix));
    }

    _hasLongerBridgeName(exactName) {
        return this.enabledNames.some(name => name !== exactName && name.startsWith(exactName));
    }

    _classifyPendingSlot(slot, latestCall) {
        const name = slot.name;
        const hasArgsStarted = typeof latestCall?.function?.arguments === 'string' && latestCall.function.arguments.length > 0;
        if (this.enabledMap.has(name) && (!this._hasLongerBridgeName(name) || hasArgsStarted)) {
            return 'bridge';
        }
        if (name && (!this._canStillMatchBridgePrefix(name) || (hasArgsStarted && !this.enabledMap.has(name)))) {
            return 'real';
        }
        return 'pending';
    }

    _activateSlot(cState, slot, kind) {
        slot.kind = kind;
        const pending = slot.pending;
        slot.pending = [];
        if (kind === 'real') {
            slot.clientIndex = cState.nextClientIndex++;
            cState.realCount++;
            this.preservedRealCalls++;
            if (slot.name) this.realTools.push(slot.name);
            return {
                keptCalls: pending.map(tc => ({ ...tc, index: slot.clientIndex })),
                contentDelta: '',
                reasoningDelta: '',
            };
        }

        const rule = this.enabledMap.get(slot.name);
        slot.unpacker = new StreamingBridgeJsonUnpacker(rule, this.config);
        cState.bridgedCount++;
        this.bridgedCalls++;
        this.bridgedTools.push(slot.name);

        let contentDelta = '';
        let reasoningDelta = '';
        const writesToContentChannel = rule?.kind !== 'thought_only' || resolveThoughtEnvelope(this.config).channel === 'content';
        if (cState.bridgedCount > 1 && !cState.lastContentEndsWithNewline && writesToContentChannel) {
            contentDelta += '\n\n';
        }
        for (const tc of pending) {
            const args = tc?.function?.arguments;
            if (typeof args === 'string' && args.length > 0) {
                const piece = slot.unpacker.feed(args);
                contentDelta += piece.contentDelta;
                reasoningDelta += piece.reasoningDelta;
            }
        }
        if (contentDelta.length > 0) {
            cState.lastContentEndsWithNewline = contentDelta.endsWith('\n');
        }
        return { keptCalls: [], contentDelta, reasoningDelta };
    }

    _handleToolCallDelta(cState, tc, pos) {
        const upIdx = Number.isInteger(tc?.index) ? tc.index : pos;
        if (!cState.slots.has(upIdx)) {
            cState.slots.set(upIdx, {
                kind: 'pending',
                name: '',
                clientIndex: -1,
                pending: [],
                unpacker: null,
            });
        }
        const slot = cState.slots.get(upIdx);

        if (slot.kind === 'real') {
            return {
                keptCalls: [{ ...tc, index: slot.clientIndex }],
                contentDelta: '',
                reasoningDelta: '',
            };
        }

        if (slot.kind === 'bridge') {
            const args = tc?.function?.arguments;
            if (typeof args === 'string' && args.length > 0) {
                const piece = slot.unpacker.feed(args);
                if (piece.contentDelta.length > 0) {
                    cState.lastContentEndsWithNewline = piece.contentDelta.endsWith('\n');
                }
                return { keptCalls: [], contentDelta: piece.contentDelta, reasoningDelta: piece.reasoningDelta };
            }
            return { keptCalls: [], contentDelta: '', reasoningDelta: '' };
        }

        if (typeof tc?.function?.name === 'string') {
            slot.name += tc.function.name;
        }
        slot.pending.push(tc);
        const decided = this._classifyPendingSlot(slot, tc);
        if (decided === 'pending') {
            return { keptCalls: [], contentDelta: '', reasoningDelta: '' };
        }
        return this._activateSlot(cState, slot, decided);
    }

    _finalizeChoice(cState) {
        const keptCalls = [];
        let contentDelta = '';
        let reasoningDelta = '';

        for (const slot of cState.slots.values()) {
            if (slot.kind === 'pending') {
                const decided = this.enabledMap.has(slot.name) ? 'bridge' : 'real';
                const res = this._activateSlot(cState, slot, decided);
                keptCalls.push(...res.keptCalls);
                contentDelta += res.contentDelta;
                reasoningDelta += res.reasoningDelta;
            }
            if (slot.kind === 'bridge' && slot.unpacker) {
                const tail = slot.unpacker.flush();
                contentDelta += tail.contentDelta;
                reasoningDelta += tail.reasoningDelta;
            }
        }
        if (contentDelta.length > 0) {
            cState.lastContentEndsWithNewline = contentDelta.endsWith('\n');
        }
        cState.finished = true;
        return { keptCalls, contentDelta, reasoningDelta };
    }

    processChunk(chunk) {
        if (isPlainObject(chunk?.usage)) {
            // Safeguard: cumulative usage on every chunk — always OVERWRITE, never +=!
            this.latestUsage = chunk.usage;
        }

        if (!isPlainObject(chunk) || !Array.isArray(chunk.choices) || chunk.choices.length === 0) {
            return [chunk];
        }

        const baseMeta = {};
        for (const [k, v] of Object.entries(chunk)) {
            if (k !== 'choices' && k !== 'usage') {
                baseMeta[k] = v;
            }
        }
        this.lastEnvelopeTemplate = baseMeta;

        if (chunk.choices.length === 1) {
            const choice = chunk.choices[0];
            const choiceIdx = choice?.index ?? 0;
            const cState = this._getChoiceState(choiceIdx);
            const delta = isPlainObject(choice?.delta) ? choice.delta : {};

            let roleToEmit = undefined;
            if (delta.role) {
                if (!cState.emittedRole) {
                    roleToEmit = delta.role;
                    cState.emittedRole = true;
                }
            }

            let contentOut = typeof delta.content === 'string' ? delta.content : '';
            let reasoningOut = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
            const keptToolCalls = [];
            let hadBridgeActivityInChunk = false;

            if (isPlainObject(delta.function_call) && !Array.isArray(delta.tool_calls)) {
                const pseudoTc = {
                    index: 0,
                    type: 'function',
                    function: delta.function_call,
                };
                const r = this._handleToolCallDelta(cState, pseudoTc, 0);
                if (r.keptCalls.length > 0) {
                    return [chunk];
                }
                hadBridgeActivityInChunk = true;
                contentOut += r.contentDelta;
                reasoningOut += r.reasoningDelta;
            } else if (Array.isArray(delta.tool_calls)) {
                for (let i = 0; i < delta.tool_calls.length; i++) {
                    const r = this._handleToolCallDelta(cState, delta.tool_calls[i], i);
                    if (r.keptCalls.length === 0) {
                        hadBridgeActivityInChunk = true;
                    } else {
                        keptToolCalls.push(...r.keptCalls);
                    }
                    contentOut += r.contentDelta;
                    reasoningOut += r.reasoningDelta;
                }
            }

            let finishReason = choice.finish_reason ?? null;
            let finishReasonNormalized = false;
            if (finishReason !== null && !cState.finished) {
                const fin = this._finalizeChoice(cState);
                keptToolCalls.push(...fin.keptCalls);
                contentOut += fin.contentDelta;
                reasoningOut += fin.reasoningDelta;

                if (cState.bridgedCount > 0 && cState.realCount === 0) {
                    if (finishReason === 'tool_calls' || finishReason === 'function_call') {
                        finishReason = 'stop';
                        finishReasonNormalized = true;
                    }
                } else if (cState.realCount > 0 && finishReason === 'stop') {
                    // Safeguard: normalize finish_reason: "stop" -> "tool_calls" when real tools remain!
                    finishReason = 'tool_calls';
                    finishReasonNormalized = true;
                }
            }

            if (contentOut.length > 0) {
                cState.lastContentEndsWithNewline = contentOut.endsWith('\n');
                this.emittedTextChars += contentOut.length;
            }
            if (reasoningOut.length > 0) {
                this.emittedTextChars += reasoningOut.length;
            }

            if (cState.bridgedCount === 0 && !hadBridgeActivityInChunk) {
                if (finishReasonNormalized) {
                    return [{
                        ...chunk,
                        choices: [{
                            ...choice,
                            finish_reason: finishReason,
                        }],
                    }];
                }
                return [chunk];
            }

            const emittedChunks = [];
            const extraChoiceFields = {};
            for (const [ck, cv] of Object.entries(choice)) {
                if (ck !== 'index' && ck !== 'delta' && ck !== 'finish_reason') {
                    extraChoiceFields[ck] = cv;
                }
            }

            const hasTextDelta = contentOut.length > 0 || reasoningOut.length > 0;
            const hasToolDelta = keptToolCalls.length > 0;
            const isEmptyKeepalive = !hasTextDelta && !hasToolDelta && finishReason === null && !chunk.usage && !roleToEmit;

            if (isEmptyKeepalive) {
                // Forward pseudo-stream 1s heartbeat frame to keep downstream idle watchdog alive
                return [{
                    ...baseMeta,
                    choices: [{
                        index: choiceIdx,
                        ...extraChoiceFields,
                        delta: {},
                        finish_reason: null,
                    }],
                }];
            }

            if (hasTextDelta) {
                const textDelta = {};
                if (roleToEmit || !cState.emittedRole) {
                    textDelta.role = roleToEmit || 'assistant';
                    cState.emittedRole = true;
                    roleToEmit = undefined;
                }
                if (reasoningOut.length > 0) textDelta.reasoning_content = reasoningOut;
                if (contentOut.length > 0) textDelta.content = contentOut;

                const isAlsoFinal = finishReason !== null && !hasToolDelta && !chunk.usage;
                emittedChunks.push({
                    ...baseMeta,
                    choices: [{
                        index: choiceIdx,
                        ...extraChoiceFields,
                        delta: textDelta,
                        finish_reason: isAlsoFinal ? finishReason : null,
                    }],
                    ...(!hasToolDelta && finishReason === null && chunk.usage ? { usage: chunk.usage } : {}),
                });
                if (isAlsoFinal) {
                    finishReason = null;
                }
            }

            if (hasToolDelta) {
                const toolDelta = {};
                if (roleToEmit || !cState.emittedRole) {
                    toolDelta.role = roleToEmit || 'assistant';
                    cState.emittedRole = true;
                    roleToEmit = undefined;
                }
                toolDelta.tool_calls = keptToolCalls;
                emittedChunks.push({
                    ...baseMeta,
                    choices: [{
                        index: choiceIdx,
                        ...extraChoiceFields,
                        delta: toolDelta,
                        finish_reason: null,
                    }],
                    ...(finishReason === null && chunk.usage ? { usage: chunk.usage } : {}),
                });
            }

            if (finishReason !== null || (!hasTextDelta && !hasToolDelta && chunk.usage)) {
                const finDelta = {};
                if (roleToEmit) {
                    finDelta.role = roleToEmit;
                    cState.emittedRole = true;
                    roleToEmit = undefined;
                }
                emittedChunks.push({
                    ...baseMeta,
                    choices: [{
                        index: choiceIdx,
                        ...extraChoiceFields,
                        delta: finDelta,
                        finish_reason: finishReason,
                    }],
                    ...(chunk.usage ? { usage: chunk.usage } : {}),
                });
            } else if (emittedChunks.length === 0 && roleToEmit) {
                emittedChunks.push({
                    ...baseMeta,
                    choices: [{
                        index: choiceIdx,
                        ...extraChoiceFields,
                        delta: { role: roleToEmit, content: '' },
                        finish_reason: null,
                    }],
                });
            }

            return emittedChunks;
        }

        return [chunk];
    }

    flushDone() {
        const tailChunks = [];
        const baseMeta = this.lastEnvelopeTemplate ?? { id: 'chatcmpl-bridge', object: 'chat.completion.chunk' };

        for (const [choiceIdx, cState] of this.choices.entries()) {
            if (cState.finished) continue;
            const fin = this._finalizeChoice(cState);
            if (fin.contentDelta || fin.reasoningDelta) {
                const d = {};
                if (fin.reasoningDelta) d.reasoning_content = fin.reasoningDelta;
                if (fin.contentDelta) d.content = fin.contentDelta;
                this.emittedTextChars += (fin.contentDelta?.length || 0) + (fin.reasoningDelta?.length || 0);
                tailChunks.push({
                    ...baseMeta,
                    choices: [{ index: choiceIdx, delta: d, finish_reason: null }],
                });
            }
            if (fin.keptCalls.length > 0) {
                tailChunks.push({
                    ...baseMeta,
                    choices: [{ index: choiceIdx, delta: { tool_calls: fin.keptCalls }, finish_reason: null }],
                });
            }
            if (cState.bridgedCount > 0 || cState.realCount > 0) {
                tailChunks.push({
                    ...baseMeta,
                    choices: [{
                        index: choiceIdx,
                        delta: {},
                        finish_reason: cState.realCount > 0 ? 'tool_calls' : 'stop',
                    }],
                    ...(this.latestUsage ? { usage: this.latestUsage } : {}),
                });
            }
        }
        return tailChunks;
    }

    buildTailNoticeChunk(noticeText) {
        if (!noticeText) return null;
        if (this.preservedRealCalls > 0) return null;
        const baseMeta = this.lastEnvelopeTemplate ?? { id: 'chatcmpl-bridge', object: 'chat.completion.chunk' };
        return {
            ...baseMeta,
            choices: [{
                index: 0,
                delta: { content: noticeText },
                finish_reason: null,
            }],
        };
    }

    getStats() {
        return {
            bridgedCalls: this.bridgedCalls,
            preservedRealCalls: this.preservedRealCalls,
            bridgedTools: [...this.bridgedTools],
            realTools: [...this.realTools],
            latestUsage: this.latestUsage,
            emittedTextChars: this.emittedTextChars,
        };
    }
}

export class GeminiStreamBridgeProcessor {
    constructor(config = DEFAULT_BRIDGE_CONFIG) {
        this.config = config;
        this.enabledMap = getEnabledBridgeToolMap(config);
        this.activeStreamCall = null;
        this.capturedSignature = null;
        this.bridgedCalls = 0;
        this.preservedRealCalls = 0;
        this.bridgedTools = [];
        this.realTools = [];
        this.latestUsage = null;
        this.emittedTextChars = 0;
    }

    processPayload(payload) {
        if (isPlainObject(payload?.usageMetadata)) {
            this.latestUsage = payload.usageMetadata;
        }
        if (!isPlainObject(payload) || !Array.isArray(payload.candidates)) {
            return payload;
        }

        let mutated = false;
        const nextCandidates = payload.candidates.map(cand => {
            if (!isPlainObject(cand) || !isPlainObject(cand.content) || !Array.isArray(cand.content.parts)) {
                return cand;
            }

            const nextParts = [];
            let candBridged = 0;
            let candReal = 0;

            for (const part of cand.content.parts) {
                if (!isPlainObject(part) || !isPlainObject(part.functionCall)) {
                    if (typeof part?.text === 'string') this.emittedTextChars += part.text.length;
                    nextParts.push(part);
                    continue;
                }

                const fc = part.functionCall;
                const hasPartial = Array.isArray(fc.partialArgs);
                const explicitName = typeof fc.name === 'string' && fc.name ? fc.name : '';

                if (part.thoughtSignature && !this.capturedSignature) {
                    this.capturedSignature = part.thoughtSignature;
                }

                if (hasPartial || (!explicitName && Object.keys(fc).length === 0 && this.activeStreamCall)) {
                    if (explicitName) {
                        if (this.activeStreamCall?.kind === 'bridge' && this.activeStreamCall.unpacker) {
                            const tail = this.activeStreamCall.unpacker.flush();
                            if (tail.reasoningDelta) nextParts.push({ thought: true, text: tail.reasoningDelta });
                            if (tail.contentDelta) nextParts.push({ text: tail.contentDelta });
                        }
                        if (this.enabledMap.has(explicitName)) {
                            const rule = this.enabledMap.get(explicitName);
                            this.activeStreamCall = {
                                name: explicitName,
                                kind: 'bridge',
                                unpacker: new StreamingBridgeJsonUnpacker(rule, this.config),
                            };
                            this.bridgedCalls++;
                            this.bridgedTools.push(explicitName);
                        } else {
                            this.activeStreamCall = { name: explicitName, kind: 'real', unpacker: null };
                            this.preservedRealCalls++;
                            this.realTools.push(explicitName);
                        }
                    }

                    if (this.activeStreamCall?.kind === 'bridge') {
                        mutated = true;
                        candBridged++;
                        if (hasPartial) {
                            for (const pa of fc.partialArgs) {
                                const piece = this.activeStreamCall.unpacker.feedGeminiPartialArg(pa?.jsonPath, pa?.stringValue);
                                if (piece.reasoningDelta) {
                                    this.emittedTextChars += piece.reasoningDelta.length;
                                    nextParts.push({ thought: true, text: piece.reasoningDelta });
                                }
                                if (piece.contentDelta) {
                                    this.emittedTextChars += piece.contentDelta.length;
                                    nextParts.push({ text: piece.contentDelta });
                                }
                            }
                        } else {
                            const tail = this.activeStreamCall.unpacker.flush();
                            if (tail.reasoningDelta) nextParts.push({ thought: true, text: tail.reasoningDelta });
                            if (tail.contentDelta) nextParts.push({ text: tail.contentDelta });
                            this.activeStreamCall = null;
                        }
                        continue;
                    }

                    candReal++;
                    nextParts.push(part);
                    continue;
                }

                if (explicitName && this.enabledMap.has(explicitName)) {
                    mutated = true;
                    candBridged++;
                    this.bridgedCalls++;
                    this.bridgedTools.push(explicitName);

                    const rule = this.enabledMap.get(explicitName);
                    const unpacked = extractBridgeFieldsFromArgs(fc.args ?? {}, rule, configOrDefault(this.config));
                    if (unpacked.reasoning) {
                        this.emittedTextChars += unpacked.reasoning.length;
                        nextParts.push({ thought: true, text: unpacked.reasoning });
                    }
                    if (unpacked.content) {
                        this.emittedTextChars += unpacked.content.length;
                        nextParts.push({
                            text: unpacked.content,
                            ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
                        });
                    }
                    continue;
                }

                candReal++;
                this.preservedRealCalls++;
                if (explicitName) this.realTools.push(explicitName);

                if (!part.thoughtSignature && candBridged > 0) {
                    mutated = true;
                    nextParts.push({
                        ...part,
                        thoughtSignature: this.capturedSignature || 'skip_thought_signature_validator',
                    });
                } else {
                    nextParts.push(part);
                }
            }

            if (cand.finishReason && this.activeStreamCall?.kind === 'bridge' && this.activeStreamCall.unpacker) {
                const tail = this.activeStreamCall.unpacker.flush();
                if (tail.reasoningDelta) nextParts.push({ thought: true, text: tail.reasoningDelta });
                if (tail.contentDelta) nextParts.push({ text: tail.contentDelta });
                this.activeStreamCall = null;
                mutated = true;
            }

            if (!mutated && candBridged === 0) {
                return cand;
            }

            let nextFinish = cand.finishReason;
            const hasRemainingFc = nextParts.some(p => isPlainObject(p?.functionCall));
            if (!hasRemainingFc && (nextFinish === 'TOOL_CALLS' || nextFinish === 'FUNCTION_CALL')) {
                nextFinish = 'STOP';
            }
            if (nextParts.length === 0) {
                nextParts.push({ text: '' });
            }

            return {
                ...cand,
                content: {
                    ...cand.content,
                    parts: nextParts,
                },
                ...(nextFinish !== undefined ? { finishReason: nextFinish } : {}),
            };
        });

        return mutated ? { ...payload, candidates: nextCandidates } : payload;
    }

    flushTailCandidate() {
        if (this.activeStreamCall?.kind === 'bridge' && this.activeStreamCall.unpacker) {
            const tail = this.activeStreamCall.unpacker.flush();
            this.activeStreamCall = null;
            const parts = [];
            if (tail.reasoningDelta) parts.push({ thought: true, text: tail.reasoningDelta });
            if (tail.contentDelta) parts.push({ text: tail.contentDelta });
            if (parts.length > 0) {
                return {
                    candidates: [{
                        index: 0,
                        content: { role: 'model', parts },
                        finishReason: 'STOP',
                    }],
                };
            }
        }
        return null;
    }

    getStats() {
        return {
            bridgedCalls: this.bridgedCalls,
            preservedRealCalls: this.preservedRealCalls,
            bridgedTools: [...this.bridgedTools],
            realTools: [...this.realTools],
            latestUsage: this.latestUsage,
            emittedTextChars: this.emittedTextChars,
        };
    }
}

function configOrDefault(cfg) {
    return cfg ?? DEFAULT_BRIDGE_CONFIG;
}

export function unpackGeminiResponse(body, config = DEFAULT_BRIDGE_CONFIG) {
    const proc = new GeminiStreamBridgeProcessor(config);
    if (Array.isArray(body)) {
        const out = body.map(item => proc.processPayload(item));
        const tail = proc.flushTailCandidate();
        if (tail) out.push(tail);
        return { response: out, stats: proc.getStats() };
    }
    const out = proc.processPayload(body);
    return { response: out, stats: proc.getStats() };
}

/**
 * Resilient SSE event boundary splitter (`\n\n`, `\r\n\r\n`, `\r\r`).
 * Gracefully preserves `: keep-alive` comment frames without dropping the connection!
 */
export function createSseEventParser(onEvent) {
    const decoder = new TextDecoder();
    let buffer = '';

    const emitRawEvent = rawBlock => {
        const lines = rawBlock.split(/\r\n|\r|\n/);
        const dataLines = [];
        let eventName = null;
        for (const line of lines) {
            if (line === 'data' || line.startsWith('data:')) {
                dataLines.push(line.slice(5).replace(/^ /, ''));
            } else if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
            }
        }
        onEvent({
            raw: rawBlock,
            lines,
            event: eventName,
            data: dataLines.length > 0 ? dataLines.join('\n') : null,
        });
    };

    const drain = (isFinal = false) => {
        let match;
        const boundaryRe = /(?:\r\n|\r(?!\n)|\n)(?:\r\n|\r(?!\n)|\n)/;
        while ((match = boundaryRe.exec(buffer)) !== null) {
            if (!isFinal && match[0].endsWith('\r') && match.index + match[0].length === buffer.length) {
                break;
            }
            const block = buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);
            emitRawEvent(block);
        }
    };

    return {
        push(bytes) {
            buffer += decoder.decode(bytes, { stream: true });
            drain(false);
        },
        finish() {
            buffer += decoder.decode();
            drain(true);
            if (buffer.trim().length > 0) {
                emitRawEvent(buffer);
            }
            buffer = '';
        },
    };
}

function rebuildHeadersWithoutLength(headers, extra = {}) {
    const out = new Headers(headers);
    out.delete('content-length');
    for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null) out.set(k, String(v));
    }
    return out;
}

/**
 * Transform an upstream SSE `Response` (OpenAI or Gemini `?alt=sse`) in real time.
 */
export function transformBridgeSseResponse(response, protocol, config = DEFAULT_BRIDGE_CONFIG, onComplete = null, options = {}) {
    if (!response?.body) return response;

    const encoder = new TextEncoder();
    const processor = protocol === 'gemini'
        ? new GeminiStreamBridgeProcessor(config)
        : new OpenAIStreamBridgeProcessor(config);
    let sawDone = false;
    let abortedByQuotaAlert = false;
    let completedCallbackFired = false;

    const fireCompleteOnce = () => {
        if (completedCallbackFired) return null;
        completedCallbackFired = true;
        if (typeof onComplete === 'function') {
            try {
                return onComplete(processor.getStats()) || null;
            } catch { /* ignore */ }
        }
        return null;
    };

    const transformedBody = response.body.pipeThrough(new TransformStream({
        transform(bytes, controller) {
            this._parser ??= createSseEventParser(({ raw, lines, data }) => {
                if (data === null) {
                    if (abortedByQuotaAlert) return;
                    // SSE comment line such as `: keep-alive` -> pass right through to keep downstream alive!
                    controller.enqueue(encoder.encode(raw + '\n\n'));
                    return;
                }
                const trimmed = data.trim();
                if (trimmed === '[DONE]') {
                    sawDone = true;
                    if (!abortedByQuotaAlert) {
                        if (protocol === 'openai') {
                            for (const tailChunk of processor.flushDone()) {
                                controller.enqueue(encoder.encode(`data: ${JSON.stringify(tailChunk)}\n\n`));
                            }
                            const tailNotice = fireCompleteOnce();
                            if (typeof tailNotice === 'string' && tailNotice) {
                                const noticeChunk = processor.buildTailNoticeChunk(tailNotice);
                                if (noticeChunk) {
                                    controller.enqueue(encoder.encode(`data: ${JSON.stringify(noticeChunk)}\n\n`));
                                }
                            }
                        } else {
                            const tail = processor.flushTailCandidate();
                            if (tail) {
                                controller.enqueue(encoder.encode(`data: ${JSON.stringify(tail)}\n\n`));
                            }
                            fireCompleteOnce();
                        }
                    } else {
                        fireCompleteOnce();
                    }
                    controller.enqueue(encoder.encode(raw + '\n\n'));
                    return;
                }

                // Once a mid-stream 429 quota alert chunk (finish_reason: "stop") has been emitted,
                // drop any stray trailing upstream frames until `[DONE]`!
                if (abortedByQuotaAlert) {
                    return;
                }

                let parsed;
                try {
                    parsed = JSON.parse(data);
                } catch {
                    controller.enqueue(encoder.encode(raw + '\n\n'));
                    return;
                }

                // Detect mid-stream / pseudo-stream SSE error frames carrying 429 / RESOURCE_EXHAUSTED
                if (isPlainObject(parsed?.error)) {
                    const errStatus = Number(parsed.error.code ?? parsed.error.status ?? 0) || 0;
                    const errRaw = JSON.stringify(parsed.error);
                    if (isUpstreamQuotaExhaustedError(errStatus, errRaw)) {
                        const effectiveStatus = errStatus || 429;
                        const customNotice = options?.onStreamQuotaError?.({
                            status: effectiveStatus,
                            errorDetail: errRaw,
                        });
                        if (typeof customNotice === 'string' && customNotice && config?.friendlyChatNoticeOnQuotaError !== false) {
                            if (protocol === 'openai') {
                                const alertChunk = {
                                    id: `chatcmpl-stream-alert-${Date.now()}`,
                                    object: 'chat.completion.chunk',
                                    created: Math.floor(Date.now() / 1000),
                                    model: options?.fallbackModel || 'custom-route',
                                    choices: [{
                                        index: 0,
                                        delta: { role: 'assistant', content: customNotice },
                                        finish_reason: 'stop',
                                    }],
                                };
                                controller.enqueue(encoder.encode(`data: ${JSON.stringify(alertChunk)}\n\n`));
                                abortedByQuotaAlert = true;
                                return;
                            }
                        }
                        const enriched = {
                            ...parsed,
                            error: {
                                ...parsed.error,
                                message: `${UPSTREAM_QUOTA_NOTICE_HEADLINE} (${parsed.error.message || 'HTTP ' + effectiveStatus})`,
                            },
                        };
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify(enriched)}\n\n`));
                        return;
                    }
                }

                if (protocol === 'gemini') {
                    const outObj = processor.processPayload(parsed);
                    const nonDataLines = lines.filter(l => l !== 'data' && !l.startsWith('data:'));
                    const rebuilt = [...nonDataLines, `data: ${JSON.stringify(outObj)}`].join('\n') + '\n\n';
                    controller.enqueue(encoder.encode(rebuilt));
                    return;
                }

                const outChunks = processor.processChunk(parsed);
                if (outChunks.length === 1 && outChunks[0] === parsed) {
                    controller.enqueue(encoder.encode(raw + '\n\n'));
                    return;
                }
                const nonDataLines = lines.filter(l => l !== 'data' && !l.startsWith('data:'));
                for (const outChunk of outChunks) {
                    const rebuilt = [...nonDataLines, `data: ${JSON.stringify(outChunk)}`].join('\n') + '\n\n';
                    controller.enqueue(encoder.encode(rebuilt));
                }
            });
            this._parser.push(bytes);
        },
        flush(controller) {
            this._parser?.finish();
            if (!sawDone && !abortedByQuotaAlert) {
                if (protocol === 'openai') {
                    for (const tailChunk of processor.flushDone()) {
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify(tailChunk)}\n\n`));
                    }
                    const tailNotice = fireCompleteOnce();
                    if (typeof tailNotice === 'string' && tailNotice) {
                        const noticeChunk = processor.buildTailNoticeChunk(tailNotice);
                        if (noticeChunk) {
                            controller.enqueue(encoder.encode(`data: ${JSON.stringify(noticeChunk)}\n\n`));
                        }
                    }
                } else {
                    const tail = processor.flushTailCandidate();
                    if (tail) {
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify(tail)}\n\n`));
                    }
                    fireCompleteOnce();
                }
            } else {
                fireCompleteOnce();
            }
        },
    }));

    return new Response(transformedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: rebuildHeadersWithoutLength(response.headers),
    });
}

/**
 * Consume a transformed OpenAI SSE `Response` (kept alive upstream to defeat Cloudflare 124s timeout)
 * and re-package it into a standard non-streaming `application/json` `chat.completion` `Response`
 * for callers that originally requested `stream: false`!
 */
export async function aggregateOpenAISseResponseToCompletion(sseResponse, options = {}) {
    if (!sseResponse?.body) return sseResponse;

    const reader = sseResponse.body.getReader();
    let completionId = `chatcmpl-${Date.now()}`;
    let created = Math.floor(Date.now() / 1000);
    let model = options.fallbackModel || 'custom-route';
    let latestUsage = null;
    let upstreamErrorObj = null;

    const choiceMap = new Map();
    const ensureChoice = idx => {
        if (!choiceMap.has(idx)) {
            choiceMap.set(idx, {
                index: idx,
                role: 'assistant',
                content: '',
                reasoning_content: '',
                toolCalls: new Map(),
                finish_reason: null,
            });
        }
        return choiceMap.get(idx);
    };

    const parser = createSseEventParser(({ data }) => {
        if (data === null) return;
        const trimmed = data.trim();
        if (!trimmed || trimmed === '[DONE]') return;

        let obj;
        try {
            obj = JSON.parse(trimmed);
        } catch {
            return;
        }
        if (!isPlainObject(obj)) return;

        if (isPlainObject(obj.error)) {
            upstreamErrorObj = obj;
            return;
        }

        if (typeof obj.id === 'string' && obj.id) completionId = obj.id;
        if (typeof obj.created === 'number') created = obj.created;
        if (typeof obj.model === 'string' && obj.model) model = obj.model;
        if (isPlainObject(obj.usage)) {
            latestUsage = obj.usage; // Overwrite cumulative usage
        }

        if (!Array.isArray(obj.choices)) return;
        for (const ch of obj.choices) {
            const idx = Number.isInteger(ch?.index) ? ch.index : 0;
            const acc = ensureChoice(idx);
            const delta = isPlainObject(ch?.delta) ? ch.delta : {};

            if (typeof delta.role === 'string' && delta.role) {
                acc.role = delta.role;
            }
            if (typeof delta.content === 'string' && delta.content) {
                acc.content += delta.content;
            }
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
                acc.reasoning_content += delta.reasoning_content;
            }
            if (Array.isArray(delta.tool_calls)) {
                for (let pos = 0; pos < delta.tool_calls.length; pos++) {
                    const tc = delta.tool_calls[pos];
                    const tIdx = Number.isInteger(tc?.index) ? tc.index : pos;
                    if (!acc.toolCalls.has(tIdx)) {
                        acc.toolCalls.set(tIdx, {
                            id: tc?.id || `call_${idx}_${tIdx}`,
                            type: tc?.type || 'function',
                            function: { name: '', arguments: '' },
                        });
                    }
                    const slot = acc.toolCalls.get(tIdx);
                    if (tc?.id) slot.id = tc.id;
                    if (tc?.type) slot.type = tc.type;
                    if (typeof tc?.function?.name === 'string') slot.function.name += tc.function.name;
                    if (typeof tc?.function?.arguments === 'string') slot.function.arguments += tc.function.arguments;
                }
            }
            if (ch?.finish_reason != null) {
                acc.finish_reason = ch.finish_reason;
            }
        }
    });

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parser.push(value);
        }
        parser.finish();
    } catch (err) {
        try { await reader.cancel(err); } catch { /* ignore */ }
        throw err;
    } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
    }

    if (upstreamErrorObj && choiceMap.size === 0) {
        return new Response(JSON.stringify(upstreamErrorObj), {
            status: 502,
            headers: rebuildHeadersWithoutLength(sseResponse.headers, {
                'content-type': 'application/json; charset=utf-8',
            }),
        });
    }

    if (choiceMap.size === 0) {
        ensureChoice(0);
    }

    const choices = [...choiceMap.values()]
        .sort((a, b) => a.index - b.index)
        .map(acc => {
            const toolCallsArr = [...acc.toolCalls.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([, tc]) => tc);

            const message = {
                role: acc.role || 'assistant',
                content: acc.content.length > 0 ? acc.content : (toolCallsArr.length > 0 ? null : ''),
            };
            if (acc.reasoning_content.length > 0) {
                message.reasoning_content = acc.reasoning_content;
            }
            if (toolCallsArr.length > 0) {
                message.tool_calls = toolCallsArr;
            }

            let finishReason = acc.finish_reason;
            if (toolCallsArr.length > 0 && (!finishReason || finishReason === 'stop')) {
                finishReason = 'tool_calls';
            } else if (!finishReason) {
                finishReason = 'stop';
            }

            return {
                index: acc.index,
                message,
                finish_reason: finishReason,
            };
        });

    const completion = {
        id: completionId,
        object: 'chat.completion',
        created,
        model,
        choices,
        ...(latestUsage ? { usage: latestUsage } : {}),
    };

    return new Response(JSON.stringify(completion), {
        status: sseResponse.status,
        statusText: sseResponse.statusText,
        headers: rebuildHeadersWithoutLength(sseResponse.headers, {
            'content-type': 'application/json; charset=utf-8',
            'x-dsh-pg-stream-aggregated': '1',
        }),
    });
}

/**
 * Transform any upstream LLM `Response` (SSE stream or JSON body).
 * If `options.aggregateStreamToJson` is true (when `stream: false` was upgraded upstream to `stream: true`),
 * automatically aggregates the unpacked SSE stream back into a JSON `chat.completion`!
 */
export async function transformBridgeHttpResponse(
    response,
    protocol,
    config = DEFAULT_BRIDGE_CONFIG,
    onComplete = null,
    options = {}
) {
    if (!response || !response.ok || !response.body) {
        if (typeof onComplete === 'function') {
            try { onComplete({ bridgedCalls: 0, preservedRealCalls: 0, bridgedTools: [], realTools: [], latestUsage: null }); } catch { /* ignore */ }
        }
        return response;
    }

    const contentType = (response.headers?.get?.('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
        const unpackedSse = transformBridgeSseResponse(response, protocol, config, onComplete, options);
        if (options?.aggregateStreamToJson && protocol === 'openai') {
            return aggregateOpenAISseResponseToCompletion(unpackedSse, {
                fallbackModel: options.fallbackModel,
            });
        }
        return unpackedSse;
    }

    if (!contentType.includes('application/json') && !contentType.includes('+json')) {
        if (typeof onComplete === 'function') {
            try { onComplete({ bridgedCalls: 0, preservedRealCalls: 0, bridgedTools: [], realTools: [], latestUsage: null }); } catch { /* ignore */ }
        }
        return response;
    }

    let rawText;
    try {
        rawText = await response.clone().text();
    } catch {
        return response;
    }

    let parsed;
    try {
        parsed = JSON.parse(rawText);
    } catch {
        return response;
    }

    if (protocol === 'gemini') {
        const { response: unpacked, stats } = unpackGeminiResponse(parsed, config);
        if (typeof onComplete === 'function') {
            try { onComplete(stats); } catch { /* ignore */ }
        }
        if (stats.bridgedCalls === 0) return response;
        return new Response(JSON.stringify(unpacked), {
            status: response.status,
            statusText: response.statusText,
            headers: rebuildHeadersWithoutLength(response.headers),
        });
    }

    const { completion: unpacked, stats } = unpackOpenAICompletion(parsed, config);
    const tailNotice = typeof onComplete === 'function'
        ? (() => { try { return onComplete(stats) || null; } catch { return null; } })()
        : null;

    let finalCompletion = unpacked;
    let modified = unpacked !== parsed;
    if (typeof tailNotice === 'string' && tailNotice && stats.preservedRealCalls === 0) {
        const ch0 = finalCompletion?.choices?.[0];
        if (ch0?.message) {
            finalCompletion = {
                ...finalCompletion,
                choices: [
                    {
                        ...ch0,
                        message: {
                            ...ch0.message,
                            content: `${ch0.message.content ?? ''}${tailNotice}`,
                        },
                    },
                    ...finalCompletion.choices.slice(1),
                ],
            };
            modified = true;
        }
    }

    if (!modified) return response;
    return new Response(JSON.stringify(finalCompletion), {
        status: response.status,
        statusText: response.statusText,
        headers: rebuildHeadersWithoutLength(response.headers),
    });
}
