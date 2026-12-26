import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';

export const VALID_ROUTE_MATCH_TYPES = new Set(['substring', 'host', 'port', 'regex']);
const MAX_ROUTE_REGEX_LEN = 256;
const ROUTE_REGEX_CACHE = new Map();

function compileSafeRouteRegex(pat) {
    if (typeof pat !== 'string' || pat.length === 0 || pat.length > MAX_ROUTE_REGEX_LEN) {
        return null;
    }
    if (ROUTE_REGEX_CACHE.has(pat)) {
        return ROUTE_REGEX_CACHE.get(pat);
    }
    let body = pat;
    let rawFlags = 'i';
    if (pat.startsWith('/') && pat.lastIndexOf('/') > 1) {
        const lastSlash = pat.lastIndexOf('/');
        body = pat.slice(1, lastSlash);
        rawFlags = pat.slice(lastSlash + 1) || 'i';
    }
    // Strip stateful flags (`g`, `y`) so cached RegExp tests remain 100% stateless & deterministic
    const safeFlags = [...new Set([...rawFlags].filter(ch => ch === 'i' || ch === 'm' || ch === 's' || ch === 'u'))].join('');
    let compiled = null;
    try {
        compiled = new RegExp(body, safeFlags);
    } catch {
        compiled = null;
    }
    if (ROUTE_REGEX_CACHE.size >= 64) {
        const oldest = ROUTE_REGEX_CACHE.keys().next().value;
        if (oldest !== undefined) ROUTE_REGEX_CACHE.delete(oldest);
    }
    ROUTE_REGEX_CACHE.set(pat, compiled);
    return compiled;
}

export const UPSTREAM_QUOTA_NOTICE_HEADLINE =
    '⚠️ Upstream HTTP 429 / Quota Exhausted — Current API key has reached its upstream limit. Please rotate to the next key in your relay script and retry.';

/**
 * Zero-hardcoded-domain default route rules for the open-source distribution.
 * Example local proxy (`:18802`) and custom relay (`https://your-relay.example.com`) are disabled by default
 * so ordinary channels (`vertex-direct`, `:8317`, official OpenAI/Gemini/DeepSeek endpoints) experience 0% touch.
 * Users can freely toggle, add, edit, or delete any route rule in the Web UI or `config.json`.
 */
export const DEFAULT_ROUTE_RULES = Object.freeze([
    {
        id: 'dsh-virtual-relay',
        name: '☁️ DSH Virtual Relay Route (Hot-Read Key File)',
        pattern: 'pg-cloud.dsh.internal',
        matchType: 'host',
        enabled: true,
        forceUpstreamStream: true,
        rewriteBaseUrl: '',
        keyFilePath: '',
    },
    {
        id: 'local-proxy-18802',
        name: '🔌 Local Proxy Port Example (:18802)',
        pattern: '18802',
        matchType: 'port',
        enabled: false,
        forceUpstreamStream: true,
        rewriteBaseUrl: '',
        keyFilePath: '',
    },
    {
        id: 'custom-relay-example',
        name: '🌐 Custom Relay Example (https://your-relay.example.com)',
        pattern: 'your-relay.example.com',
        matchType: 'host',
        enabled: false,
        forceUpstreamStream: true,
        rewriteBaseUrl: 'https://your-relay.example.com',
        keyFilePath: '',
    },
]);

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Safe display mask for UI confirmation without leaking middle secret characters.
 */
export function maskApiKey(apiKey) {
    const clean = String(apiKey ?? '').trim();
    if (!clean) return '(not configured)';
    if (clean.length <= 10) {
        return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
    }
    return `${clean.slice(0, 8)}***${clean.slice(-4)}`;
}

/**
 * Normalize a relay base URL (strip trailing slashes and optional trailing `/v1`).
 */
export function normalizeRelayBaseUrl(rawUrl) {
    const trimmed = String(rawUrl ?? '').trim().replace(/\/+$/, '');
    if (!trimmed) return { baseUrl: '', origin: '', host: '', hostname: '', basePath: '' };
    const withoutV1 = trimmed.replace(/\/v1$/i, '');
    try {
        const parsed = new URL(withoutV1);
        const cleanPath = parsed.pathname.replace(/\/+$/, '');
        return {
            baseUrl: `${parsed.origin}${cleanPath}`,
            origin: parsed.origin,
            host: parsed.host.toLowerCase(),
            hostname: parsed.hostname.toLowerCase(),
            basePath: cleanPath,
        };
    } catch {
        return { baseUrl: '', origin: '', host: '', hostname: '', basePath: '' };
    }
}

