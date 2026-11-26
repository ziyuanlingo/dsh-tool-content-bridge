import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';

export const PG_CLOUD_INTERNAL_HOST = 'pg-cloud.dsh.internal';

export const DEFAULT_PG_URL_PATTERNS = Object.freeze([
    PG_CLOUD_INTERNAL_HOST,
    'pg-bridge',
    '/pg/',
    ':18802',
]);

export const NON_PG_BYPASS_HOSTS = new Set([
    'vertex-direct.dsh.internal',
    'generativelanguage.googleapis.com',
    'aiplatform.googleapis.com',
    'oauth2.googleapis.com',
    'api.deepseek.com',
    'api.openai.com',
    'api.anthropic.com',
]);

export const NON_PG_LOCAL_PORTS = new Set([
    '4781',  // local vertex compat
    '8317',  // local CLIProxyAPI
    '3080',  // DSH web host
    '3081',  // DSH browser handoff
    '10808', // local proxy
]);

export const DEFAULT_PG_QUOTA_SETTINGS = Object.freeze({
    enforceLimit: true,
    friendlyChatNoticeOnExhausted: true,
    appendLowQuotaTail: true,
    c4Limit: 150,
    c4WarnAt: 135,
    a4Limit: 150,
    a4WarnAt: 135,
    tokenLimit: 20_000_000,
    tokenWarnAt: 18_000_000,
});

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Format local calendar date `YYYY-MM-DD` for daily quota rotation.
 */
export function getLocalDayKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/**
 * Compute short irreversible SHA-256 fingerprint for an API key (never log plaintext keys!).
 */
export function fingerprintApiKey(apiKey) {
    const clean = String(apiKey ?? '').trim();
    if (!clean) return 'empty';
    return createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 12);
}

/**
 * Safe display mask for UI confirmation without leaking middle secret characters.
 */
export function maskApiKey(apiKey) {
    const clean = String(apiKey ?? '').trim();
    if (!clean) return '(未配置)';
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
    if (!trimmed) return { baseUrl: '', origin: '', host: '', basePath: '' };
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
 * Parse two-line relay text (Line 1: BaseURL, Line 2: API Key).
 * Tolerates BOM, CRLF, blank lines, `#` comments, and optional `url=` / `key=` prefixes.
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
            error: '密钥文件为空，需按两行填写：第1行 BaseURL，第2行 API Key',
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            keyFingerprint: 'empty',
            maskedKey: '(未配置)',
        };
    }

    let rawUrlLine = lines[0].replace(/^(?:base_?url|url)\s*[:=]\s*/i, '').trim();
    let rawKeyLine = (lines[1] ?? '').replace(/^(?:api_?key|key|token)\s*[:=]\s*/i, '').trim();

    // If user accidentally pasted Key on line 1 and URL on line 2, swap intelligently
    if (!/^https?:\/\//i.test(rawUrlLine) && /^https?:\/\//i.test(rawKeyLine)) {
        const tmp = rawUrlLine;
        rawUrlLine = rawKeyLine;
        rawKeyLine = tmp;
    }

    const normUrl = normalizeRelayBaseUrl(rawUrlLine);
    if (!normUrl.baseUrl) {
        return {
            valid: false,
            error: '第1行 BaseURL 格式无效（需以 http:// 或 https:// 开头）',
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            keyFingerprint: 'empty',
            maskedKey: '(未配置)',
        };
    }
    if (!rawKeyLine) {
        return {
            valid: false,
            error: '缺少第2行 API Key',
            baseUrl: normUrl.baseUrl,
            host: normUrl.host,
            hostname: normUrl.hostname,
            apiKey: '',
            keyFingerprint: 'empty',
            maskedKey: '(未配置)',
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
        keyFingerprint: fingerprintApiKey(rawKeyLine),
        maskedKey: maskApiKey(rawKeyLine),
    };
}

