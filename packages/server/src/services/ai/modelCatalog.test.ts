import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { buildModelListEndpoints, detectAvailableModels, extractModelIds, ModelDetectionError } from './modelCatalog';

const SECRET = 'sk-secret-model-detection-key';

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

interface FetchCall {
    url: string;
    authorization: string | undefined;
    apiKeyHeader: string | undefined;
    versionHeader: string | undefined;
}

function captureCalls(t: TestContext, respond: (url: string) => Promise<Response>) {
    const calls: FetchCall[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({
            url,
            authorization: headers['Authorization'],
            apiKeyHeader: headers['x-api-key'],
            versionHeader: headers['anthropic-version'],
        });
        return respond(url);
    });
    return calls;
}

/** 临时改写环境变量，便于验证与对话请求一致的回退行为。 */
async function withEnv(vars: Record<string, string>, run: () => Promise<void>): Promise<void> {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(vars)) {
        previous.set(key, process.env[key]);
        process.env[key] = value;
    }
    try {
        await run();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

test('OpenAI 兼容接口读取模型列表并去重排序', async (t) => {
    const calls = captureCalls(t, async () => jsonResponse({
        data: [{ id: 'zzz-model' }, { id: 'aaa-model' }, { id: 'aaa-model' }],
    }));

    const result = await detectAvailableModels({
        provider: 'openai', apiKey: SECRET, baseUrl: 'https://api.example.com/v1/',
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://api.example.com/v1/models');
    assert.equal(calls[0]!.authorization, `Bearer ${SECRET}`);
    assert.deepEqual(result.models, ['aaa-model', 'zzz-model']);
    assert.equal(result.endpoint, 'https://api.example.com/v1/models');
});

test('地址不含版本段时先试 /v1/models，未命中再回落到 /models', async (t) => {
    const calls = captureCalls(t, async (url) => url.endsWith('/v1/models')
        ? jsonResponse({ error: { message: 'not found' } }, 404)
        : jsonResponse({ models: [{ name: 'deepseek-chat' }] }));

    const result = await detectAvailableModels({
        provider: 'openai', apiKey: SECRET, baseUrl: 'https://relay.example.com',
    });

    assert.deepEqual(calls.map((call) => call.url), [
        'https://relay.example.com/v1/models',
        'https://relay.example.com/models',
    ]);
    assert.deepEqual(result.models, ['deepseek-chat']);
});

test('第一个候选地址返回非 JSON 或 5xx 时继续尝试下一个候选', async (t) => {
    for (const firstResponse of [
        () => new Response('<html>gateway</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
        () => jsonResponse({ error: { message: 'boom' } }, 500),
    ]) {
        const calls = captureCalls(t, async (url) => url.endsWith('/v1/models')
            ? jsonResponse({ data: [{ id: 'recovered-model' }] })
            : firstResponse());

        const result = await detectAvailableModels({
            provider: 'openai', apiKey: SECRET, baseUrl: 'https://relay.example.com/gw',
        });

        assert.deepEqual(calls.map((call) => call.url), [
            'https://relay.example.com/gw/models',
            'https://relay.example.com/gw/v1/models',
        ]);
        assert.deepEqual(result.models, ['recovered-model']);
    }
});

test('鉴权失败时给出可读提示且不泄露密钥', async (t) => {
    captureCalls(t, async () => new Response(`{"error":{"message":"invalid key ${SECRET}"}}`, { status: 401 }));

    await assert.rejects(
        () => detectAvailableModels({ provider: 'openai', apiKey: SECRET, baseUrl: 'https://api.example.com/v1' }),
        (err: unknown) => {
            assert.ok(err instanceof ModelDetectionError);
            assert.equal(err.status, 401);
            assert.equal(err.message.includes(SECRET), false);
            assert.ok(err.message.includes('API Key'));
            return true;
        },
    );
});

test('非鉴权错误返回的响应摘要会抹掉密钥', async (t) => {
    captureCalls(t, async () => jsonResponse({ error: { message: `upstream rejected ${SECRET}` } }, 500));

    await assert.rejects(
        () => detectAvailableModels({ provider: 'openai', apiKey: SECRET, baseUrl: 'https://api.example.com/v1/gw' }),
        (err: unknown) => {
            assert.ok(err instanceof ModelDetectionError);
            assert.equal(err.message.includes(SECRET), false);
            assert.ok(err.message.includes('****'));
            return true;
        },
    );
});

test('缺少 API Key 或地址非法时不发起请求', async (t) => {
    const calls = captureCalls(t, async () => jsonResponse({ data: [] }));

    await withEnv({ OPENAI_API_KEY: '' }, async () => {
        await assert.rejects(
            () => detectAvailableModels({ provider: 'openai' }),
            (err: unknown) => err instanceof ModelDetectionError && err.status === 400,
        );
        await assert.rejects(
            () => detectAvailableModels({ provider: 'openai', apiKey: SECRET, baseUrl: 'ftp://api.example.com/v1' }),
            (err: unknown) => err instanceof ModelDetectionError && err.status === 400,
        );
    });
    assert.equal(calls.length, 0);
});

test('未填写密钥或地址时与对话请求一致地回退到环境变量', async (t) => {
    const calls = captureCalls(t, async () => jsonResponse({ data: [{ id: 'env-model' }] }));

    await withEnv({ OPENAI_API_KEY: 'sk-env-only', OPENAI_BASE_URL: 'https://env.example.com/v1' }, async () => {
        const result = await detectAvailableModels({ provider: 'openai' });
        assert.equal(calls[0]!.url, 'https://env.example.com/v1/models');
        assert.equal(calls[0]!.authorization, 'Bearer sk-env-only');
        assert.deepEqual(result.models, ['env-model']);
    });
});

test('Anthropic 默认使用官方模型列表接口与 x-api-key', async (t) => {
    const calls = captureCalls(t, async () => jsonResponse({
        data: [{ id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' }],
    }));

    const result = await detectAvailableModels({ provider: 'claude', apiKey: SECRET });

    assert.equal(calls[0]!.url, 'https://api.anthropic.com/v1/models');
    assert.equal(calls[0]!.apiKeyHeader, SECRET);
    assert.equal(calls[0]!.versionHeader, '2023-06-01');
    assert.equal(calls[0]!.authorization, undefined);
    assert.deepEqual(result.models, ['claude-sonnet-5-5']);
});

test('Ollama 读取本地已安装模型，不需要密钥', async (t) => {
    const calls = captureCalls(t, async () => jsonResponse({
        models: [{ name: 'qwen3.5:27b', model: 'qwen3.5:27b' }, { name: 'llama3:8b' }],
    }));

    const result = await detectAvailableModels({
        provider: 'ollama', ollamaBaseUrl: 'http://localhost:11434/',
    });

    assert.equal(calls[0]!.url, 'http://localhost:11434/api/tags');
    assert.equal(calls[0]!.authorization, undefined);
    assert.deepEqual(result.models, ['llama3:8b', 'qwen3.5:27b']);
});

test('接口超时会中止请求并提示超时', async (t) => {
    t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
                reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
            });
        });
    });

    await assert.rejects(
        () => detectAvailableModels(
            { provider: 'openai', apiKey: SECRET, baseUrl: 'https://api.example.com/v1' },
            { timeoutMs: 20 },
        ),
        (err: unknown) => err instanceof ModelDetectionError && err.status === 504,
    );
});