/**
 * Parse two-line relay credential text (Line 1: BaseURL, Line 2: API Key).
 * Read-only helper: tolerates BOM, CRLF, blank lines, `#` comments, and optional `url=` / `key=` prefixes.
 */
export function parsePgRelayText(rawText) {
    const cleaned = String(rawText ?? '').replace(/^\uFEFF/, '');
    const lines = cleaned
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'));

    if (lines.length === 0) {
        return {
            valid: false,
            error: 'Credential file is empty (expected Line 1: BaseURL, Line 2: API Key)',
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            maskedKey: '(not configured)',
        };
    }

    let rawUrlLine = lines[0].replace(/^(?:base_?url|url)\s*[:=]\s*/i, '').trim();
    let rawKeyLine = (lines[1] ?? '').replace(/^(?:api_?key|key|token)\s*[:=]\s*/i, '').trim();

    if (!/^https?:\/\//i.test(rawUrlLine) && /^https?:\/\//i.test(rawKeyLine)) {
        const tmp = rawUrlLine;
        rawUrlLine = rawKeyLine;
        rawKeyLine = tmp;
    }

    const normUrl = normalizeRelayBaseUrl(rawUrlLine);
    if (!normUrl.baseUrl) {
        return {
            valid: false,
            error: 'Invalid BaseURL on Line 1 (must start with http:// or https://)',
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            maskedKey: '(not configured)',
        };
    }
    if (!rawKeyLine) {
        return {
            valid: false,
            error: 'Missing API Key on Line 2',
            baseUrl: normUrl.baseUrl,
            host: normUrl.host,
            hostname: normUrl.hostname,
            apiKey: '',
            maskedKey: '(not configured)',
        };
    }

    return {
        valid: true,
        error: null,
        baseUrl: normUrl.baseUrl,
        origin: normUrl.origin,
        host: normUrl.host,
        hostname: normUrl.hostname,
        basePath: normUrl.basePath,
        apiKey: rawKeyLine,
        maskedKey: maskApiKey(rawKeyLine),
    };
}

/**
 * Read-only hot-reader for an external two-line relay credential file (`keyFilePath`).
 * Never modifies user credential files on disk!
 */
export function readPgRelayCredentials(keyFilePath) {
    const resolvedPath = typeof keyFilePath === 'string' && keyFilePath.trim()
        ? resolve(keyFilePath.trim())
        : '';

    if (!resolvedPath) {
        return {
            configured: false,
            exists: false,
            valid: false,
            fileLabel: '(unbound)',
            error: 'External credential file path (keyFilePath) is not configured',
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            maskedKey: '(not configured)',
        };
    }

    const fileLabel = basename(resolvedPath);
    if (!existsSync(resolvedPath)) {
        return {
            configured: true,
            exists: false,
            valid: false,
            fileLabel,
            error: `Credential file not found (${fileLabel})`,
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            maskedKey: '(missing file)',
        };
    }

    try {
        const raw = readFileSync(resolvedPath, 'utf8');
        const parsed = parsePgRelayText(raw);
        return {
            configured: true,
            exists: true,
            fileLabel,
            ...parsed,
        };
    } catch (err) {
        return {
            configured: true,
            exists: true,
            valid: false,
            fileLabel,
            error: `Failed to read credential file: ${err instanceof Error ? err.message : String(err)}`,
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            maskedKey: '(read error)',
        };
    }
}

/**
 * Infer a sensible `matchType` when migrating legacy string patterns or omitted fields.
 */
export function inferRouteMatchType(pattern) {
    const pat = String(pattern ?? '').trim();
    if (!pat) return 'substring';
    if (pat.startsWith('/') && pat.lastIndexOf('/') > 1) return 'regex';
    if (/^:?\d{2,5}$/.test(pat)) return 'port';
    if (/^[a-z0-9.*-]+(?::\d{2,5})?$/i.test(pat) && pat.includes('.')) return 'host';
    return 'substring';
}

/**
 * Normalize a single custom route rule item.
 */
