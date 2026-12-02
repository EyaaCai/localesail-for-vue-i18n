const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vscode = require('vscode');

exports.run = async () => {
  const opened = [];
  const closed = [];
  const activeChanges = [];
  const initialEditor = vscode.window.activeTextEditor;
  const tabListener = vscode.window.tabGroups.onDidChangeTabs((event) => {
    opened.push(...event.opened);
    closed.push(...event.closed);
  });
  const editorListener = vscode.window.onDidChangeActiveTextEditor((editor) =>
    activeChanges.push(editor),
  );
  let brokerPid;
  try {
    await vscode.extensions
      .getExtension('Eyaa.localesail-for-vue-i18n')
      .activate();
    const tokenPath = path.join(
      process.env.LOCALESAIL_SMOKE_STORAGE,
      'mcp-token',
    );
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(tokenPath) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const token = fs.readFileSync(tokenPath, 'utf8');
    const call = (name, args) =>
      new Promise((resolve, reject) => {
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/call',
          params: { name, arguments: args },
        });
        const request = http.request(
          {
            host: '127.0.0.1',
            port: Number(process.env.LOCALESAIL_SMOKE_PORT),
            path: '/mcp',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              Authorization: `Bearer ${token}`,
            },
          },
          (response) => {
            let text = '';
            response.on('data', (part) => {
              text += part;
            });
            response.on('end', () => {
              try {
                const rpc = JSON.parse(text);
                assert.ok(rpc.result, text);
                assert.strictEqual(rpc.result.isError, false, text);
                resolve(JSON.parse(rpc.result.content[0].text));
              } catch (error) {
                reject(error);
              }
            });
          },
        );
        request.on('error', reject);
        request.end(body);
      });
    let status;
    while (Date.now() < deadline) {
      try {
        const candidate = await call('get_workspace_status', {});
        brokerPid = candidate.pid;
        const connectedRoots = candidate.workspaces.flatMap((worker) =>
          worker.roots.map((root) => root.toLowerCase()),
        );
        if (
          vscode.workspace.workspaceFolders.every((folder) =>
            connectedRoots.includes(folder.uri.fsPath.toLowerCase()),
          )
        ) {
          status = candidate;
          break;
        }
      } catch (_) {
        // HTTP can become available before the extension registers its workspaces.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(status, 'MCP service did not become ready');
    brokerPid = status.pid;
    const prettierExtension = vscode.extensions.getExtension(
      'esbenp.prettier-vscode',
    );
    const prettier = require(path.join(
      prettierExtension.extensionPath,
      'node_modules/prettier/index.cjs',
    ));
    let operations = 0;
    const checkPrettier = async (file) => {
      const text = fs.readFileSync(file, 'utf8');
      const options = await prettier.resolveConfig(file, {
        editorconfig: true,
      });
      assert.strictEqual(
        text,
        await prettier.format(text, { ...options, filepath: file }),
        file,
      );
    };
    for (const [index, folder] of vscode.workspace.workspaceFolders.entries()) {
      const source = path.join(folder.uri.fsPath, 'src/page.ts');
      const locale = path.join(folder.uri.fsPath, 'locales/zh-cn.json');
      for (const name of [
        'extract_chinese',
        'write_locale',
        'apply_i18n_keys',
      ]) {
        const result = await call(name, { path: source });
        if (name === 'extract_chinese')
          assert.ok(result.totalEntries > 0, JSON.stringify(result));
        else assert.strictEqual(result.ok, true, JSON.stringify(result));
        operations++;
        if (name === 'write_locale' && index) await checkPrettier(locale);
      }
      await checkPrettier(source);
      const split = await call('split_locale_modules', { path: locale });
      assert.strictEqual(split.ok, true, JSON.stringify(split));
      operations++;
      for (const module of split.modules) await checkPrettier(module.file);
    }
    let manualOperations = 0;
    for (const [index, folder] of vscode.workspace.workspaceFolders.entries()) {
      const source = path.join(folder.uri.fsPath, 'src/manual.ts');
      const locale = path.join(folder.uri.fsPath, 'locales/zh-cn.json');
      fs.writeFileSync(source, "const options={\nlabel:'手动执行文案'\n};\n");
      for (const command of ['localeSail.updateI18n', 'localeSail.replaceWithI18nKeys']) {
        const result = await vscode.commands.executeCommand(command, vscode.Uri.file(source));
        assert.ok(result && result.ok, JSON.stringify(result));
        manualOperations++;
        if (command === 'localeSail.updateI18n') {
          assert.ok(fs.readFileSync(locale, 'utf8').includes('手动执行文案'));
          if (index) await checkPrettier(locale);
        }
      }
      assert.ok(!fs.readFileSync(source, 'utf8').includes('手动执行文案'));
      await checkPrettier(source);
      const split = await vscode.commands.executeCommand('localeSail.generateI18nFiles', vscode.Uri.file(locale));
      assert.ok(split && split.ok, JSON.stringify(split));
      manualOperations++;
      for (const module of split.modules) await checkPrettier(module.file);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(locale, 'utf8')), {});
    }
    assert.deepStrictEqual(opened, [], 'An operation opened a tab');
    assert.deepStrictEqual(closed, [], 'An operation closed a tab');
    assert.deepStrictEqual(activeChanges, [], 'An operation changed the active editor');
    assert.strictEqual(vscode.window.activeTextEditor, initialEditor);
    console.log(
      JSON.stringify({
        result: 'MCP_BACKGROUND_ONLY_PASSED',
        transport: 'HTTP',
        operations,
        manualOperations,
        openedTabs: opened.length,
        closedTabs: closed.length,
        activeEditorChanges: activeChanges.length,
        formatters: ['built-in JSON', 'Prettier 2', 'Prettier 3'],
      }),
    );
  } finally {
    tabListener.dispose();
    editorListener.dispose();
    // The independent service normally exits after 60 idle seconds. This test owns it.
    if (brokerPid && brokerPid !== process.pid) {
      try {
        process.kill(brokerPid);
      } catch (_) {}
    }
  }
};