/**
 * Dynamically hot-read the external two-line relay credential file on every request.
 * Zero restart required when switching accounts!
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
            fileLabel: './pg-relay-key.txt',
            error: '尚未配置外部密钥文件路径 (keyFilePath)',
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            keyFingerprint: 'unconfigured',
            maskedKey: '(未配置)',
        };
    }

    const fileLabel = basename(resolvedPath);
    if (!existsSync(resolvedPath)) {
        return {
            configured: true,
            exists: false,
            valid: false,
            fileLabel,
            error: `未找到密钥文件 (${fileLabel})`,
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            keyFingerprint: 'missing',
            maskedKey: '(文件不存在)',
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
            error: `读取密钥文件失败: ${err instanceof Error ? err.message : String(err)}`,
            baseUrl: '',
            host: '',
            hostname: '',
            apiKey: '',
            keyFingerprint: 'read_error',
            maskedKey: '(读取异常)',
        };
    }
}

/**
 * Atomically write new BaseURL + API Key into the hot-reload credential file.
 */
export async function writePgRelayCredentials(keyFilePath, input = {}) {
    if (typeof keyFilePath !== 'string' || !keyFilePath.trim()) {
        throw new Error('当前未配置外部密钥文件路径 (keyFilePath)，请先在配置中指定保存路径');
    }
    const targetPath = resolve(keyFilePath.trim());
    let nextBaseUrl = '';
    let nextApiKey = '';

    if (typeof input.rawText === 'string' && input.rawText.trim()) {
        const parsed = parsePgRelayText(input.rawText);
        if (!parsed.valid) {
            throw new Error(parsed.error || '两行账号内容格式无效');
        }
        nextBaseUrl = parsed.baseUrl;
        nextApiKey = parsed.apiKey;
    } else {
        const existing = readPgRelayCredentials(targetPath);
        const rawUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim()
            ? input.baseUrl.trim()
            : existing.baseUrl;
        const normUrl = normalizeRelayBaseUrl(rawUrl);
        if (!normUrl.baseUrl) {
            throw new Error('请输入有效的云反代 BaseURL（如 https://...）');
        }
        nextBaseUrl = normUrl.baseUrl;
        nextApiKey = typeof input.apiKey === 'string' && input.apiKey.trim()
            ? input.apiKey.trim()
            : existing.apiKey;
        if (!nextApiKey) {
            throw new Error('请输入有效的云反代 API Key');
        }
    }

    await mkdir(dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
    const fileContent = `${nextBaseUrl}\n${nextApiKey}\n`;
    await writeFile(tmpPath, fileContent, 'utf8');
    await rename(tmpPath, targetPath);
    return readPgRelayCredentials(targetPath);
}

/**
 * Rewrite `https://pg-cloud.dsh.internal/v1/...` (or direct relay URL) to `<relay.baseUrl>/v1/...`.
 */
export function buildPgRelayUpstreamUrl(incomingUrlObj, relayInfo) {
    const incomingPath = incomingUrlObj.pathname || '/v1/chat/completions';
    const base = relayInfo.baseUrl.replace(/\/+$/, '');
    const normalizedPath = incomingPath.startsWith('/') ? incomingPath : `/${incomingPath}`;
    return `${base}${normalizedPath}${incomingUrlObj.search || ''}`;
}

function matchExplicitPgPattern(urlString, patterns = DEFAULT_PG_URL_PATTERNS) {
    if (!urlString || !Array.isArray(patterns) || patterns.length === 0) return null;
    const lowerUrl = String(urlString).toLowerCase();
    for (const rawPat of patterns) {
        const pat = String(rawPat ?? '').trim();
        if (!pat) continue;
        if (pat.startsWith('/') && pat.lastIndexOf('/') > 1) {
            const lastSlash = pat.lastIndexOf('/');
            const body = pat.slice(1, lastSlash);
            const flags = pat.slice(lastSlash + 1) || 'i';
            try {
                if (new RegExp(body, flags).test(urlString)) return pat;
            } catch { /* ignore invalid regex */ }
        } else if (lowerUrl.includes(pat.toLowerCase())) {
            return pat;
        }
    }
    return null;
}

/**
 * Strict PG Physical Isolation Router:
 * Determines if an outgoing URL is a dedicated PG gateway or an ordinary non-PG channel
 * that MUST be 100% physically bypassed in `pg_only` mode.
 */
export function resolvePgRouteDecision(urlObj, config = {}, relayInfo = null) {
    if (!urlObj) {
        return { isPgTarget: false, rewriteToRelay: false, reason: 'invalid-url' };
    }

    const hostname = (urlObj.hostname || '').toLowerCase();
    const host = (urlObj.host || '').toLowerCase();
    const port = urlObj.port || '';

    // 1. Built-in DSH PG dedicated virtual route: always PG & always rewrite via hot-read key file
    if (hostname === PG_CLOUD_INTERNAL_HOST) {
        return {
            isPgTarget: true,
            rewriteToRelay: true,
            trackCloudQuota: true,
            reason: 'pg-cloud-internal',
        };
    }

    // 2. Hard protection for all known ordinary non-PG channels (Vertex Direct, Local CLIProxy, Google AIS, DeepSeek, etc.)
    if (
        NON_PG_BYPASS_HOSTS.has(hostname) ||
        hostname.endsWith('.googleapis.com') ||
        ((hostname === '127.0.0.1' || hostname === 'localhost') && NON_PG_LOCAL_PORTS.has(port))
    ) {
        return {
            isPgTarget: false,
            rewriteToRelay: false,
            trackCloudQuota: false,
            reason: 'non-pg-ordinary-channel',
        };
    }

    // 3. Direct match against the live cloud relay domain from the configured key file
    if (relayInfo?.valid && relayInfo.host && host === relayInfo.host) {
        return {
            isPgTarget: true,
            rewriteToRelay: true,
            trackCloudQuota: true,
            reason: 'pg-cloud-relay-host',
        };
    }

    // 4. Explicit local/custom PG bridge patterns (e.g. `:18802`, `pg-bridge`, `/pg/`)
    const matchedPat = matchExplicitPgPattern(urlObj.href, config?.urlPatterns ?? DEFAULT_PG_URL_PATTERNS);
    if (matchedPat) {
        return {
            isPgTarget: true,
            rewriteToRelay: false,
            trackCloudQuota: Boolean(config?.trackQuotaOnCustomPatterns),
            reason: `pg-pattern:${matchedPat}`,
        };
    }

    return {
        isPgTarget: false,
        rewriteToRelay: false,
        trackCloudQuota: false,
        reason: 'non-pg-unmatched',
    };
}

/**
 * Classify PG model ID into `c4` (Carbon / 4c), `a4` (Argon / 4a), or `other`.
 */
export function classifyPgModelBucket(modelId) {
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

export function normalizePgQuotaSettings(raw = {}) {
    const src = isPlainObject(raw) ? raw : {};
    const posInt = (val, fallback) => {
        const n = Number(val);
        return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
    };
    const c4Limit = posInt(src.c4Limit, DEFAULT_PG_QUOTA_SETTINGS.c4Limit);
    const a4Limit = posInt(src.a4Limit, DEFAULT_PG_QUOTA_SETTINGS.a4Limit);
    const tokenLimit = posInt(src.tokenLimit, DEFAULT_PG_QUOTA_SETTINGS.tokenLimit);

    return {
        enforceLimit: src.enforceLimit !== false,
        friendlyChatNoticeOnExhausted: src.friendlyChatNoticeOnExhausted !== false,
        appendLowQuotaTail: src.appendLowQuotaTail !== false,
        c4Limit,
        c4WarnAt: Math.min(c4Limit, posInt(src.c4WarnAt, Math.max(1, Math.floor(c4Limit * 0.9)))),
        a4Limit,
        a4WarnAt: Math.min(a4Limit, posInt(src.a4WarnAt, Math.max(1, Math.floor(a4Limit * 0.9)))),
        tokenLimit,
        tokenWarnAt: Math.min(tokenLimit, posInt(src.tokenWarnAt, Math.max(1, Math.floor(tokenLimit * 0.9)))),
    };
}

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

export function evaluateAccountQuota(entry, rawSettings = DEFAULT_PG_QUOTA_SETTINGS) {
    const q = normalizePgQuotaSettings(rawSettings);
    const c4Count = Number(entry?.c4Count) || 0;
    const a4Count = Number(entry?.a4Count) || 0;
    const otherCount = Number(entry?.otherCount) || 0;
    const totalTokens = Number(entry?.totalTokens) || 0;
    const upstreamExhausted = Boolean(entry?.upstreamExhausted);

    const c4Reached = c4Count >= q.c4Limit;
    const a4Reached = a4Count >= q.a4Limit;
    const tokenReached = totalTokens >= q.tokenLimit;

    // Crucial rule: ANY single threshold reached marks the account exhausted for today!
    const exhausted = c4Reached || a4Reached || tokenReached || upstreamExhausted;

    const reasons = [];
    if (c4Reached) reasons.push(`4c 条数已满 (${c4Count}/${q.c4Limit})`);
    if (a4Reached) reasons.push(`4a 条数已满 (${a4Count}/${q.a4Limit})`);
    if (tokenReached) reasons.push(`总 Token 已达上限 (${formatCompactTokens(totalTokens)} / ${(q.tokenLimit / 1_000_000).toFixed(0)}M)`);
    if (upstreamExhausted) reasons.push(`上游返回配额耗尽/限流 (${entry?.lastError || '429/403'})`);

    const c4Near = !c4Reached && c4Count >= q.c4WarnAt;
    const a4Near = !a4Reached && a4Count >= q.a4WarnAt;
    const tokenNear = !tokenReached && totalTokens >= q.tokenWarnAt;
    const nearLimit = !exhausted && (c4Near || a4Near || tokenNear);

    const warnReasons = [];
    if (c4Near) warnReasons.push(`4c 接近上限 (${c4Count}/${q.c4Limit})`);
    if (a4Near) warnReasons.push(`4a 接近上限 (${a4Count}/${q.a4Limit})`);
    if (tokenNear) warnReasons.push(`总 Token 接近上限 (${(totalTokens / 1_000_000).toFixed(2)}M/${(q.tokenLimit / 1_000_000).toFixed(0)}M)`);

    return {
        exhausted,
        nearLimit,
        c4Reached,
        a4Reached,
        tokenReached,
        upstreamExhausted,
        reasons,
        warnReasons,
        c4Pct: Math.min(100, Number(((c4Count / q.c4Limit) * 100).toFixed(1))),
        a4Pct: Math.min(100, Number(((a4Count / q.a4Limit) * 100).toFixed(1))),
        tokenPct: Math.min(100, Number(((totalTokens / q.tokenLimit) * 100).toFixed(2))),
        c4Count,
        a4Count,
        otherCount,
        totalTokens,
        limits: q,
    };
}

/**
 * Persistent per-account (SHA-256 fingerprint + local date) quota ledger.
 */
export class PgQuotaLedger {
    constructor(ledgerFilePath) {
        this.filePath = resolve(ledgerFilePath);
        this.data = {
            schemaVersion: 1,
            updatedAt: new Date().toISOString(),
            accounts: {},
        };
        this._loadSync();
    }

    _loadSync() {
        if (!existsSync(this.filePath)) return;
        try {
            const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
            if (isPlainObject(parsed) && isPlainObject(parsed.accounts)) {
                this.data = {
                    schemaVersion: 1,
                    updatedAt: parsed.updatedAt || new Date().toISOString(),
                    accounts: parsed.accounts,
                };
            }
        } catch { /* keep clean state on corrupted file */ }
    }

    _saveSync() {
        this.data.updatedAt = new Date().toISOString();
        mkdirSync(dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${randomUUID()}.tmp`;
        writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
        renameSync(tmp, this.filePath);
    }

    async save() {
        this.data.updatedAt = new Date().toISOString();
        await mkdir(dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
        await rename(tmp, this.filePath);
    }

    makeSlotKey(keyFingerprint, dayKey = getLocalDayKey()) {
        return `${dayKey}:${keyFingerprint || 'unknown'}`;
    }

    getOrCreateEntry(relayInfo, dayKey = getLocalDayKey()) {
        const fp = relayInfo?.keyFingerprint || 'unknown';
        const slotKey = this.makeSlotKey(fp, dayKey);
        if (!isPlainObject(this.data.accounts[slotKey])) {
            this.data.accounts[slotKey] = {
                date: dayKey,
                keyFingerprint: fp,
                maskedKey: relayInfo?.maskedKey || '(未知)',
                baseUrl: relayInfo?.baseUrl || '',
                c4Count: 0,
                a4Count: 0,
                otherCount: 0,
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                estimatedRequests: 0,
                upstreamExhausted: false,
                lastError: null,
                lastModel: null,
                updatedAt: new Date().toISOString(),
            };
        } else {
            const cur = this.data.accounts[slotKey];
            if (relayInfo?.maskedKey) cur.maskedKey = relayInfo.maskedKey;
            if (relayInfo?.baseUrl) cur.baseUrl = relayInfo.baseUrl;
        }
        return this.data.accounts[slotKey];
    }

    recordSuccess({ relayInfo, model, usage, estimatedFallbackTokens = 0, dayKey = getLocalDayKey() }) {
        const entry = this.getOrCreateEntry(relayInfo, dayKey);
        const bucket = classifyPgModelBucket(model);
        if (bucket === 'c4') entry.c4Count = (Number(entry.c4Count) || 0) + 1;
        else if (bucket === 'a4') entry.a4Count = (Number(entry.a4Count) || 0) + 1;
        else entry.otherCount = (Number(entry.otherCount) || 0) + 1;

        let addedTotal = 0;
        if (isPlainObject(usage)) {
            const pTok = Math.max(0, Math.floor(Number(usage.prompt_tokens ?? usage.promptTokenCount ?? 0) || 0));
            const cTok = Math.max(0, Math.floor(Number(usage.completion_tokens ?? usage.candidatesTokenCount ?? 0) || 0));
            const tTok = Math.max(0, Math.floor(Number(usage.total_tokens ?? usage.totalTokenCount ?? (pTok + cTok)) || 0));
            addedTotal = tTok > 0 ? tTok : (pTok + cTok);
            entry.promptTokens = (Number(entry.promptTokens) || 0) + pTok;
            entry.completionTokens = (Number(entry.completionTokens) || 0) + cTok;
        }
        if (addedTotal <= 0 && estimatedFallbackTokens > 0) {
            addedTotal = Math.max(1, Math.floor(estimatedFallbackTokens));
            entry.estimatedRequests = (Number(entry.estimatedRequests) || 0) + 1;
        }

        entry.totalTokens = (Number(entry.totalTokens) || 0) + addedTotal;
        entry.lastModel = model || entry.lastModel;
        entry.updatedAt = new Date().toISOString();
        this._saveSync();
        return { entry: structuredClone(entry), bucket, addedTokens: addedTotal };
    }

    markUpstreamExhausted({ relayInfo, status, errorDetail, dayKey = getLocalDayKey() }) {
        const entry = this.getOrCreateEntry(relayInfo, dayKey);
        entry.upstreamExhausted = true;
        entry.lastError = `HTTP ${status}${errorDetail ? `: ${String(errorDetail).slice(0, 160)}` : ''}`;
        entry.updatedAt = new Date().toISOString();
        this._saveSync();
        return structuredClone(entry);
    }

    async adjustEntry(relayInfo, patch = {}, dayKey = getLocalDayKey()) {
        const entry = this.getOrCreateEntry(relayInfo, dayKey);
        const nonNeg = (v, cur) => {
            if (v === undefined || v === null || v === '') return cur;
            const n = Number(v);
            return Number.isFinite(n) && n >= 0 ? Math.floor(n) : cur;
        };
        entry.c4Count = nonNeg(patch.c4Count, entry.c4Count);
        entry.a4Count = nonNeg(patch.a4Count, entry.a4Count);
        entry.otherCount = nonNeg(patch.otherCount, entry.otherCount);
        entry.totalTokens = nonNeg(patch.totalTokens, entry.totalTokens);
        if (typeof patch.upstreamExhausted === 'boolean') {
            entry.upstreamExhausted = patch.upstreamExhausted;
            if (!patch.upstreamExhausted) entry.lastError = null;
        }
        entry.updatedAt = new Date().toISOString();
        await this.save();
        return structuredClone(entry);
    }

    listTodayAccounts(dayKey = getLocalDayKey()) {
        return Object.values(this.data.accounts)
            .filter(item => item?.date === dayKey)
            .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    }
}

/**
 * Inspect an upstream non-200 error body + status to tell if the relay account quota is exhausted.
 */
export function isUpstreamQuotaExhaustedError(status, errorBodyText = '') {
    if (status === 429 || status === 402) return true;
    const lower = String(errorBodyText ?? '').toLowerCase();
    if (status === 403) {
        return true;
    }
    if (
        lower.includes('insufficient_quota') ||
        lower.includes('quota_exceeded') ||
        lower.includes('daily limit') ||
        lower.includes('额度已用尽') ||
        lower.includes('配额已满') ||
        lower.includes('今日次数')
    ) {
        return true;
    }
    return false;
}

/**
 * Build user-friendly Markdown notice for DSH chat stream when the active PG account hits daily limits.
 */
export function buildQuotaExhaustedNoticeText({ relayInfo, quotaStatus, fileLabel = 'pg-relay-key.txt', extraReason = '' }) {
    const q = quotaStatus.limits;
    const reasonLine = extraReason
        ? extraReason
        : (quotaStatus.reasons.length > 0 ? quotaStatus.reasons.join('；') : '达到单号每日安全阈值');

    return [
        `### 🚨 ☁️ PG 云反代当前账号今日配额已满提醒`,
        ``,
        `当前正在使用的云反代账号（掩码：\`${relayInfo?.maskedKey || '未知'}\` · 指纹：\`#${relayInfo?.keyFingerprint || 'unknown'}\`）已触发换号阈值，为保护账号与对话完整性已暂停向该号继续发请求：`,
        `- **触发原因**：**${reasonLine}**`,
        `- **🔥 4c (Carbon) 今日已用**：\`${quotaStatus.c4Count} / ${q.c4Limit}\` 条`,
        `- **💎 4a (Argon) 今日已用**：\`${quotaStatus.a4Count} / ${q.a4Limit}\` 条`,
        `- **🪙 今日累计总 Token**：\`${formatCompactTokens(quotaStatus.totalTokens)} / ${(q.tokenLimit / 1_000_000).toFixed(0)}.00M\``,
        ``,
        `> 💡 **免重启秒级换号方法（任选其一，立即生效）**：`,
        `> 1. 直接打开并修改保存密钥文件 \`${fileLabel}\`（第 1 行填反代地址，第 2 行填下一个账号的 API Key）；`,
        `> 2. 或者点击工作台侧边栏 / 对话顶栏 **「🛡️ PG桥接台」**，在顶部配额卡片点击 **「🔑 一键换号」** 粘贴下一个账号保存即可继续对话。`,
    ].join('\n');
}

/**
 * Build a gentle 1-line tail reminder when an account is approaching (>= 90%) its daily quota.
 */
export function buildLowQuotaTailText({ relayInfo, quotaStatus, fileLabel = 'pg-relay-key.txt' }) {
    const q = quotaStatus.limits;
    return `\n\n---\n> 💡 **PG 云反代余量提醒**（账号 \`#${relayInfo?.keyFingerprint || ''}\`）：今日已用 **4c: ${quotaStatus.c4Count}/${q.c4Limit}** · **4a: ${quotaStatus.a4Count}/${q.a4Limit}** · **Token: ${(quotaStatus.totalTokens / 1_000_000).toFixed(2)}M/${(q.tokenLimit / 1_000_000).toFixed(0)}M**，快接近单号上限，随时可更新 \`${fileLabel}\` 或在「🛡️ PG桥接台」免重启换号。`;
}

/**
 * Synthesize a valid OpenAI / Gemini HTTP `Response` (SSE or JSON) carrying a friendly assistant notice
 * so DSH renders the account-switch prompt cleanly inside the conversation bubble.
 */
export function createSyntheticAssistantNoticeResponse({
    noticeText,
    protocol = 'openai',
    stream = true,
    model = 'pg-cloud',
    extraHeaders = {},
}) {
    const id = `chatcmpl-pg-quota-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);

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
                    'cache-control': 'no-store',
                    'x-dsh-pg-quota-exhausted': '1',
                    ...extraHeaders,
                },
            });
        }
        return new Response(JSON.stringify(geminiObj), {
            status: 200,
            headers: {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
                'x-dsh-pg-quota-exhausted': '1',
                ...extraHeaders,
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
                'cache-control': 'no-store',
                'x-dsh-pg-quota-exhausted': '1',
                ...extraHeaders,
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
            'cache-control': 'no-store',
            'x-dsh-pg-quota-exhausted': '1',
            ...extraHeaders,
        },
    });
}