export function normalizeRouteRule(raw, idx = 0) {
    const src = isPlainObject(raw) ? raw : {};
    const rawPattern = String(src.pattern ?? '').trim();
    const inferredType = inferRouteMatchType(rawPattern);
    const matchType = VALID_ROUTE_MATCH_TYPES.has(src.matchType) ? src.matchType : inferredType;

    // Normalize port patterns like ":18802" -> "18802" for clean port matching
    const cleanPattern = matchType === 'port'
        ? rawPattern.replace(/^:+/, '').trim()
        : rawPattern;

    const rawId = String(src.id ?? '')
        .trim()
        .replace(/[^a-zA-Z0-9_.-]/g, '-');
    const id = rawId || `route-rule-${idx + 1}`;

    const name = String(src.name ?? '').trim() || (
        matchType === 'port'
            ? `Local Proxy Port (:${cleanPattern})`
            : `Custom Route (${cleanPattern || id})`
    );

    const enabled = src.enabled !== false;
    const forceUpstreamStream = src.forceUpstreamStream !== false;

    let rewriteBaseUrl = '';
    if (typeof src.rewriteBaseUrl === 'string' && src.rewriteBaseUrl.trim()) {
        const norm = normalizeRelayBaseUrl(src.rewriteBaseUrl.trim());
        rewriteBaseUrl = norm.baseUrl || src.rewriteBaseUrl.trim().replace(/\/+$/, '');
    }

    const keyFilePath = typeof src.keyFilePath === 'string' ? src.keyFilePath.trim() : '';

    return {
        id,
        name,
        pattern: cleanPattern,
        matchType,
        enabled,
        forceUpstreamStream,
        rewriteBaseUrl,
        keyFilePath,
    };
}

/**
 * Normalize an array of custom route rules, ensuring unique IDs and non-empty patterns.
 */
export function normalizeRouteRules(rawRules, defaultKeyFilePath = '') {
    if (!Array.isArray(rawRules)) {
        return DEFAULT_ROUTE_RULES.map((rule, idx) => normalizeRouteRule({
            ...rule,
            ...(idx === 0 && defaultKeyFilePath ? { keyFilePath: defaultKeyFilePath } : {}),
        }, idx));
    }

    const seenIds = new Set();
    const out = [];
    for (let i = 0; i < rawRules.length; i++) {
        const norm = normalizeRouteRule(rawRules[i], i);
        if (!norm.pattern) continue;
        if (
            defaultKeyFilePath &&
            !norm.keyFilePath &&
            norm.pattern.toLowerCase() === 'pg-cloud.dsh.internal'
        ) {
            norm.keyFilePath = defaultKeyFilePath;
        }
        let uniqueId = norm.id;
        let suffix = 2;
        while (seenIds.has(uniqueId)) {
            uniqueId = `${norm.id}-${suffix++}`;
        }
        seenIds.add(uniqueId);
        out.push({ ...norm, id: uniqueId });
    }
    return out;
}

/**
 * Evaluate whether a single `routeRule` matches a parsed `URL` object.
 */
export function matchSingleRouteRule(urlObj, rule) {
    if (!urlObj || !rule || rule.enabled === false) return false;
    const pat = String(rule.pattern ?? '').trim();
    if (!pat) return false;

    const matchType = VALID_ROUTE_MATCH_TYPES.has(rule.matchType)
        ? rule.matchType
        : inferRouteMatchType(pat);

    if (matchType === 'port') {
        const wantedPort = pat.replace(/^:+/, '').trim();
        if (!wantedPort) return false;
        const effectivePort = urlObj.port || (
            urlObj.protocol === 'https:' ? '443' : (urlObj.protocol === 'http:' ? '80' : '')
        );
        return effectivePort === wantedPort;
    }

    if (matchType === 'host') {
        const urlHost = (urlObj.host || '').toLowerCase();
        const urlHostname = (urlObj.hostname || '').toLowerCase();
        let targetHostPat = pat.toLowerCase();
        if (/^https?:\/\//i.test(targetHostPat)) {
            try {
                const parsedPat = new URL(targetHostPat);
                targetHostPat = parsedPat.host.toLowerCase();
            } catch {
                targetHostPat = targetHostPat.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
            }
        } else {
            targetHostPat = targetHostPat.replace(/\/.*$/, '');
        }
        if (!targetHostPat) return false;
        if (targetHostPat.startsWith('*.')) {
            const suffix = targetHostPat.slice(1); // ".example.com"
            return urlHostname.endsWith(suffix) || urlHostname === targetHostPat.slice(2);
        }
        if (targetHostPat.includes(':')) {
            return urlHost === targetHostPat;
        }
        return urlHostname === targetHostPat || urlHost === targetHostPat;
    }

    if (matchType === 'regex') {
        const re = compileSafeRouteRegex(pat);
        return re ? re.test(urlObj.href) : false;
    }

    // Default: 'substring'
    return urlObj.href.toLowerCase().includes(pat.toLowerCase());
}

