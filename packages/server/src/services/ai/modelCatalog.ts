/**
 * 可用模型检测：按用户填写的接口地址与 API Key 请求厂商的模型列表接口。
 * 只做只读的 GET /models（Ollama 为 GET /api/tags），不发送任何生成请求。
 */

export type DetectedProvider = 'claude' | 'openai' | 'ollama';

export interface ModelDetectionRequest {
    provider: DetectedProvider;
    apiKey?: string | undefined;
    baseUrl?: string | undefined;        // OpenAI / Anthropic 兼容接口地址
    ollamaBaseUrl?: string | undefined;  // Ollama 服务地址
}

export interface ModelDetectionResult {
    provider: DetectedProvider;
    endpoint: string;                    // 实际命中的地址（已去除查询参数与凭据）
    models: string[];
}

export interface ModelDetectionOptions {
    timeoutMs?: number | undefined;
}

export class ModelDetectionError extends Error {
    readonly status: number;
    /** 地址形态不符（400/404/405/5xx、非 JSON 响应）时允许换下一个候选地址重试 */
    readonly retryable: boolean;

    constructor(message: string, status = 502, retryable = false) {
        super(message);
        this.name = 'ModelDetectionError';
        this.status = status;
        this.retryable = retryable;
    }
}

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_MODELS = 500;
const DETAIL_LIMIT = 200;
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434';

function stripTrailingSlashes(value: string): string {
    return value.trim().replace(/\/+$/, '');
}

/** 只接受完整的 http(s) 地址，避免把任意协议或空地址传下去。 */
function validateHttpBase(raw: string): string {
    const cleaned = stripTrailingSlashes(raw);
    let parsed: URL;
    try {
        parsed = new URL(cleaned);
    } catch {
        throw new ModelDetectionError('接口地址格式不正确，请填写完整的 http(s) 地址。', 400);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ModelDetectionError('接口地址只支持 http 或 https。', 400);
    }
    return cleaned;
}

function envValue(name: string): string {
    const value = process.env[name];
    return typeof value === 'string' ? value.trim() : '';
}

function lastPathSegment(base: string): string {
    try {
        const segments = new URL(base).pathname.split('/').filter(Boolean);
        return segments[segments.length - 1] ?? '';
    } catch {
        return '';
    }
}

