const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const { withWorkspaceGuard, captureDocument, assertVersion, assertOwnedPath } = require('../../src/mcp/workspaceGuard');
const { createToolSet } = require('../../src/mcp/tools');
const { getCustomSetting } = require('../../src/utils');
const { getSharedToken, connectWorker } = require('../../src/mcp/client');
const pkg = require('../../package.json');

suite('MCP workspace integration', () => {
  let root;
  let source;
  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'localesail-workspace-test-'));
    fs.mkdirSync(path.join(root, 'src/views'), { recursive: true });
    fs.mkdirSync(path.join(root, 'locales'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'mcp-test' }));
    fs.writeFileSync(path.join(root, 'localesailrc.json'), JSON.stringify({ defaultLocalesPath: 'locales', langFile: 'zh-cn.json', useCompactPathMode: true, useCompactModeBasePath: 'src', generateI18nFilesOutputDir: 'lang', generateI18nFilesExt: 'ts', hashLength: 8, useHashKeyOnly: false }));
    fs.writeFileSync(path.join(root, 'locales/zh-cn.json'), '{}');
    source = path.join(root, 'src/views/page.ts');
    fs.writeFileSync(source, "const title = '测试文案';\n");
  });
  teardown(async function () {
    this.timeout(10000);
    assert.ok(path.resolve(root).startsWith(path.join(os.tmpdir(), 'localesail-workspace-test-')));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  test('folder configuration follows target resource rather than the hosting window', () => {
    const folders = vscode.workspace.workspaceFolders;
    assert.strictEqual(folders.length, 2);
    assert.strictEqual(getCustomSetting(path.join(folders[0].uri.fsPath, 'src/page.ts'), 'hashLength'), 9);
    assert.strictEqual(getCustomSetting(path.join(folders[1].uri.fsPath, 'src/page.ts'), 'hashLength'), 11);
  });

  test('guarded extraction, source replacement and module split complete using real editor documents', async function () {
    this.timeout(15000);
    const tools = createToolSet({});
    const call = async (name, args) => JSON.parse(await withWorkspaceGuard([root], true, () => tools.callTool(name, args)));
    const written = await call('write_locale', { path: source });
    assert.strictEqual(written.ok, true, JSON.stringify(written));
    assert.ok(Object.keys(written.newEntries).length > 0);
    const replaced = await call('apply_i18n_keys', { path: source });
    assert.strictEqual(replaced.ok, true, JSON.stringify(replaced));
    assert.strictEqual(replaced.replaced, true);
    assert.ok(!fs.readFileSync(source, 'utf8').includes('测试文案'));
    const split = await call('split_locale_modules', { path: path.join(root, 'locales/zh-cn.json') });
    assert.strictEqual(split.ok, true, JSON.stringify(split));
    assert.strictEqual(split.cleared, true);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(root, 'locales/zh-cn.json'), 'utf8')), {});
    assert.ok(split.modules.every((item) => fs.existsSync(item.file)));
  });

  test('unsaved edits are rejected before any locale is written', async () => {
    const document = await vscode.workspace.openTextDocument(source);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(document.uri, new vscode.Position(0, 0), '// unsaved\n');
    await vscode.workspace.applyEdit(edit);
    assert.throws(() => withWorkspaceGuard([root], true, () => {}), (error) => error.code === 'unsaved-changes');
    assert.strictEqual(fs.readFileSync(path.join(root, 'locales/zh-cn.json'), 'utf8'), '{}');
    await document.save();
  });

  test('document versions and disk snapshots detect edits during a task', async () => {
    const document = await vscode.workspace.openTextDocument(source);
    await withWorkspaceGuard([root], true, async () => {
      captureDocument(document);
      const edit = new vscode.WorkspaceEdit();
      edit.insert(document.uri, new vscode.Position(0, 0), '// changed\n');
      await vscode.workspace.applyEdit(edit);
      assert.throws(() => assertVersion(document), (error) => error.code === 'document-changed');
    });
    await document.save();
    await withWorkspaceGuard([root], true, async () => {
      captureDocument(document);
      // Windows may briefly retain the save handle after document.save resolves.
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.promises.appendFile(source, '// external\n');
          break;
        } catch (error) {
          if (error.code !== 'EBUSY' || attempt === 9) throw error;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      assert.throws(() => assertVersion(document), (error) => ['document-changed', 'file-changed'].includes(error.code));
    });
  });

  test('configured output cannot escape the connected project, including dry runs', async () => {
    assert.throws(() => withWorkspaceGuard([root], false, () => assertOwnedPath(path.dirname(root))), (error) => error.code === 'path-outside-workspace');
  });

  test('dryRun does not create a missing locale directory', async () => {
    fs.writeFileSync(path.join(root, 'localesailrc.json'), JSON.stringify({ defaultLocalesPath: 'missing/locales', langFile: 'zh-cn.json', useCompactPathMode: true, useCompactModeBasePath: 'src', hashLength: 8 }));
    const result = JSON.parse(await withWorkspaceGuard([root], false, () => createToolSet({}).callTool('write_locale', { path: source, dryRun: true })));
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(fs.existsSync(path.join(root, 'missing')), false);
  });

  test('two clients launch one detached bundled service using the VS Code runtime', async function () {
    this.timeout(20000);
    const net = require('net');
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const storagePath = path.join(root, 'storage');
    const token = await getSharedToken(storagePath);
    const controlToken = await getSharedToken(storagePath, null, 'mcp-control-token');
    const connected = [];
    let brokerPid;
    try {
      const options = { storagePath, port, token, controlToken, version: pkg.version, brokerPath: path.resolve(__dirname, '../../dist/mcp-broker.cjs.js'), roots: () => [root], handle: async () => ({}), onClose: () => {} };
      const results = await Promise.allSettled([connectWorker(options), connectWorker(options)]);
      results.forEach((item) => { if (item.status === 'fulfilled') { connected.push(item.value); brokerPid = item.value.registration.pid; } });
      results.forEach((item) => { if (item.status === 'rejected') throw item.reason; });
      assert.strictEqual(connected[0].registration.pid, connected[1].registration.pid);
      assert.notStrictEqual(brokerPid, process.pid);
      connected[0].peer.dispose();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.strictEqual((await connected[1].peer.request('status', {})).workspaces.length, 1);
    } finally {
      connected.forEach((item) => item.peer.dispose());
      if (brokerPid && brokerPid !== process.pid) { try { process.kill(brokerPid); } catch (_) { /* already stopped */ } }
    }
  });

  test('window controller routes public MCP calls through the bundled service into real editor operations', async function () {
    this.timeout(20000);
    const net = require('net');
    const http = require('http');
    const vm = require('vm');
    const { createRequire } = require('module');
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const storagePath = path.join(root, 'controller-storage');
    const subscriptions = [];
    const logs = [];
    const disposable = () => ({ dispose() {} });
    const context = { subscriptions, globalStorageUri: vscode.Uri.file(storagePath), globalState: { get: () => undefined }, asAbsolutePath: (relative) => path.resolve(__dirname, '../..', relative) };
    const vs = {
      workspace: {
        isTrusted: true, workspaceFolders: [{ uri: vscode.Uri.file(root) }],
        getConfiguration: () => ({ get: (key, fallback) => key === 'enabled' ? true : key === 'port' ? port : fallback }),
        onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      },
      window: { createOutputChannel: () => ({ appendLine: (line) => logs.push(line), dispose() {} }), showWarningMessage: async () => undefined },
      registerCommand: disposable, env: {},
    };
    const filename = path.resolve(__dirname, '../../src/mcp/index.js');
    const localRequire = createRequire(filename);
    const moduleObject = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module: moduleObject, require: (name) => name === '../utils/vs' ? vs : localRequire(name), process, Buffer, setTimeout, clearTimeout, setInterval, clearInterval }, { filename });
    let brokerPid;
    try {
      moduleObject.exports(context);
      const deadline = Date.now() + 15000;
      while (!logs.some((line) => line.includes('Connected to independent MCP service')) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(logs.some((line) => line.includes('Connected to independent MCP service')), logs.join('\n'));
      const token = fs.readFileSync(path.join(storagePath, 'mcp-token'), 'utf8');
      const call = (name, args) => new Promise((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        const request = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: `Bearer ${token}` } }, (response) => {
          let text = '';
          response.on('data', (part) => { text += part; });
          response.on('end', () => { try { resolve(JSON.parse(text).result); } catch (error) { reject(error); } });
        });
        request.on('error', reject); request.end(body);
      });
      const status = await call('get_workspace_status', {});
      brokerPid = JSON.parse(status.content[0].text).pid;
      const result = await call('write_locale', { path: source });
      assert.strictEqual(result.isError, false, JSON.stringify(result));
      assert.strictEqual(JSON.parse(result.content[0].text).ok, true);
      assert.ok(Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'locales/zh-cn.json'), 'utf8'))).length);
      const wrongProject = await call('write_locale', { path: path.join(path.dirname(root), 'other', 'page.ts') });
      assert.strictEqual(wrongProject.isError, true);
      assert.strictEqual(JSON.parse(wrongProject.content[0].text).error, 'workspace-not-connected');
    } finally {
      subscriptions.slice().reverse().forEach((item) => item.dispose());
      if (brokerPid && brokerPid !== process.pid) { try { process.kill(brokerPid); } catch (_) { /* already stopped */ } }
    }
  });
});