/**
 * Evaluate custom route rules against an outgoing URL.
 *
 * - When `config.enabled === false`: 100% physical bypass (`matched: false`).
 * - When no `enabled: true` rule matches: 100% physical bypass (`matched: false`) — zero interference
 *   on ordinary channels such as `vertex-direct`, `:8317`, Google AI Studio, OpenAI, DeepSeek, etc.!
 * - When an `enabled: true` rule matches: resolves optional `rewriteBaseUrl` and/or hot-read `keyFilePath`.
 */
export function resolveCustomRouteDecision(urlObj, config = {}) {
    if (!urlObj) {
        return {
            matched: false,
            isPgTarget: false,
            rule: null,
            forceUpstreamStream: false,
            needsRewrite: false,
            relayInfo: null,
            targetBaseUrl: '',
            targetHost: '',
            bearerApiKey: '',
            reason: 'invalid-url',
        };
    }

    if (!config || config.enabled === false) {
        return {
            matched: false,
            isPgTarget: false,
            rule: null,
            forceUpstreamStream: false,
            needsRewrite: false,
            relayInfo: null,
            targetBaseUrl: '',
            targetHost: urlObj.host || '',
            bearerApiKey: '',
            reason: 'plugin-disabled',
        };
    }

    const rules = Array.isArray(config.routeRules) ? config.routeRules : DEFAULT_ROUTE_RULES;
    let matchedRule = null;
    for (const candidate of rules) {
        if (matchSingleRouteRule(urlObj, candidate)) {
            matchedRule = candidate;
            break;
        }
    }

    if (!matchedRule) {
        return {
            matched: false,
            isPgTarget: false,
            rule: null,
            forceUpstreamStream: false,
            needsRewrite: false,
            relayInfo: null,
            targetBaseUrl: '',
            targetHost: urlObj.host || '',
            bearerApiKey: '',
            reason: 'unmatched-route-bypass',
        };
    }

    const forceUpstreamStream = matchedRule.forceUpstreamStream !== undefined
        ? Boolean(matchedRule.forceUpstreamStream)
        : (config.forceUpstreamStream !== false);

    const hasKeyFile = typeof matchedRule.keyFilePath === 'string' && matchedRule.keyFilePath.trim().length > 0;
    const relayInfo = hasKeyFile ? readPgRelayCredentials(matchedRule.keyFilePath) : null;

    const explicitBase = typeof matchedRule.rewriteBaseUrl === 'string' && matchedRule.rewriteBaseUrl.trim()
        ? normalizeRelayBaseUrl(matchedRule.rewriteBaseUrl.trim()).baseUrl
        : '';

    const targetBaseUrl = explicitBase || (relayInfo?.valid ? relayInfo.baseUrl : '');
    const bearerApiKey = relayInfo?.valid ? relayInfo.apiKey : '';
    const needsRewrite = Boolean(explicitBase || hasKeyFile);
    const resolvedTargetHost = targetBaseUrl
        ? (normalizeRelayBaseUrl(targetBaseUrl).host || urlObj.host)
        : urlObj.host;

    return {
        matched: true,
        isPgTarget: true,
        rule: matchedRule,
        forceUpstreamStream,
        needsRewrite,
        hasKeyFile,
        relayInfo,
        targetBaseUrl,
        targetHost: resolvedTargetHost,
        bearerApiKey,
        reason: `rule:${matchedRule.id}(${matchedRule.matchType}:${matchedRule.pattern})`,
    };
}

// Backwards-compatible alias
export const resolvePgRouteDecision = resolveCustomRouteDecision;

/**
 * Rewrite an incoming URL (e.g. `https://pg-cloud.dsh.internal/v1/chat/completions`)
 * onto `targetBaseUrl` (e.g. `https://your-relay.example.com` -> `https://your-relay.example.com/v1/chat/completions`).
 */
