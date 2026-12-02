const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { workspace, extensions, TextEdit, Range, EndOfLine } = require('vscode');
const { getFormatOptions } = require('./index');

const fail = (code, message) => Object.assign(new Error(message), { code });
const scopeOf = (document) => ({
  uri: document.uri,
  languageId: document.languageId,
});
const replaceDocument = (document, text) => {
  if (text === document.getText()) return [];
  const edits = [
    TextEdit.replace(
      new Range(
        document.positionAt(0),
        document.positionAt(document.getText().length),
      ),
      text,
    ),
  ];
  // A full-text replacement alone retains the model's existing line endings.
  const eol = /\r\n/.test(text) ? EndOfLine.CRLF : EndOfLine.LF;
  if (eol !== document.eol) edits.push(TextEdit.setEndOfLine(eol));
  return edits;
};

const prettierEdits = async (
  document,
  extension,
  { config = workspace.getConfiguration('prettier', scopeOf(document)) } = {},
) => {
  if (!workspace.isTrusted)
    throw fail(
      'workspace-untrusted',
      'Project formatting requires a trusted workspace',
    );
  if (config.get('enable') === false) return [];
  const folder = workspace.getWorkspaceFolder(document.uri);
  const root = folder ? folder.uri.fsPath : path.dirname(document.uri.fsPath);
  const resolvePath = (value) =>
    path.isAbsolute(value) ? value : path.resolve(root, value);
  // Use Node's resolver at runtime: the project/formatter is deliberately not bundled.
  const projectRequire = createRequire(document.uri.fsPath);
  let prettierPath;
  if (config.get('prettierPath')) {
    prettierPath = projectRequire.resolve(
      resolvePath(config.get('prettierPath')),
    );
  } else {
    try {
      prettierPath = projectRequire.resolve('prettier');
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      if (config.get('resolveGlobalModules'))
        throw fail(
          'formatter-background-unsupported',
          'Background formatting requires a project Prettier or prettier.prettierPath when resolveGlobalModules is enabled',
        );
      prettierPath = createRequire(
        path.join(extension.extensionPath, 'package.json'),
      ).resolve('prettier');
    }
  }
  const prettier = projectRequire(prettierPath);
  const file = document.uri.fsPath;
  if (prettier.clearConfigCache) await prettier.clearConfigCache();
  const configPath = config.get('configPath');
  const options = await prettier.resolveConfig(file, {
    editorconfig: config.get('useEditorConfig', true),
    config: configPath ? resolvePath(configPath) : undefined,
    useCache: false,
  });
  if (config.get('requireConfig') && !options) return [];
  const formatOptions = { ...(options || {}), filepath: file };
  if (!options) {
    const support = await prettier.getSupportInfo();
    for (const option of support.options) {
      const value = config.get(option.name);
      if (value !== undefined) formatOptions[option.name] = value;
    }
  }
  const major = Number(prettier.version.split('.')[0]);
  if (formatOptions.plugins) {
    formatOptions.plugins = formatOptions.plugins.map((plugin) =>
      typeof plugin === 'string'
        ? projectRequire.resolve(
            plugin.startsWith('.')
              ? path.resolve(path.dirname(file), plugin)
              : plugin,
          )
        : plugin,
    );
  }
  if (major < 3 && !formatOptions.pluginSearchDirs)
    formatOptions.pluginSearchDirs = [root];
  const ignorePath = resolvePath(config.get('ignorePath', '.prettierignore'));
  const info = await prettier.getFileInfo(file, {
    ignorePath: fs.existsSync(ignorePath) ? ignorePath : undefined,
    withNodeModules: config.get('withNodeModules', false),
    resolveConfig: false,
    plugins: formatOptions.plugins,
  });
  if (info.ignored) return [];
  return replaceDocument(
    document,
    await prettier.format(document.getText(), formatOptions),
  );
};

// VS Code's public provider command cannot select an extension by defaultFormatter.
// All commands use explicit background adapters without changing editor focus.
const assertBackgroundFormatting = (
  document,
  formatter = workspace
    .getConfiguration('editor', scopeOf(document))
    .get('defaultFormatter'),
) => {
  if (!formatter) return;
  const extension = extensions.getExtension(formatter);
  if (!extension)
    throw fail(
      'formatter-unavailable',
      `Configured formatter is unavailable: ${formatter} (${document.uri.fsPath}). Install or enable it in the target workspace.`,
    );
  if (
    formatter !== 'esbenp.prettier-vscode' &&
    !(
      formatter === 'vscode.json-language-features' &&
      document.languageId === 'json'
    )
  )
    throw fail(
      'formatter-background-unsupported',
      `LocaleSail cannot run ${formatter} in the background without opening an editor. Configure a supported formatter (Prettier or built-in JSON) for the target language in this workspace.`,
    );
  return extension;
};

const getBackgroundFormatEdits = async (document, formatter) => {
  const extension = assertBackgroundFormatting(document, formatter);
  if (formatter === 'esbenp.prettier-vscode')
    return prettierEdits(document, extension);
  if (
    formatter === 'vscode.json-language-features' &&
    document.languageId === 'json'
  ) {
    if (
      workspace
        .getConfiguration('json', scopeOf(document))
        .get('format.enable') === false
    )
      return [];
    const edits = require('jsonc-parser').format(
      document.getText(),
      undefined,
      {
        ...getFormatOptions(document),
        eol: document.eol === EndOfLine.CRLF ? '\r\n' : '\n',
        keepLines: workspace
          .getConfiguration('json', scopeOf(document))
          .get('format.keepLines', false),
      },
    );
    return edits.map((edit) =>
      TextEdit.replace(
        new Range(
          document.positionAt(edit.offset),
          document.positionAt(edit.offset + edit.length),
        ),
        edit.content,
      ),
    );
  }
};

module.exports = {
  getBackgroundFormatEdits,
  assertBackgroundFormatting,
  _private: { prettierEdits },
};
