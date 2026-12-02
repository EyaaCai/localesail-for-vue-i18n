const {
  commands,
  workspace,
  WorkspaceEdit,
} = require('vscode');
const { getFormatOptions } = require('./index');
const {
  captureDocument,
  assertVersion,
  markDocument,
} = require('../mcp/workspaceGuard');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const retryDelays = [100, 250, 500, 1000];

const getFormatEdits = async (
  uri,
  {
    execute = commands.executeCommand,
    openTextDocument = workspace.openTextDocument,
    wait: pause = wait,
  } = {},
) => {
  let lastError;
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    if (attempt) await pause(retryDelays[attempt - 1]);
    try {
      const document = await openTextDocument(uri);
      const edits = await execute(
        'vscode.executeFormatDocumentProvider',
        uri,
        getFormatOptions(document || uri),
      );
      // undefined 表示 provider 尚未注册；[] 才是已格式化且无需修改。
      if (Array.isArray(edits)) return edits;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return [];
};

// Keep manual commands and MCP formatting independent of editor focus.
const formatError = (message, code = 'format-failed') =>
  Object.assign(new Error(message), { code });

const formatDocument = async (
  document,
  {
    execute = commands.executeCommand,
    workspaceApi = workspace,
    save,
  } = {},
) => {
  captureDocument(document);
  const finish = async () => {
    if (save) {
      assertVersion(document);
      if (!(await save()))
        throw formatError(
          `Failed to save formatted file: ${document.uri.fsPath}`,
          'save-failed',
        );
      markDocument(document, undefined, true);
    }
    return true;
  };
  const formatter =
    workspaceApi.getConfiguration &&
    workspaceApi
      .getConfiguration('editor', {
        uri: document.uri,
        languageId: document.languageId,
      })
      .get('defaultFormatter');
  const edits = formatter
    ? await require('./backgroundFormatting').getBackgroundFormatEdits(
        document,
        formatter,
      )
    : await getFormatEdits(document.uri, {
        execute,
        openTextDocument: async () => document,
      });
  assertVersion(document);
  if (!edits.length) return finish();
  const edit = new WorkspaceEdit();
  edit.set(document.uri, edits);
  const applied = await workspaceApi.applyEdit(edit);
  if (applied) markDocument(document);
  return applied ? finish() : false;
};

module.exports = { formatDocument, getFormatEdits };