export function buildRewrittenUpstreamUrl(incomingUrlObj, targetBaseUrl) {
    const incomingPath = incomingUrlObj.pathname || '/v1/chat/completions';
    const base = String(targetBaseUrl ?? '').replace(/\/+$/, '').replace(/\/v1$/i, '');
    const normalizedPath = incomingPath.startsWith('/') ? incomingPath : `/${incomingPath}`;
    return `${base}${normalizedPath}${incomingUrlObj.search || ''}`;
}

export function buildPgRelayUpstreamUrl(incomingUrlObj, relayOrBase) {
    const baseUrl = typeof relayOrBase === 'string' ? relayOrBase : (relayOrBase?.baseUrl || '');
    return buildRewrittenUpstreamUrl(incomingUrlObj, baseUrl);
}

/**
 * Classify model ID into `c4` (Carbon / 4c), `a4` (Argon / 4a), or `other` for pure request counting.
 */
export function classifyModelBucket(modelId) {
    const id = String(modelId ?? '').trim().toLowerCase();
    if (!id) return 'other';
    if (id.includes('carbon') || /(?:^|[-_/:])4c(?:$|[-_/:])/.test(id)) {
        return 'c4';
    }
    if (id.includes('argon') || /(?:^|[-_/:])4a(?:$|[-_/:])/.test(id)) {
        return 'a4';
    }
    return 'other';
}

export const classifyPgModelBucket = classifyModelBucket;

export function formatCompactTokens(tokens) {
    const n = Math.max(0, Math.floor(Number(tokens) || 0));
    if (n >= 1_000_000) {
        return `${(n / 1_000_000).toFixed(2)}M (${n.toLocaleString('en-US')})`;
    }
    if (n >= 10_000) {
        return `${(n / 1_000).toFixed(1)}K (${n.toLocaleString('en-US')})`;
    }
    return n.toLocaleString('en-US');
}

/**
 * Pure Request & Token Usage Statistics Store (v1.2.0).
 *
 * - ZERO local hard-blocking or short-circuiting (never blocks requests locally!).
 * - Single clean cumulative counter set (`4c`, `4a`, `other`, `totalRequests`, `promptTokens`, `completionTokens`, `totalTokens`).
 * - Includes one-click manual reset (`resetCounters()`) when the user rotates keys in their external script.
 * - Tracks `upstreamQuotaAlert` ONLY when the upstream server genuinely returns HTTP 429 / quota-exhausted errors,
 *   and automatically clears the alert banner as soon as a subsequent request succeeds!
 */
export class UsageStatsStore {
    constructor(statsFilePath) {
        this.filePath = resolve(statsFilePath);
        const nowIso = new Date().toISOString();
        this.data = {
            schemaVersion: 2,
            startedAt: nowIso,
            lastResetAt: nowIso,
            updatedAt: nowIso,
            c4Count: 0,
            a4Count: 0,
            otherCount: 0,
            totalRequests: 0,
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            lastModel: null,
            lastRouteName: null,
            upstreamQuotaAlert: null,
        };
        this._lastDiskMtimeMs = 0;
        this._loadSync();
    }

    _syncFromDiskIfUpdated() {
        if (!existsSync(this.filePath)) return;
        try {
            const mtimeMs = statSync(this.filePath).mtimeMs;
            if (mtimeMs > this._lastDiskMtimeMs) {
                this._loadSync();
            }
        } catch { /* ignore transient stat race */ }
    }

