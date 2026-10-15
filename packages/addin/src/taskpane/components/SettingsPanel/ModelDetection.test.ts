import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ModelDetection from './ModelDetection';

test('模型检测面板在点击前不发起任何请求', (t) => {
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('Failed to fetch'); });

    const html = renderToStaticMarkup(React.createElement(ModelDetection, {
        provider: 'openai',
        serverUrl: 'https://localhost:3000',
        getConfig: () => ({ apiKey: 'sk-test-key', baseUrl: 'https://api.example.com/v1' }),
        onPick: () => {},
    }));

    assert.equal(requests, 0);
    assert.ok(html.includes('id="detect-models"'));
    assert.ok(html.includes('检测可用模型'));
    assert.equal(html.includes('id="detected-models"'), false);
});
