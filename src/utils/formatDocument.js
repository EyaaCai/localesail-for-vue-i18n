const {
  commands,
  extensions,
  window,
  workspace,
  WorkspaceEdit,
  TextEditorSelectionChangeKind,
} = require('vscode');
const { getFormatOptions } = require('./index');
const {
  captureDocument,
  assertVersion,
  markDocument,
} = require('../mcp/workspaceGuard');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const retryDelays = [100, 250, 500, 1000];
let editorQueue = Promise.resolve();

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

// executeFormatDocumentProvider 按注册顺序取 provider，不选择 editor.defaultFormatter。
// 有默认 formatter 时使用编辑器动作，并串行恢复编辑器，避免批量请求串文件。
const formatError = (message, code = 'format-failed') =>
  Object.assign(new Error(message), { code });
const getTab = (uri) =>
  window.tabGroups &&
  window.tabGroups.all
    .flatMap((group) => group.tabs)
    .find(
      (tab) =>
        tab.input &&
        tab.input.uri &&
        tab.input.uri.toString() === uri.toString(),
    );

const formatWithDefault = async (document, formatter, finish) => {
  const extension = extensions.getExtension(formatter);
  if (!extension)
    throw formatError(
      `Configured formatter is unavailable: ${formatter} (${document.uri.fsPath}). Install or enable it in the target workspace.`,
      'formatter-unavailable',
    );
  await extension.activate();
  const previous = window.activeTextEditor;
  const existingTab = getTab(document.uri);
  let editor;
  const listeners = [];
  try {
    assertVersion(document);
    // 编辑器动作以实际焦点为准，不能仅改变 activeTextEditor 而保留其他编辑器的焦点。
    editor = await window.showTextDocument(document, {
      preview: existingTab ? existingTab.isPreview : false,
      preserveFocus: false,
    });
    if (window.activeTextEditor !== editor)
      throw formatError('Target editor is not active for formatting');
    assertVersion(document);
    editor.options = getFormatOptions(document);
    let interrupted = false;
    listeners.push(
      window.onDidChangeActiveTextEditor((active) => {
        if (active !== editor) interrupted = true;
      }),
    );
    listeners.push(
      window.onDidChangeTextEditorSelection((event) => {
        if (
          event.textEditor === editor &&
          (event.kind === TextEditorSelectionChangeKind.Keyboard ||
            event.kind === TextEditorSelectionChangeKind.Mouse)
        )
          interrupted = true;
      }),
    );
    // 刚显示的文档会触发 formatter 异步注册。先等待语言 provider 链路完成，
    // 避免编辑器动作因上下文尚未就绪而直接空执行；探测结果不应用，仍由默认 formatter 决定输出。
    await getFormatEdits(document.uri);
    assertVersion(document);
    if (interrupted || window.activeTextEditor !== editor)
      throw formatError(
        'Editor changed while preparing formatting',
        'document-changed',
      );
    const version = document.version;
    await commands.executeCommand('editor.action.formatDocument');
    // 首次显示/磁盘刷新可能取消编辑器内部的格式化，命令仍会正常返回。
    // 无修改时让编辑器事件完成后再执行一次；已产生编辑时不重复格式化。
    if (
      document.version === version &&
      !interrupted &&
      window.activeTextEditor === editor
    ) {
      await wait(retryDelays[0]);
      assertVersion(document);
      if (interrupted || window.activeTextEditor !== editor)
        throw formatError(
          'Editor changed while preparing formatting retry',
          'document-changed',
        );
      await commands.executeCommand('editor.action.formatDocument');
    }
    if (interrupted || window.activeTextEditor !== editor)
      throw formatError(
        'Editor changed while formatting. Inspect and save the document before retrying.',
        'document-changed',
      );
    markDocument(document);
    return await finish();
  } finally {
    listeners.forEach((listener) => listener.dispose());
    const restore = editor && window.activeTextEditor === editor;
    // 只关闭本次临时打开且已保存的 tab；保留用户已有的 tab 和失败后的未保存内容。
    if (restore && !existingTab && !document.isDirty) {
      const tab = getTab(document.uri);
      if (tab) await window.tabGroups.close(tab, true);
    }
    if (
      restore &&
      previous &&
      previous !== editor &&
      !previous.document.isClosed
    ) {
      await window.showTextDocument(previous.document, {
        viewColumn: previous.viewColumn,
        preserveFocus: true,
        selection: previous.selection,
      });
    }
  }
};

const formatDocument = async (
  document,
  { execute = commands.executeCommand, workspaceApi = workspace, save } = {},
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
  if (formatter) {
    const task = editorQueue.then(() =>
      formatWithDefault(document, formatter, finish),
    );
    editorQueue = task.catch(() => {});
    await task;
    return true;
  }
  const edits = await getFormatEdits(document.uri, {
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