    _loadSync() {
        if (!existsSync(this.filePath)) return;
        try {
            const diskMtime = statSync(this.filePath).mtimeMs;
            const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
            if (!isPlainObject(parsed)) return;

            if (Number(parsed.schemaVersion) >= 2) {
                const c4 = Math.max(0, Math.floor(Number(parsed.c4Count) || 0));
                const a4 = Math.max(0, Math.floor(Number(parsed.a4Count) || 0));
                const other = Math.max(0, Math.floor(Number(parsed.otherCount) || 0));
                this.data = {
                    schemaVersion: 2,
                    startedAt: parsed.startedAt || new Date().toISOString(),
                    lastResetAt: parsed.lastResetAt || parsed.startedAt || new Date().toISOString(),
                    updatedAt: parsed.updatedAt || new Date().toISOString(),
                    c4Count: c4,
                    a4Count: a4,
                    otherCount: other,
                    totalRequests: Math.max(c4 + a4 + other, Math.floor(Number(parsed.totalRequests) || 0)),
                    promptTokens: Math.max(0, Math.floor(Number(parsed.promptTokens) || 0)),
                    completionTokens: Math.max(0, Math.floor(Number(parsed.completionTokens) || 0)),
                    totalTokens: Math.max(0, Math.floor(Number(parsed.totalTokens) || 0)),
                    lastModel: parsed.lastModel || null,
                    lastRouteName: parsed.lastRouteName || null,
                    upstreamQuotaAlert: isPlainObject(parsed.upstreamQuotaAlert) ? parsed.upstreamQuotaAlert : null,
                };
                this._lastDiskMtimeMs = diskMtime;
                return;
            }

            // Smooth one-time migration from v1.1.0 `accounts` ledger so existing counts aren't lost
            if (isPlainObject(parsed.accounts)) {
                const entries = Object.values(parsed.accounts).filter(isPlainObject);
                entries.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
                const latest = entries[0];
                if (latest) {
                    const c4 = Math.max(0, Math.floor(Number(latest.c4Count) || 0));
                    const a4 = Math.max(0, Math.floor(Number(latest.a4Count) || 0));
                    const other = Math.max(0, Math.floor(Number(latest.otherCount) || 0));
                    const nowIso = new Date().toISOString();
                    this.data = {
                        schemaVersion: 2,
                        startedAt: latest.updatedAt || nowIso,
                        lastResetAt: nowIso,
                        updatedAt: latest.updatedAt || nowIso,
                        c4Count: c4,
                        a4Count: a4,
                        otherCount: other,
                        totalRequests: c4 + a4 + other,
                        promptTokens: Math.max(0, Math.floor(Number(latest.promptTokens) || 0)),
                        completionTokens: Math.max(0, Math.floor(Number(latest.completionTokens) || 0)),
                        totalTokens: Math.max(0, Math.floor(Number(latest.totalTokens) || 0)),
                        lastModel: latest.lastModel || null,
                        lastRouteName: null,
                        upstreamQuotaAlert: null,
                    };
                    this._saveSync();
                }
            }
        } catch { /* ignore corrupted stats file and start clean */ }
    }

