const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { getFormatOptions } = require('../../src/utils');
const {
  formatDocument,
  getFormatEdits,
} = require('../../src/utils/formatDocument');
const { createToolSet } = require('../../src/mcp/tools');
const { withWorkspaceGuard } = require('../../src/mcp/workspaceGuard');

suite('Project formatting', () => {
  let roots;
  let originals;
  let disposables;
  const keys = ['tabSize', 'insertSpaces', 'defaultFormatter'];
  const scope = (root, languageId) => ({
    uri: vscode.Uri.file(root),
    languageId,
  });
  const call = async (root, name, args) =>
    JSON.parse(
      await withWorkspaceGuard([root], true, () =>
        createToolSet({}).callTool(name, args),
      ),
    );

  setup(async function () {
    this.timeout(10000);
    disposables = [];
    roots = vscode.workspace.workspaceFolders.map((folder, index) => {
      const root = path.join(
        folder.uri.fsPath,
        `formatting-${Date.now()}-${index}`,
      );
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.mkdirSync(path.join(root, 'locales'));
      fs.writeFileSync(
        path.join(root, 'package.json'),
        '{"name":"format-test"}',
      );
      fs.writeFileSync(
        path.join(root, 'localesailrc.json'),
        JSON.stringify({
          defaultLocalesPath: 'locales',
          useCompactPathMode: true,
          useCompactModeBasePath: 'src',
          langFile: 'zh-cn.json',
          generateI18nFilesOutputDir: 'lang',
          generateI18nFilesExt: 'ts',
        }),
      );
      fs.writeFileSync(
        path.join(root, 'src/page.ts'),
        "const title='测试文案';\n",
      );
      return root;
    });
    originals = [];
    for (const root of roots) {
      for (const languageId of ['json', 'typescript']) {
        const config = vscode.workspace.getConfiguration(
          'editor',
          scope(root, languageId),
        );
        originals.push({
          config,
          values: keys.map(
            (key) => config.inspect(key).workspaceFolderLanguageValue,
          ),
        });
      }
    }
  });

  teardown(async function () {
    this.timeout(15000);
    disposables.forEach((item) => item.dispose());
    for (const item of originals) {
      for (let index = 0; index < keys.length; index++) {
        await item.config.update(
          keys[index],
          item.values[index],
          vscode.ConfigurationTarget.WorkspaceFolder,
          true,
        );
      }
    }
    for (const root of roots) {
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.uri.fsPath.startsWith(root) && doc.isDirty) await doc.save();
      }
      await fs.promises.rm(root, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  });

  const configure = async (root, languageId, values) => {
    const config = vscode.workspace.getConfiguration(
      'editor',
      scope(root, languageId),
    );
    for (const [key, value] of Object.entries(values)) {
      await config.update(
        key,
        value,
        vscode.ConfigurationTarget.WorkspaceFolder,
        true,
      );
    }
  };

  test('explicit folder and language indentation beats neighboring files', async () => {
    for (let index = 0; index < roots.length; index++) {
      const root = roots[index];
      fs.writeFileSync(
        path.join(root, 'src/neighbor.ts'),
        'const obj = {\n  key: 1\n};\n',
      );
      await configure(root, 'typescript', {
        tabSize: index ? 7 : 3,
        insertSpaces: !index,
      });
      const doc = await vscode.workspace.openTextDocument(
        path.join(root, 'src/page.ts'),
      );
      assert.deepStrictEqual(getFormatOptions(doc), {
        tabSize: index ? 7 : 3,
        insertSpaces: !index,
      });
      assert.deepStrictEqual(getFormatOptions(doc.uri), getFormatOptions(doc));
    }
  });

  test('MCP formats new and existing locale JSON with the target folder default formatter', async function () {
    this.timeout(20000);
    let wrongFormatterCalls = 0;
    await vscode.extensions
      .getExtension('vscode.json-language-features')
      .activate();
    disposables.push(
      vscode.languages.registerDocumentFormattingEditProvider('json', {
        provideDocumentFormattingEdits(document) {
          wrongFormatterCalls++;
          return [
            vscode.TextEdit.replace(
              new vscode.Range(
                document.positionAt(0),
                document.positionAt(document.getText().length),
              ),
              '{"wrong":true}',
            ),
          ];
        },
      }),
    );
    for (let index = 0; index < roots.length; index++) {
      const root = roots[index];
      await configure(root, 'json', {
        tabSize: index ? 5 : 3,
        insertSpaces: !index,
        defaultFormatter: 'vscode.json-language-features',
      });
      const locale = path.join(root, 'locales/zh-cn.json');
      if (index) fs.writeFileSync(locale, '{}');
      const result = await call(root, 'write_locale', {
        path: path.join(root, 'src/page.ts'),
      });
      assert.strictEqual(result.ok, true, JSON.stringify(result));
      const content = fs.readFileSync(locale, 'utf8');
      assert.ok(content.includes(index ? '\n\t"' : '\n   "'), content);
      assert.ok(content.includes('测试文案'));
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(JSON.parse(content), 'wrong'),
        false,
      );
    }
    // 就绪探测可能调用先注册的 provider，但其编辑绝不能应用到文档。
    assert.ok(wrongFormatterCalls > 0);
  });

  test('MCP source replacement and split use the selected formatter and restore the active document', async function () {
    this.timeout(30000);
    const root = roots[0];
    const extensionId = 'Eyaa.localesail-for-vue-i18n';
    await configure(root, 'typescript', {
      tabSize: 3,
      insertSpaces: true,
      defaultFormatter: extensionId,
    });
    const formatted = [];
    disposables.push(
      vscode.languages.registerDocumentFormattingEditProvider('typescript', {
        provideDocumentFormattingEdits(document, options) {
          formatted.push({ path: document.uri.fsPath, options });
          const content = document.getText().replace(/;?\s*$/, ';\n');
          return [
            vscode.TextEdit.replace(
              new vscode.Range(
                document.positionAt(0),
                document.positionAt(document.getText().length),
              ),
              content,
            ),
          ];
        },
      }),
    );
    const source = path.join(root, 'src/page.ts');
    const previous = await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(
        path.join(roots[1], 'src/page.ts'),
      ),
    );
    const extracted = await call(root, 'write_locale', { path: source });
    assert.strictEqual(extracted.ok, true, JSON.stringify(extracted));
    const replaced = await call(root, 'apply_i18n_keys', { path: source });
    assert.strictEqual(replaced.ok, true, JSON.stringify(replaced));
    assert.ok(!fs.readFileSync(source, 'utf8').includes('测试文案'));
    const split = await call(root, 'split_locale_modules', {
      path: path.join(root, 'locales/zh-cn.json'),
    });
    assert.strictEqual(split.ok, true, JSON.stringify(split));
    assert.ok(formatted.some((item) => item.path === source));
    assert.ok(
      split.modules.every((item) =>
        formatted.some((entry) => entry.path === item.file),
      ),
    );
    assert.ok(
      formatted.every(
        (item) => item.options.tabSize === 3 && item.options.insertSpaces,
      ),
    );
    assert.strictEqual(
      vscode.window.activeTextEditor.document.uri.toString(),
      previous.document.uri.toString(),
    );
    const openUris = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter((tab) => tab.input && tab.input.uri)
      .map((tab) => tab.input.uri.fsPath);
    assert.ok(
      formatted.every((item) => !openUris.includes(item.path)),
      JSON.stringify(openUris),
    );
  });

  test('parallel project formatting serializes editor actions and saves each target', async function () {
    this.timeout(15000);
    let active = 0;
    const seen = [];
    disposables.push(
      vscode.languages.registerDocumentFormattingEditProvider('typescript', {
        async provideDocumentFormattingEdits(document) {
          active++;
          assert.strictEqual(active, 1);
          const content = document.getText();
          await new Promise((resolve) => setTimeout(resolve, 20));
          active--;
          seen.push(document.uri.fsPath);
          return [
            vscode.TextEdit.replace(
              new vscode.Range(
                document.positionAt(0),
                document.positionAt(content.length),
              ),
              content.replace(/;?\s*$/, ';\n'),
            ),
          ];
        },
      }),
    );
    for (const root of roots)
      await configure(root, 'typescript', {
        defaultFormatter: 'Eyaa.localesail-for-vue-i18n',
      });
    const results = await Promise.all(
      roots.map(async (root) => {
        const doc = await vscode.workspace.openTextDocument(
          path.join(root, 'src/page.ts'),
        );
        return withWorkspaceGuard([root], true, () =>
          formatDocument(doc, { save: () => doc.save() }),
        );
      }),
    );
    assert.deepStrictEqual(results, [true, true]);
    assert.deepStrictEqual(
      [...new Set(seen)].sort(),
      roots.map((root) => path.join(root, 'src/page.ts')).sort(),
    );
  });

  test('switching editors during formatting fails without saving over the target', async function () {
    this.timeout(10000);
    const root = roots[0];
    await configure(root, 'typescript', {
      defaultFormatter: 'Eyaa.localesail-for-vue-i18n',
    });
    let release;
    let ready;
    const started = new Promise((resolve) => {
      ready = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    disposables.push(
      vscode.languages.registerDocumentFormattingEditProvider('typescript', {
        async provideDocumentFormattingEdits(document) {
          ready();
          await gate;
          return [
            vscode.TextEdit.insert(new vscode.Position(0, 0), '// formatted\n'),
          ];
        },
      }),
    );
    const doc = await vscode.workspace.openTextDocument(
      path.join(root, 'src/page.ts'),
    );
    const before = fs.readFileSync(doc.uri.fsPath, 'utf8');
    const task = withWorkspaceGuard([root], true, () =>
      formatDocument(doc, { save: () => doc.save() }),
    );
    const rejected = assert.rejects(
      task,
      (error) => error.code === 'document-changed',
    );
    await started;
    await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(
        path.join(roots[1], 'src/page.ts'),
      ),
    );
    release();
    await rejected;
    assert.strictEqual(fs.readFileSync(doc.uri.fsPath, 'utf8'), before);
  });

  test('formatter activation gaps are retried and empty edits finish immediately', async () => {
    let attempts = 0;
    let pauses = 0;
    const uri = vscode.Uri.file(path.join(roots[0], 'src/page.ts'));
    const edits = await getFormatEdits(uri, {
      execute: async () => (++attempts < 3 ? undefined : []),
      wait: async () => {
        pauses++;
      },
    });
    assert.deepStrictEqual(edits, []);
    assert.strictEqual(attempts, 3);
    assert.strictEqual(pauses, 2);
  });

  test('a missing configured formatter reports failure instead of silently choosing another', async () => {
    const root = roots[0];
    await configure(root, 'typescript', {
      defaultFormatter: 'localesail.missing-formatter',
    });
    const doc = await vscode.workspace.openTextDocument(
      path.join(root, 'src/page.ts'),
    );
    await assert.rejects(
      () => withWorkspaceGuard([root], true, () => formatDocument(doc)),
      /Configured formatter is unavailable/,
    );
    assert.strictEqual(doc.isDirty, false);
  });

  test('split keeps the source locale JSON when its configured module formatter is unavailable', async function () {
    this.timeout(10000);
    const root = roots[0];
    const source = path.join(root, 'src/page.ts');
    const extracted = await call(root, 'write_locale', { path: source });
    assert.strictEqual(extracted.ok, true, JSON.stringify(extracted));
    const locale = path.join(root, 'locales/zh-cn.json');
    const before = fs.readFileSync(locale, 'utf8');
    await configure(root, 'typescript', {
      defaultFormatter: 'localesail.missing-formatter',
    });
    const result = await call(root, 'split_locale_modules', { path: locale });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'formatter-unavailable');
    assert.ok(result.message.includes('localesail.missing-formatter'));
    assert.strictEqual(fs.readFileSync(locale, 'utf8'), before);
  });
});
