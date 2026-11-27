const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { startBroker, BROKER_PROTOCOL } = require('../../src/mcp/broker');
const { createPeer } = require('../../src/mcp/ipc');
const { ipcPath, containsPath, canonicalPath } = require('../../src/mcp/paths');
const { getSharedToken } = require('../../src/mcp/client');
const { TOOL_DEFINITIONS } = require('../../src/mcp/definitions');
const { runMutation, setCoordinator } = require('../../src/mcp/mutations');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let temp, rootA, rootB, broker, address;
let clients = [];
const token = 'a'.repeat(48);
const controlToken = 'c'.repeat(48);
const version = 'test';

const worker = async (roots, handle = async (method, params) => {
  if (method === 'preflight') return {};
  return JSON.stringify({ ok: true, file: params.args.path, owner: roots[0] });
}) => {
  const socket = net.connect(address);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const peer = createPeer(socket, handle);
  clients.push(peer);
  await peer.request('register', { roots, token: controlToken, version, protocol: BROKER_PROTOCOL, pid: process.pid });
  return peer;
};
const invoke = async (name, args) => JSON.parse(await broker.callTool(name, args));
const rpc = (message, headers = {}) => new Promise((resolve, reject) => {
  const body = JSON.stringify(message);
  const request = http.request({ host: '127.0.0.1', port: broker.address.port, path: '/mcp', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: `Bearer ${token}` }, headers) }, (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (part) => { body += part; });
    response.on('end', () => resolve({ status: response.statusCode, body: body ? JSON.parse(body) : null }));
  });
  request.on('error', reject);
  request.end(body);
});

beforeEach(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'localesail-broker-test-'));
  rootA = path.join(temp, 'a'); rootB = path.join(temp, 'b');
  fs.mkdirSync(rootA); fs.mkdirSync(rootB);
  address = ipcPath(temp, 0);
  broker = await startBroker({ storagePath: temp, port: 0, token, controlToken, version, ipcPath: address, idleMs: 10000, taskTimeoutMs: 80, listTools: () => TOOL_DEFINITIONS });
});
afterEach(async () => {
  clients.forEach((peer) => peer.dispose());
  clients = [];
  await broker.stop();
  fs.rmSync(temp, { recursive: true, force: true });
  setCoordinator(null);
});

test('routes each target to its own registered workspace', async () => {
  await worker([rootA]); await worker([rootB]);
  assert.equal((await invoke('write_locale', { path: path.join(rootB, 'file.vue') })).owner, canonicalPath(rootB));
  assert.equal((await invoke('extract_chinese', { path: path.join(rootA, 'file.vue') })).owner, canonicalPath(rootA));
});

test('closing the first window leaves the service and other workspace operational', async () => {
  const first = await worker([rootA]); await worker([rootB]);
  first.dispose(); await wait(15);
  assert.equal((await invoke('write_locale', { path: path.join(rootB, 'file.vue') })).ok, true);
  await assert.rejects(invoke('write_locale', { path: path.join(rootA, 'file.vue') }), { code: 'workspace-not-connected' });
});

test('unregistered paths never fall back to the first connected window', async () => {
  await worker([rootA]);
  await assert.rejects(invoke('write_locale', { path: path.join(rootB, 'file.vue') }), { code: 'workspace-not-connected' });
  await assert.rejects(invoke('write_locale', { path: '../file.vue' }), { code: 'invalid-path' });
});

test('nested workspaces use the longest matching root', async () => {
  const nested = path.join(rootA, 'nested'); fs.mkdirSync(nested);
  await worker([rootA]); await worker([nested]);
  assert.equal((await invoke('extract_chinese', { path: path.join(nested, 'file.vue') })).owner, canonicalPath(nested));
  await assert.rejects(invoke('write_locale', { path: path.join(nested, 'file.vue') }), { code: 'workspace-ambiguous' });
});

test('same project in two windows rejects writes and permits reads', async () => {
  await worker([rootA]); await worker([rootA]);
  await assert.rejects(invoke('write_locale', { path: path.join(rootA, 'file.vue') }), { code: 'workspace-ambiguous' });
  assert.equal((await invoke('extract_chinese', { path: path.join(rootA, 'file.vue') })).ok, true);
});

test('cross-workspace batches preserve original input order', async () => {
  const handle = async (method, params) => method === 'preflight' ? {} : JSON.stringify({ ok: true, totalFiles: params.args.paths.length, okCount: params.args.paths.length, results: params.args.paths.map((file) => ({ file, ok: true })) });
  await worker([rootA], handle); await worker([rootB], handle);
  const paths = [path.join(rootB, '1.vue'), path.join(rootA, '2.vue'), path.join(rootB, '3.vue')];
  const result = await invoke('write_locale', { paths });
  assert.deepEqual(result.results.map((item) => item.file), paths.map(canonicalPath));
});

test('all workspaces are preflighted before starting a cross-project write', async () => {
  let executed = false;
  await worker([rootA], async (method) => { if (method === 'execute') executed = true; return {}; });
  await worker([rootB], async () => { throw Object.assign(new Error('Unsaved buffer'), { code: 'unsaved-changes', details: { files: ['dirty.vue'] } }); });
  await assert.rejects(invoke('write_locale', { paths: [path.join(rootA, '1.vue'), path.join(rootB, '2.vue')] }), { code: 'unsaved-changes' });
  assert.equal(executed, false);
});

