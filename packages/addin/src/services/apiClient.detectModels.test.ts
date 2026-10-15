import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiClient } from './apiClient';

test('detectModels 把接口地址与密钥交给本地后端，并过滤无效返回值', async (t) => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
        sent.push({ url: String(input), body: JSON.parse(String(options?.body)) as Record<string, unknown> });
        return Response.json({
            provider: 'openai',
            endpoint: 'https://api.example.com/v1/models',
            models: ['mimo-v2.6-pro', '   ', 42, 'mimo-v2.6-flash'],
        });
    });

    const result = await apiClient.detectModels({
        provider: 'openai', apiKey: 'sk-test-key', baseUrl: 'https://api.example.com/v1',
    }, 'https://localhost:3000/');

    assert.equal(sent[0]?.url, 'https://localhost:3000/api/models/detect');
    assert.deepEqual(sent[0]?.body, {
        provider: 'openai', apiKey: 'sk-test-key', baseUrl: 'https://api.example.com/v1',
    });
    assert.deepEqual(result.models, ['mimo-v2.6-pro', 'mimo-v2.6-flash']);
    assert.equal(result.endpoint, 'https://api.example.com/v1/models');
});

test('detectModels 原样透出后端错误信息', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json(
        { error: 'API Key 无效、已过期或无权访问模型列表（HTTP 401）。' }, { status: 401 },
    ));

    await assert.rejects(
        () => apiClient.detectModels({ provider: 'openai', apiKey: 'sk-bad' }, 'https://localhost:3000'),
        /API Key 无效/,
    );
});

test('detectModels 在后端不可用时给出可操作提示', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });

    await assert.rejects(
        () => apiClient.detectModels({ provider: 'ollama' }, 'https://localhost:3000'),
        /无法连接本地后端服务/,
    );
});
