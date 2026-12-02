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
const {
  _private: { prettierEdits },
} = require('../../src/utils/backgroundFormatting');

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
          notAlertBeforeUpdateI18n: true,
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
    // 后台 JSON 适配器不调用竞争 provider，也不需要显示编辑器。
    assert.strictEqual(wrongFormatterCalls, 0);
  });

  test('MCP extraction, replacement and split never open tabs or change the active editor', async function () {
    this.timeout(30000);
    const root = roots[0];
    await configure(root, 'typescript', {
      tabSize: 3,
      insertSpaces: true,
      defaultFormatter: undefined,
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
    const changes = [];
    disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) =>
        changes.push(editor),
      ),
    );
    const opened = [];
    disposables.push(
      vscode.window.tabGroups.onDidChangeTabs((event) =>
        opened.push(...event.opened),
      ),
    );
    const selection = previous.selection;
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
    assert.deepStrictEqual(changes, []);
    assert.deepStrictEqual(opened, []);
    assert.deepStrictEqual(previous.selection, selection);
    const openUris = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter((tab) => tab.input && tab.input.uri)
      .map((tab) => tab.input.uri.fsPath);
    assert.ok(
      formatted.every((item) => !openUris.includes(item.path)),
      JSON.stringify(openUris),
    );
  });

  test('manual formatting uses the configured JSON formatter without opening or closing tabs', async function () {
    this.timeout(10000);
    const root = roots[0];
    await configure(root, 'json', {
      defaultFormatter: 'vscode.json-language-features',
      tabSize: 3,
      insertSpaces: true,
    });
    const file = path.join(root, 'locales/manual.json');
    fs.writeFileSync(file, '{"message":"手动格式化"}');
    const doc = await vscode.workspace.openTextDocument(file);
    const initialEditor = vscode.window.activeTextEditor;
    const opened = [];
    const closed = [];
    const changes = [];
    disposables.push(
      vscode.window.tabGroups.onDidChangeTabs((event) => {
        opened.push(...event.opened);
        closed.push(...event.closed);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => changes.push(editor)),
    );
    await withWorkspaceGuard([root], true, () =>
      formatDocument(doc, { save: () => doc.save() }),
    );
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    assert.strictEqual(fs.readFileSync(file, 'utf8'), ['{', '   "message": "手动格式化"', '}'].join(eol));
    assert.strictEqual(doc.isDirty, false);
    assert.strictEqual(vscode.window.activeTextEditor, initialEditor);
    assert.deepStrictEqual({ opened, closed, changes }, { opened: [], closed: [], changes: [] });
  });

  test('manual writes reject unsupported formatters before extraction, replacement or module creation', async function () {
    this.timeout(15000);
    const root = roots[0];
    const document = await vscode.workspace.openTextDocument(path.join(root, 'src/page.ts'));
    const editor = { document, viewColumn: 1 };
    const locale = path.join(root, 'locales/zh-cn.json');
    const updateJson = require('../../src/lib/updateJson');
    const replace = require('../../src/lib/replaceWithI18nKeys');
    const split = require('../../src/lib/generateI18nFilesLogic');
    const tabs = [];
    disposables.push(vscode.window.tabGroups.onDidChangeTabs((event) => {
      tabs.push(...event.opened, ...event.closed);
    }));
    await configure(root, 'json', { defaultFormatter: 'Eyaa.localesail-for-vue-i18n' });
    const extracted = await updateJson({ editor, context: {} });
    assert.strictEqual(extracted.error, 'formatter-background-unsupported');
    assert.strictEqual(fs.existsSync(locale), false);
    await configure(root, 'json', { defaultFormatter: 'vscode.json-language-features' });
    assert.strictEqual((await updateJson({ editor, context: {} })).ok, true);
    const before = document.getText();
    const localeBefore = fs.readFileSync(locale, 'utf8');
    await configure(root, 'typescript', { defaultFormatter: 'Eyaa.localesail-for-vue-i18n' });
    assert.strictEqual((await replace({ editor, context: {} })).error, 'formatter-background-unsupported');
    assert.strictEqual(document.getText(), before);
    assert.strictEqual(fs.readFileSync(document.uri.fsPath, 'utf8'), before);
    assert.strictEqual(document.isDirty, false);
    const result = await split({ uri: vscode.Uri.file(locale), context: {} });
    assert.strictEqual(result.error, 'formatter-background-unsupported');
    assert.strictEqual(fs.existsSync(path.join(root, 'lang')), false);
    assert.strictEqual(fs.readFileSync(locale, 'utf8'), localeBefore);
    assert.deepStrictEqual(tabs, []);
  });

  test('parallel background formatting saves each target without using editor actions', async function () {
    this.timeout(15000);
    let active = 0;
    const seen = [];
    disposables.push(
      vscode.languages.registerDocumentFormattingEditProvider('typescript', {
        async provideDocumentFormattingEdits(document) {
          active++;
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
        defaultFormatter: undefined,
      });
    const results = await Promise.all(
      roots.map(async (root) => {
        const doc = await vscode.workspace.openTextDocument(
          path.join(root, 'src/page.ts'),
        );
        return withWorkspaceGuard([root], true, () =>
          formatDocument(doc, { headless: true, save: () => doc.save() }),
        );
      }),
    );
    assert.deepStrictEqual(results, [true, true]);
    assert.deepStrictEqual(
      [...new Set(seen)].sort(),
      roots.map((root) => path.join(root, 'src/page.ts')).sort(),
    );
  });

  test('switching editors during background formatting does not interrupt or redirect the operation', async function () {
    this.timeout(10000);
    const root = roots[0];
    await configure(root, 'typescript', {
      defaultFormatter: undefined,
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
      formatDocument(doc, { headless: true, save: () => doc.save() }),
    );
    await started;
    await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(
        path.join(roots[1], 'src/page.ts'),
      ),
    );
    release();
    assert.strictEqual(await task, true);
    assert.strictEqual(
      fs.readFileSync(doc.uri.fsPath, 'utf8'),
      '// formatted\n' + before,
    );
    assert.strictEqual(
      vscode.window.activeTextEditor.document.uri.fsPath,
      path.join(roots[1], 'src/page.ts'),
    );
  });

  test('MCP rejects unsupported default formatters without opening an editor or running another provider', async () => {
    const root = roots[0];
    await configure(root, 'typescript', {
      defaultFormatter: 'Eyaa.localesail-for-vue-i18n',
    });
    const doc = await vscode.workspace.openTextDocument(
      path.join(root, 'src/page.ts'),
    );
    const changes = [];
    disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) =>
        changes.push(editor),
      ),
    );
    await assert.rejects(
      () =>
        withWorkspaceGuard([root], true, () =>
          formatDocument(doc, { headless: true }),
        ),
      (error) => error.code === 'formatter-background-unsupported',
    );
    const before = doc.getText();
    const extracted = await call(root, 'write_locale', {
      path: doc.uri.fsPath,
    });
    assert.strictEqual(extracted.ok, true, JSON.stringify(extracted));
    const replaced = await call(root, 'apply_i18n_keys', {
      path: doc.uri.fsPath,
    });
    assert.strictEqual(replaced.error, 'formatter-background-unsupported');
    assert.strictEqual(doc.getText(), before);
    const split = await call(root, 'split_locale_modules', {
      path: path.join(root, 'locales/zh-cn.json'),
    });
    assert.strictEqual(split.error, 'formatter-background-unsupported');
    assert.strictEqual(fs.existsSync(path.join(root, 'lang')), false);
    assert.strictEqual(doc.isDirty, false);
    assert.deepStrictEqual(changes, []);
  });

  test('background formatting refuses stale edits when the target changes during formatting', async function () {
    this.timeout(10000);
    const root = roots[0];
    await configure(root, 'typescript', { defaultFormatter: undefined });
    const doc = await vscode.workspace.openTextDocument(
      path.join(root, 'src/page.ts'),
    );
    const before = fs.readFileSync(doc.uri.fsPath, 'utf8');
    await assert.rejects(
      () =>
        withWorkspaceGuard([root], true, () =>
          formatDocument(doc, {
            headless: true,
            execute: async () => {
              const edit = new vscode.WorkspaceEdit();
              edit.insert(
                doc.uri,
                new vscode.Position(0, 0),
                '// user input\n',
              );
              await vscode.workspace.applyEdit(edit);
              return [
                vscode.TextEdit.insert(
                  new vscode.Position(0, 0),
                  '// formatter\n',
                ),
              ];
            },
            save: () => doc.save(),
          }),
        ),
      (error) => error.code === 'document-changed',
    );
    assert.strictEqual(fs.readFileSync(doc.uri.fsPath, 'utf8'), before);
    assert.strictEqual(doc.getText(), '// user input\n' + before);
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

  const formatWithProjectPrettier = async (document, settings = {}) => {
    const edits = await prettierEdits(
      document,
      { extensionPath: path.resolve(__dirname, '../..') },
      {
        config: {
          get: (key, fallback) =>
            Object.prototype.hasOwnProperty.call(settings, key)
              ? settings[key]
              : fallback,
        },
      },
    );
    if (edits.length) {
      const edit = new vscode.WorkspaceEdit();
      edit.set(document.uri, edits);
      assert.strictEqual(await vscode.workspace.applyEdit(edit), true);
    }
    await document.save();
  };

  test('background Prettier reads each project config and EditorConfig without opening editors', async () => {
    const changes = [];
    disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) =>
        changes.push(editor),
      ),
    );
    for (let index = 0; index < roots.length; index++) {
      const root = roots[index];
      fs.writeFileSync(
        path.join(root, '.editorconfig'),
        'root = true\n[*]\nindent_style = space\nindent_size = 3\n',
      );
      fs.writeFileSync(
        path.join(root, '.prettierrc.json'),
        JSON.stringify(
          index
            ? { singleQuote: true, semi: true, useTabs: true }
            : { singleQuote: false, semi: false },
        ),
      );
      const file = path.join(root, 'src/pretty.ts');
      fs.writeFileSync(file, "const options={label:'测试文案'};\n");
      const doc = await vscode.workspace.openTextDocument(file);
      await formatWithProjectPrettier(doc);
      assert.strictEqual(
        fs.readFileSync(file, 'utf8'),
        index
          ? "const options = { label: '测试文案' };\n"
          : 'const options = { label: "测试文案" }\n',
      );
      // Repeat with a multiline object so EditorConfig/tab indentation is observable.
      const edit = new vscode.WorkspaceEdit();
      edit.insert(
        doc.uri,
        new vscode.Position(0, 0),
        'export default {\nentry: {\nvalue: 1\n}\n};\n',
      );
      await vscode.workspace.applyEdit(edit);
      await formatWithProjectPrettier(doc);
      assert.ok(
        doc.getText().includes(index ? '\n\tentry:' : '\n   entry:'),
        doc.getText(),
      );
    }
    assert.deepStrictEqual(changes, []);
  });

  test('background Prettier honors ignorePath, requireConfig and an explicit configPath', async () => {
    const root = roots[0];
    const file = path.join(root, 'src/pretty.ts');
    const original = "const title='测试文案';\n";
    fs.writeFileSync(file, original);
    const doc = await vscode.workspace.openTextDocument(file);
    await formatWithProjectPrettier(doc, { requireConfig: true });
    assert.strictEqual(doc.getText(), original);
    fs.writeFileSync(path.join(root, '.custom-ignore'), 'src/pretty.ts\n');
    fs.writeFileSync(
      path.join(root, '.custom-prettier.json'),
      '{"singleQuote":false,"semi":false}',
    );
    const relativeRoot = path.relative(
      vscode.workspace.getWorkspaceFolder(doc.uri).uri.fsPath,
      root,
    );
    await formatWithProjectPrettier(doc, {
      configPath: path.join(relativeRoot, '.custom-prettier.json'),
      ignorePath: path.join(relativeRoot, '.custom-ignore'),
    });
    assert.strictEqual(doc.getText(), original);
    await formatWithProjectPrettier(doc, {
      configPath: path.join(relativeRoot, '.custom-prettier.json'),
    });
    assert.strictEqual(doc.getText(), 'const title = "测试文案"\n');
  });

  test('background Prettier applies configured CRLF to the document model and saved file', async () => {
    const root = roots[0];
    fs.writeFileSync(
      path.join(root, '.prettierrc.json'),
      '{"endOfLine":"crlf"}',
    );
    const file = path.join(root, 'src/pretty.ts');
    fs.writeFileSync(file, 'const options={\n  value:1\n};\n');
    const doc = await vscode.workspace.openTextDocument(file);
    await formatWithProjectPrettier(doc);
    assert.strictEqual(doc.eol, vscode.EndOfLine.CRLF);
    assert.strictEqual(
      fs.readFileSync(file, 'utf8'),
      'const options = {\r\n  value: 1,\r\n};\r\n',
    );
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
    assert.strictEqual(fs.existsSync(path.join(root, 'lang')), false);
  });
});