    _saveSync() {
        this.data.updatedAt = new Date().toISOString();
        mkdirSync(dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${randomUUID()}.tmp`;
        try {
            writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
            renameSync(tmp, this.filePath);
            try { this._lastDiskMtimeMs = statSync(this.filePath).mtimeMs; } catch { /* ignore */ }
        } catch (err) {
            try {
                if (existsSync(tmp)) unlinkSync(tmp);
            } catch { /* ignore */ }
            throw err;
        }
    }

    async save() {
        this.data.updatedAt = new Date().toISOString();
        await mkdir(dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${randomUUID()}.tmp`;
        try {
            await writeFile(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
            await rename(tmp, this.filePath);
            try { this._lastDiskMtimeMs = statSync(this.filePath).mtimeMs; } catch { /* ignore */ }
        } catch (err) {
            await rm(tmp, { force: true }).catch(() => {});
            throw err;
        }
    }

    getSnapshot() {
        this._syncFromDiskIfUpdated();
        return {
            ...structuredClone(this.data),
            formattedTotalTokens: formatCompactTokens(this.data.totalTokens),
            formattedPromptTokens: formatCompactTokens(this.data.promptTokens),
            formattedCompletionTokens: formatCompactTokens(this.data.completionTokens),
        };
    }

    recordSuccess({ model, routeName = null, usage = null, estimatedFallbackTokens = 0 }) {
        this._syncFromDiskIfUpdated();
        const bucket = classifyModelBucket(model);
        if (bucket === 'c4') this.data.c4Count += 1;
        else if (bucket === 'a4') this.data.a4Count += 1;
        else this.data.otherCount += 1;

        this.data.totalRequests = this.data.c4Count + this.data.a4Count + this.data.otherCount;

        let pTok = 0;
        let cTok = 0;
        let addedTotal = 0;

        if (isPlainObject(usage)) {
            pTok = Math.max(0, Math.floor(Number(usage.prompt_tokens ?? usage.promptTokenCount ?? 0) || 0));
            cTok = Math.max(0, Math.floor(Number(usage.completion_tokens ?? usage.candidatesTokenCount ?? 0) || 0));
            const rawTotal = Math.max(0, Math.floor(Number(usage.total_tokens ?? usage.totalTokenCount ?? 0) || 0));
            addedTotal = rawTotal > 0 ? rawTotal : (pTok + cTok);
            this.data.promptTokens += pTok;
            this.data.completionTokens += cTok;
        }
        if (addedTotal <= 0 && estimatedFallbackTokens > 0) {
            addedTotal = Math.max(1, Math.floor(estimatedFallbackTokens));
        }

        this.data.totalTokens += addedTotal;
        if (model) this.data.lastModel = model;
        if (routeName) this.data.lastRouteName = routeName;

        // Clear any previous upstream 429 banner automatically once traffic succeeds again
        this.data.upstreamQuotaAlert = null;
        this._saveSync();

        return {
            snapshot: this.getSnapshot(),
            bucket,
            promptTokens: pTok,
            completionTokens: cTok,
            addedTokens: addedTotal,
        };
    }

    recordUpstreamQuotaError({ status = 429, errorDetail = '', model = null, routeName = null }) {
        this._syncFromDiskIfUpdated();
        const cleanDetail = extractCleanUpstreamErrorSummary(errorDetail, status);
        this.data.upstreamQuotaAlert = {
            active: true,
            status: Number(status) || 429,
            headline: UPSTREAM_QUOTA_NOTICE_HEADLINE,
            detail: cleanDetail,
            model: model || this.data.lastModel || null,
            routeName: routeName || this.data.lastRouteName || null,
            at: new Date().toISOString(),
        };
        this._saveSync();
        return this.getSnapshot();
    }

    async resetCounters() {
        const nowIso = new Date().toISOString();
        this.data.lastResetAt = nowIso;
        this.data.c4Count = 0;
        this.data.a4Count = 0;
        this.data.otherCount = 0;
        this.data.totalRequests = 0;
        this.data.promptTokens = 0;
        this.data.completionTokens = 0;
        this.data.totalTokens = 0;
        this.data.upstreamQuotaAlert = null;
        await this.save();
        return this.getSnapshot();
    }

    async dismissAlert() {
        this.data.upstreamQuotaAlert = null;
        await this.save();
        return this.getSnapshot();
    }
}

/**
 * Extract a concise, single-line human-readable error detail without leaking secrets.
 */
export function extractCleanUpstreamErrorSummary(rawBody = '', fallbackStatus = 429) {
    const text = String(rawBody ?? '').trim();
    if (!text) return `HTTP ${fallbackStatus}`;
    try {
        const parsed = JSON.parse(text);
        const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.detail ?? parsed?.error?.status ?? '';
        const code = parsed?.error?.code ?? parsed?.code ?? '';
        if (typeof msg === 'string' && msg.trim()) {
            const combined = code && !msg.includes(String(code)) ? `[${code}] ${msg.trim()}` : msg.trim();
            return combined.replace(/\s+/g, ' ').slice(0, 200);
        }
    } catch { /* fall through to plain text */ }
    return text.replace(/\s+/g, ' ').slice(0, 200);
}

/**
 * Inspect an upstream error status + body to determine ONLY genuine HTTP 429 / quota / rate-limit errors.
 */
export function isUpstreamQuotaExhaustedError(status, errorBodyText = '') {
    const numStatus = Number(status) || 0;
    if (numStatus === 429 || numStatus === 402) return true;

    const lower = String(errorBodyText ?? '').toLowerCase();
    if (!lower) return false;

    // Explicit auth invalid errors on 401/403 should NOT be misclassified as quota exhaustion
    if (
        lower.includes('invalid api key') ||
        lower.includes('invalid_api_key') ||
        lower.includes('incorrect api key') ||
        lower.includes('missing authorization')
    ) {
        return false;
    }

    if (
        lower.includes('resource_exhausted') ||
        lower.includes('rate limit') ||
        lower.includes('rate_limit') ||
        lower.includes('ratelimit') ||
        lower.includes('too many requests') ||
        lower.includes('insufficient_quota') ||
        lower.includes('quota_exceeded') ||
        lower.includes('quota exceeded') ||
        lower.includes('daily limit') ||
        lower.includes('额度已用尽') ||
        lower.includes('配额已满') ||
        lower.includes('配额耗尽') ||
        lower.includes('今日次数') ||
        lower.includes('已达上限')
    ) {
        return true;
    }

    if (numStatus === 403) {
        if (
            lower.includes('quota') ||
            lower.includes('limit') ||
            lower.includes('exhaust') ||
            lower.includes('exceed') ||
            lower.includes('daily') ||
            lower.includes('额度') ||
            lower.includes('配额') ||
            lower.includes('次数') ||
            lower.includes('上限')
        ) {
            return true;
        }
    }

    return false;
}

/**
 * Build actionable Markdown reminder ONLY when the upstream server returns HTTP 429 / quota exhaustion.
 */
export function buildUpstreamQuotaNoticeText({
    status = 429,
    errorDetail = '',
    statsSnapshot = null,
    routeName = '',
} = {}) {
    const cleanDetail = extractCleanUpstreamErrorSummary(errorDetail, status);
    const s = statsSnapshot || {};
    const c4 = s.c4Count ?? 0;
    const a4 = s.a4Count ?? 0;
    const other = s.otherCount ?? 0;
    const tokText = formatCompactTokens(s.totalTokens ?? 0);
    const pTok = (Number(s.promptTokens) || 0).toLocaleString('en-US');
    const cTok = (Number(s.completionTokens) || 0).toLocaleString('en-US');

    return [
        `### ${UPSTREAM_QUOTA_NOTICE_HEADLINE}`,
        ``,
        `- **Matched Route**: \`${routeName || 'custom-bridge-route'}\` (Upstream returned \`HTTP ${status}\`)`,
        `- **Upstream Error Detail**: \`${cleanDetail}\``,
        `- **Cumulative Telemetry Reference**: 🔥 **4c**: \`${c4}\` reqs · 💎 **4a**: \`${a4}\` reqs · 🧩 **Other**: \`${other}\` reqs · 🪙 **Total Tokens**: \`${tokText}\` (Prompt \`${pTok}\` / Completion \`${cTok}\`)`,
        ``,
        `> 💡 **Tip**: This plugin never pre-blocks requests locally. Rotate to the next API key in your external relay script and resend directly; you can also click **Reset Counters** in the **Tool Bridge** panel to track the new key cleanly.`,
    ].join('\n');
}

export const buildQuotaExhaustedNoticeText = buildUpstreamQuotaNoticeText;

/**
 * Synthesize a valid OpenAI / Gemini HTTP `Response` (SSE or JSON) carrying the upstream 429 reminder
 * so DSH renders the key-rotation prompt cleanly inside the conversation bubble.
 */
export function createSyntheticAssistantNoticeResponse({
    noticeText,
    protocol = 'openai',
    stream = true,
    model = 'custom-route',
    upstreamStatus = 429,
    extraHeaders = {},
}) {
    const id = `chatcmpl-upstream-alert-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const baseHeaders = {
        'cache-control': 'no-store',
        'x-dsh-upstream-quota-alert': '1',
        'x-dsh-upstream-status': String(upstreamStatus),
        ...extraHeaders,
    };

    if (protocol === 'gemini') {
        const geminiObj = {
            candidates: [{
                index: 0,
                content: { role: 'model', parts: [{ text: noticeText }] },
                finishReason: 'STOP',
            }],
        };
        if (stream) {
            const encoder = new TextEncoder();
            const body = new ReadableStream({
                start(controller) {
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify(geminiObj)}\n\n`));
                    controller.close();
                },
            });
            return new Response(body, {
                status: 200,
                headers: {
                    'content-type': 'text/event-stream; charset=utf-8',
                    ...baseHeaders,
                },
            });
        }
        return new Response(JSON.stringify(geminiObj), {
            status: 200,
            headers: {
                'content-type': 'application/json; charset=utf-8',
                ...baseHeaders,
            },
        });
    }

    if (stream) {
        const encoder = new TextEncoder();
        const chunk1 = {
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{
                index: 0,
                delta: { role: 'assistant', content: noticeText },
                finish_reason: null,
            }],
        };
        const chunk2 = {
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{
                index: 0,
                delta: {},
                finish_reason: 'stop',
            }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        };
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk1)}\n\n`));
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk2)}\n\n`));
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                controller.close();
            },
        });
        return new Response(body, {
            status: 200,
            headers: {
                'content-type': 'text/event-stream; charset=utf-8',
                ...baseHeaders,
            },
        });
    }

    const jsonCompletion = {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{
            index: 0,
            message: { role: 'assistant', content: noticeText },
            finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    return new Response(JSON.stringify(jsonCompletion), {
        status: 200,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            ...baseHeaders,
        },
    });
}