test('timeout retains the write lease and never retries; other projects continue', async () => {
  let finish;
  let calls = 0;
  await worker([rootA], async (method) => {
    if (method === 'preflight') return {};
    calls++;
    return new Promise((resolve) => { finish = () => resolve(JSON.stringify({ ok: true })); });
  });
  await worker([rootB]);
  await assert.rejects(invoke('write_locale', { path: path.join(rootA, 'file.vue') }), { code: 'operation-timeout' });
  await assert.rejects(invoke('split_locale_modules', { path: path.join(rootA, 'zh.json') }), { code: 'workspace-busy' });
  assert.equal((await invoke('write_locale', { path: path.join(rootB, 'file.vue') })).ok, true);
  assert.equal(calls, 1);
  finish(); await wait(15);
  assert.equal(broker.status().writes.length, 0);
});

test('explicit worker failure releases the lease instead of quarantining the project', async () => {
  await worker([rootA], async (method) => {
    if (method === 'preflight') return {};
    throw Object.assign(new Error('Changed document'), { code: 'document-changed' });
  });
  await assert.rejects(invoke('write_locale', { path: path.join(rootA, 'file.vue') }), { code: 'document-changed' });
  assert.equal(broker.status().writes.length, 0);
});

test('disconnected writer leaves an unknown result and cannot be replayed in a new window', async () => {
  let started;
  const didStart = new Promise((resolve) => { started = resolve; });
  const first = await worker([rootA], async (method) => {
    if (method === 'preflight') return {};
    started(); return new Promise(() => {});
  });
  const result = invoke('write_locale', { path: path.join(rootA, 'file.vue') });
  await didStart;
  first.dispose();
  await assert.rejects(result, { code: 'worker-disconnected' });
  await worker([rootA]);
  await assert.rejects(invoke('write_locale', { path: path.join(rootA, 'file.vue') }), { code: 'write-state-unknown' });
});

test('manual command leases coordinate with MCP writes', async () => {
  const local = await worker([rootA]);
  const { lease } = await local.request('acquire', { roots: [rootA] });
  await assert.rejects(invoke('write_locale', { path: path.join(rootA, 'file.vue') }), { code: 'workspace-busy' });
  await local.request('release', { lease });
  assert.equal((await invoke('write_locale', { path: path.join(rootA, 'file.vue') })).ok, true);
  await assert.rejects(local.request('acquire', { roots: [rootB] }), { code: 'invalid-workspace' });
});

test('service restart restores unfinished writer leases from the durable journal', async () => {
  const local = await worker([rootA]);
  await local.request('acquire', { roots: [rootA] });
  await broker.stop();
  broker = await startBroker({ storagePath: temp, port: 0, token, controlToken, version, ipcPath: address, listTools: () => TOOL_DEFINITIONS });
  await worker([rootA]);
  await assert.rejects(invoke('write_locale', { path: path.join(rootA, 'file.vue') }), { code: 'write-state-unknown' });
});

test('an occupied public port never causes another service to be terminated or replaced', async () => {
  await worker([rootA]);
  await assert.rejects(startBroker({ port: broker.address.port, token, controlToken, version, ipcPath: address + '-other', listTools: () => TOOL_DEFINITIONS }), { code: 'EADDRINUSE' });
  assert.equal((await invoke('extract_chinese', { path: path.join(rootA, 'file.vue') })).ok, true);
});

test('cannot bypass write protection with an unsupported dryRun argument', async () => {
  await worker([rootA]);
  await assert.rejects(invoke('apply_i18n_keys', { path: path.join(rootA, 'file.vue'), dryRun: true }), { code: 'invalid-arguments' });
});

test('HTTP authentication, origins, and structured tool failures', async () => {
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Host: 'example.com' })).status, 403);
  const result = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'write_locale', arguments: { path: path.join(rootA, 'file.vue') } } });
  assert.equal(result.body.result.isError, true);
  assert.equal(JSON.parse(result.body.result.content[0].text).error, 'workspace-not-connected');
});

test('workspace registration rejects a wrong token or service version', async () => {
  const socket = net.connect(address);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const peer = createPeer(socket, async () => ({}));
  clients.push(peer);
  const params = { token: controlToken, version, protocol: BROKER_PROTOCOL, pid: process.pid, roots: [rootA] };
  await assert.rejects(peer.request('register', Object.assign({}, params, { token })), { code: 'unauthorized' });
  await assert.rejects(peer.request('register', Object.assign({}, params, { version: 'older' })), { code: 'broker-version-mismatch' });
  assert.equal(broker.status().workspaces.length, 0);
});

test('shared token creation is stable across simultaneous windows and preserves existing configuration', async () => {
  const tokens = await Promise.all(Array.from({ length: 8 }, () => getSharedToken(temp, token)));
  assert.equal(new Set(tokens).size, 1);
  assert.equal(tokens[0], token);
  assert.equal(await getSharedToken(temp, 'b'.repeat(48)), token);
});

test('path boundaries and junctions cannot route outside the registered project', () => {
  assert.equal(containsPath(rootA, path.join(temp, 'a-other', 'file.vue')), false);
  const link = path.join(rootA, 'outside');
  fs.symlinkSync(rootB, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(containsPath(rootA, path.join(link, 'file.vue')), false);
});

test('local lock is released even when broker release fails', async () => {
  setCoordinator({ acquire: async () => 'lease', release: async () => { throw new Error('disconnected'); } });
  assert.equal(await runMutation([rootA], async () => 1), 1);
  assert.equal(await runMutation([rootA], async () => 2), 2);
});

test('service exits after its final window disconnects and the idle timeout elapses', async () => {
  await broker.stop();
  let stopped;
  const didStop = new Promise((resolve) => { stopped = resolve; });
  broker = await startBroker({ port: 0, token, controlToken, version, ipcPath: address, idleMs: 30, listTools: () => TOOL_DEFINITIONS, onStop: stopped });
  const first = await worker([rootA]);
  await wait(40);
  assert.equal(broker.status().workspaces.length, 1);
  first.dispose();
  await didStop;
});
