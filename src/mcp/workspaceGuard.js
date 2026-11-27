const { AsyncLocalStorage } = require('async_hooks');
const fs = require('fs');
const path = require('path');
const { workspace, window, file } = require('../utils/vs');
const { containsPath, pathKey, failure } = require('./paths');
const { runMutation, hasCoordinator } = require('./mutations');

const storage = new AsyncLocalStorage();
const assertOwnedPath = (target) => {
  const state = storage.getStore();
  if (state && !state.roots.some((root) => containsPath(root, target))) throw failure('path-outside-workspace', 'An input or configured output is outside the connected workspace', { path: target });
};
const preflight = (roots, write) => {
  if (!write) return;
  const dirty = (workspace.textDocuments || []).filter((document) => document.uri.scheme === 'file' && document.isDirty && roots.some((root) => containsPath(root, document.uri.fsPath)));
  if (dirty.length) throw failure('unsaved-changes', 'Save or discard unsaved workspace changes before running LocaleSail writes', { files: dirty.map((document) => document.uri.fsPath) });
};
const withWorkspaceGuard = (roots, write, task) => {
  preflight(roots, write);
  return storage.run({ roots, write, versions: new Map(), disk: new Map() }, task);
};
const captureDocument = (document) => {
  const state = storage.getStore();
  if (!state) return;
  assertOwnedPath(document.uri.fsPath);
  if (!state.write) return;
  const key = pathKey(document.uri.fsPath);
  if (state.versions.has(key)) { assertVersion(document); return; }
  if (document.isDirty) throw failure('unsaved-changes', 'Document has unsaved changes', { path: document.uri.fsPath });
  state.versions.set(key, document.version);
  const diskText = fs.readFileSync(document.uri.fsPath, 'utf8');
  if (diskText !== document.getText()) throw failure('document-out-of-sync', 'Editor and disk contents differ. Reload the document before retrying.', { path: document.uri.fsPath });
  state.disk.set(key, diskText);
};
const assertVersion = (document) => {
  const state = storage.getStore();
  if (!state || !state.write) return;
  const key = pathKey(document.uri.fsPath);
  if (state.versions.has(key) && state.versions.get(key) !== document.version) throw failure('document-changed', 'Document changed while LocaleSail was running. Inspect changes before retrying.', { path: document.uri.fsPath });
  if (state.disk.has(key) && fs.readFileSync(document.uri.fsPath, 'utf8') !== state.disk.get(key)) throw failure('file-changed', 'File changed on disk while LocaleSail was running. Inspect changes before retrying.', { path: document.uri.fsPath });
};
const markDocument = (document, expectedText, saved = false) => {
  const state = storage.getStore();
  if (!state || !state.write) return;
  if (expectedText !== undefined && document.getText().replace(/\r\n/g, '\n') !== expectedText.replace(/\r\n/g, '\n')) throw failure('document-changed', 'Document changed while applying LocaleSail edits', { path: document.uri.fsPath });
  const key = pathKey(document.uri.fsPath);
  state.versions.set(key, document.version);
  if (saved) {
    const diskText = fs.readFileSync(document.uri.fsPath, 'utf8');
    if (diskText !== document.getText()) throw failure('file-changed', 'Saved document and disk contents differ', { path: document.uri.fsPath });
    state.disk.set(key, diskText);
  }
};
const guardCommand = (implementation) => async (args) => {
  if (args.headless) return implementation(args);
  const coordinated = hasCoordinator();
  const uri = args.uri || (args.editor && args.editor.document.uri) || (window.activeTextEditor && window.activeTextEditor.document.uri);
  if (!uri) return implementation(args);
  const target = uri.fsPath || uri.path;
  const folder = workspace.getWorkspaceFolder(file(target));
  if (!folder && coordinated) { window.showWarningMessage('LocaleSail: Open this file in its project workspace before writing.'); return { ok: false, error: 'workspace-not-connected' }; }
  const roots = [folder ? folder.uri.fsPath : require('../utils').getProjectRoot(target, file(target)) || path.dirname(target)];
  try { return await runMutation(roots, () => coordinated ? withWorkspaceGuard(roots, true, () => implementation(args)) : implementation(args)); }
  catch (error) { window.showWarningMessage(`LocaleSail: ${error.message}`); return { ok: false, error: error.code || 'operation-failed', message: error.message }; }
};

module.exports = { preflight, withWorkspaceGuard, assertOwnedPath, captureDocument, assertVersion, markDocument, guardCommand };