test('响应头返回后响应体迟迟不结束也会超时', async (t) => {
    const stalledBody = new ReadableStream<Uint8Array>({ start() { /* 不写入也不关闭 */ } });
    t.mock.method(globalThis, 'fetch', async (): Promise<Response> => new Response(stalledBody));

    const startedAt = Date.now();
    await assert.rejects(
        () => detectAvailableModels(
            { provider: 'openai', apiKey: SECRET, baseUrl: 'https://api.example.com/v1' },
            { timeoutMs: 20 },
        ),
        (err: unknown) => err instanceof ModelDetectionError && err.status === 504,
    );
    assert.ok(Date.now() - startedAt < 5000);
});

test('兼容常见模型列表字段形态', () => {
    assert.deepEqual(extractModelIds({ data: [{ id: 'm2' }, 'm3'] }), ['m2', 'm3']);
    assert.deepEqual(extractModelIds({ model_list: [{ model_name: 'm1' }] }), ['m1']);
    assert.deepEqual(extractModelIds({ result: { models: [{ model: 'm4' }] } }), ['m4']);
    assert.deepEqual(extractModelIds({ data: [{ name: 'GPT-4o', model: 'gpt-4o-2024-08-06' }] }), ['gpt-4o-2024-08-06']);
    assert.deepEqual(extractModelIds({ error: { message: 'boom' } }), []);
    assert.deepEqual(extractModelIds('plain text'), []);
});

test('根对象上的 id 或 name 不作为模型返回', () => {
    assert.deepEqual(extractModelIds({ id: 'req_abc123', object: 'error', message: 'nope' }), []);
    assert.deepEqual(extractModelIds({ name: 'gateway' }), []);
    assert.deepEqual(extractModelIds({ data: [], request_id: 'req_1' }), []);
});

test('模型列表地址按版本段、查询参数与 /models 后缀拼接', () => {
    assert.deepEqual(buildModelListEndpoints('https://api.example.com/v1'), ['https://api.example.com/v1/models']);
    assert.deepEqual(buildModelListEndpoints('https://api.example.com'), [
        'https://api.example.com/v1/models', 'https://api.example.com/models',
    ]);
    assert.deepEqual(buildModelListEndpoints('https://api.example.com/compatible-mode/v1/'), [
        'https://api.example.com/compatible-mode/v1/models',
    ]);
    assert.deepEqual(buildModelListEndpoints('https://api.example.com/v1?api-version=2024-06-01'), [
        'https://api.example.com/v1/models?api-version=2024-06-01',
    ]);
    assert.deepEqual(buildModelListEndpoints('https://api.example.com/v1/models'), [
        'https://api.example.com/v1/models',
    ]);
});