/** 在地址尾部拼接路径，保留查询参数（如 Azure 的 api-version），丢弃 fragment 与 URL 中的凭据。 */
function joinModelPath(base: string, suffix: string): string {
    try {
        const parsed = new URL(base);
        return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${suffix}${parsed.search}`;
    } catch {
        return `${base}${suffix}`;
    }
}

/** 依次尝试的模型列表地址；地址已带版本段或已指向 /models 时不再重复追加。 */
export function buildModelListEndpoints(base: string): string[] {
    const trimmed = stripTrailingSlashes(base);
    const lastSegment = lastPathSegment(trimmed);
    if (/^models$/i.test(lastSegment)) return [trimmed];
    if (/^v\d+[a-z0-9]*$/i.test(lastSegment)) return [joinModelPath(trimmed, '/models')];
    if (lastSegment === '') return [joinModelPath(trimmed, '/v1/models'), joinModelPath(trimmed, '/models')];
    return [joinModelPath(trimmed, '/models'), joinModelPath(trimmed, '/v1/models')];
}

function buildHeaders(provider: DetectedProvider, apiKey: string): Record<string, string> {
    if (provider === 'claude') {
        return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
    }
    return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

/** 去掉查询参数与凭据，避免把可能夹带密钥的地址返回给前端或写进日志。 */
function sanitizeEndpoint(raw: string): string {
    try {
        const parsed = new URL(raw);
        return `${parsed.origin}${parsed.pathname}`;
    } catch {
        return raw;
    }
}

/** 错误信息里只保留截断后的响应摘要，并抹掉 API Key。 */
function sanitizeDetail(body: string, apiKey: string): string {
    const collapsed = body.replace(/\s+/g, ' ').trim();
    const masked = apiKey ? collapsed.split(apiKey).join('****') : collapsed;
    return masked.slice(0, DETAIL_LIMIT);
}

function describeStatus(status: number, detail: string): string {
    if (status === 401 || status === 403) return `API Key 无效、已过期或无权访问模型列表（HTTP ${status}）。`;
    if (status === 429) return '请求过于频繁或额度不足（HTTP 429），请稍后再试。';
    if (status === 404 || status === 405) return `该地址没有提供模型列表接口（HTTP ${status}），可在下方手动填写模型名称。`;
    return `接口返回 HTTP ${status}${detail ? `：${detail}` : ''}。`;
}

/**
 * 兼容 data / models / model_list 等常见字段形态。
 * 只从列表条目里取模型标识，根对象上的 id / name 视为请求编号或信封字段，不作为模型返回。
 */
export function extractModelIds(payload: unknown): string[] {
    const found = new Set<string>();
    const visit = (value: unknown, depth: number): void => {
        if (value == null || depth > 4 || found.size >= MAX_MODELS) return;
        if (typeof value === 'string') {
            if (depth > 0 && value.trim()) found.add(value.trim());
            return;
        }
        if (Array.isArray(value)) {
            for (const item of value) visit(item, depth + 1);
            return;
        }
        if (typeof value !== 'object') return;
        const record = value as Record<string, unknown>;
        if (depth > 0) {
            for (const key of ['id', 'model', 'model_name', 'name']) {
                const candidate = record[key];
                if (typeof candidate === 'string' && candidate.trim()) {
                    found.add(candidate.trim());
                    break;
                }
            }
        }
        for (const key of ['data', 'models', 'model_list', 'result', 'items']) {
            if (key in record) visit(record[key], depth + 1);
        }
    };
    visit(payload, 0);
    return [...found].sort((a, b) => a.localeCompare(b)).slice(0, MAX_MODELS);
}

/**
 * 读取响应体，并与超时信号赛跑：即使底层响应体不因 abort 而结束，也不会永久挂起。
 */
async function readBodyText(response: Response, signal: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const onAbort = () => reject(new Error('request timed out'));
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        response.text().then(
            (text) => { signal.removeEventListener('abort', onAbort); resolve(text); },
            (err: unknown) => { signal.removeEventListener('abort', onAbort); reject(err); },
        );
    });
}

/** 请求与读取响应体共用同一个超时窗口，避免响应头返回后卡在响应体。 */
async function requestModelList(
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
): Promise<{ response: Response; body: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { method: 'GET', headers, signal: controller.signal });
        const body = await readBodyText(response, controller.signal);
        return { response, body };
    } catch (err) {
        // 响应体读取阶段的失败未必是 AbortError 命名，但超时已触发时一律按超时上报。
        if (controller.signal.aborted) {
            throw Object.assign(new Error('request timed out'), { name: 'AbortError' });
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

async function fetchModelList(
    provider: DetectedProvider,
    endpoint: string,
    apiKey: string,
    timeoutMs: number,
): Promise<ModelDetectionResult> {
    const startedAt = Date.now();
    let response: Response;
    let body: string;
    try {
        ({ response, body } = await requestModelList(endpoint, buildHeaders(provider, apiKey), timeoutMs));
    } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
            throw new ModelDetectionError(`请求超时（${Math.round(timeoutMs / 1000)} 秒），接口未返回完整的模型列表。`, 504);
        }
        throw new ModelDetectionError('无法连接该接口地址，请检查地址填写与网络连接后重试。', 502);
    }

    if (!response.ok) {
        const retryable = response.status === 400 || response.status === 404
            || response.status === 405 || response.status >= 500;
        const status = response.status === 404 || response.status === 405 ? 404 : response.status;
        throw new ModelDetectionError(describeStatus(response.status, sanitizeDetail(body, apiKey)), status, retryable);
    }

    let payload: unknown;
    try {
        payload = JSON.parse(body);
    } catch {
        throw new ModelDetectionError('接口返回的不是 JSON，无法解析模型列表。', 502, true);
    }

    const models = extractModelIds(payload);
    if (models.length === 0) {
        throw new ModelDetectionError('接口未返回任何模型，可在下方手动填写模型名称。', 404, true);
    }

    console.log('[ModelDetect] 模型列表获取成功', {
        provider, modelCount: models.length, elapsedMs: Date.now() - startedAt,
    });
    return { provider, endpoint: sanitizeEndpoint(endpoint), models };
}

/**
 * 检测指定接口可用的模型列表。
 * OpenAI / Anthropic 兼容接口会依次尝试带版本段与不带版本段的地址，Ollama 读取本地已安装模型。
 * 与对话请求一致：未填写密钥或地址时回退到环境变量。
 */
export async function detectAvailableModels(
    request: ModelDetectionRequest,
    options: ModelDetectionOptions = {},
): Promise<ModelDetectionResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    if (request.provider === 'ollama') {
        const base = validateHttpBase(
            request.ollamaBaseUrl?.trim() || envValue('OLLAMA_BASE_URL') || DEFAULT_OLLAMA_BASE_URL,
        );
        return fetchModelList('ollama', `${base}/api/tags`, '', timeoutMs);
    }

    const apiKey = (request.apiKey ?? '').trim()
        || envValue(request.provider === 'claude' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');
    if (!apiKey) {
        throw new ModelDetectionError('请先填写 API Key，再检测可用模型。', 400);
    }

    const envBase = request.provider === 'claude' ? '' : envValue('OPENAI_BASE_URL');
    const fallbackBase = request.provider === 'claude' ? DEFAULT_ANTHROPIC_BASE_URL : DEFAULT_OPENAI_BASE_URL;
    const base = validateHttpBase(request.baseUrl?.trim() || envBase || fallbackBase);
    const endpoints = buildModelListEndpoints(base);

    let lastError: unknown;
    for (let index = 0; index < endpoints.length; index++) {
        const endpoint = endpoints[index]!;
        try {
            return await fetchModelList(request.provider, endpoint, apiKey, timeoutMs);
        } catch (err) {
            lastError = err;
            const canRetry = err instanceof ModelDetectionError && err.retryable;
            if (!canRetry || index === endpoints.length - 1) throw err;
        }
    }
    throw lastError instanceof Error ? lastError : new ModelDetectionError('检测模型失败。');
}
