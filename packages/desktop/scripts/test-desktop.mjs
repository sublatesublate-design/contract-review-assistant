import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import forge from 'node-forge';

const exe = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL('../out/ContractReviewAssistant.exe', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cra-test-'));
const state = path.join(tmp, 'ContractReviewAssistant');
const certs = path.join(state, 'certs');
let child;
try {
    fs.mkdirSync(certs, { recursive: true });
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.validity.notAfter = new Date(Date.now() + 3600000);
    cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    const ca = forge.pki.certificateToPem(cert);
    fs.writeFileSync(path.join(certs, 'localhost.crt'), ca);
    fs.writeFileSync(path.join(certs, 'localhost.key'), forge.pki.privateKeyToPem(keys.privateKey));
    const fixture = path.join(tmp, 'fixture.cjs');
    fs.writeFileSync(fixture, `
        require('node:readline').createInterface({input: process.stdin}).on('line', line => {
            const {id, method, params} = JSON.parse(line);
            if (id === undefined) return;
            const result = method === 'initialize'
                ? {protocolVersion: params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name:'local', version:'1'}}
                : {tools:[{name:'sample',description:'fixture',inputSchema:{type:'object',properties:{}}}]};
            console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
        });`);
    fs.writeFileSync(path.join(state, 'mcp-servers.json'), JSON.stringify([{
        id: 'local', name: 'fixture', transport: 'stdio', command: process.execPath, args: [fixture], enabled: true,
    }]));
    const socket = net.createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    socket.close();
    await once(socket, 'close');
    child = spawn(exe, [], { cwd: tmp, stdio: 'inherit', env: { ...process.env, APPDATA: tmp, CRA_DESKTOP_PORT: String(port) } });
    const get = route => new Promise((resolve, reject) => {
        https.get({ hostname: '127.0.0.1', port, path: route, ca, signal: AbortSignal.timeout(3000) }, res => {
            let data = '';
            res.setEncoding('utf8').on('data', s => data += s).on('end', () => {
                if (res.statusCode === 200 && data.length) resolve(data);
                else reject(new Error(`${route} returned ${res.statusCode}`));
            });
        }).on('error', reject);
    });
    for (let i = 0; i < 60; i++) {
        assert.equal(child.exitCode, null, 'Desktop process exited');
        try {
            if (JSON.parse(await get('/api/mcp/tools')).some(t => t.originalName === 'sample')) break;
        } catch (err) { if (err.code !== 'ECONNREFUSED') throw err; }
        await delay(200);
    }
    assert.equal(JSON.parse(await get('/health')).status, 'ok');
    assert.equal(JSON.parse(await get('/api/mcp/tools'))[0]?.originalName, 'sample');
    for (const page of ['/taskpane.html', '/taskpane-wps.html', '/wps-addin/index.html']) {
        const html = await get(page);
        assert.match(html, /<html/i);
        for (const [, src] of html.matchAll(/(?:src|href)="([^"#:?]+\.(?:js|css))"/gi)) {
            await get(new URL(src, `https://localhost${page}`).pathname);
        }
    }
    console.log('Passed desktop HTTPS, Word/WPS resources and MCP tool discovery');
} finally {
    if (child?.pid && child.exitCode === null) {
        const closed = once(child, 'close');
        child.kill();
        await closed;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
