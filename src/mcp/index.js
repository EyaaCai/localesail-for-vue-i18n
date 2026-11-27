const path = require('path');
const pkg = require('../../package.json');
const { registerCommand, workspace, window, env } = require('../utils/vs');
const { operation } = require('../utils/constant');
const { createToolSet } = require('./tools');
const { getSharedToken, connectWorker } = require('./client');
const { canonicalPath, pathKey, failure } = require('./paths');
const { isMutation } = require('./broker');
const { setCoordinator, runMutation } = require('./mutations');
const { preflight, withWorkspaceGuard } = require('./workspaceGuard');

module.exports = (context) => {
  const output = window.createOutputChannel('LocaleSail MCP');
  const log = (message) => output.appendLine(`[${new Date().toISOString()}] ${message}`);
  const toolSet = createToolSet(context, { log });
  const storagePath = context.globalStorageUri.fsPath;
  let peer = null;
  let token = null;
  let registration = null;
  let generation = 0;
  let retryTimer = null;
  let heartbeatTimer = null;
  let disposed = false;
  let lastError = '';
  const config = () => workspace.getConfiguration('localeSail.mcp');
  const enabled = () => !disposed && workspace.isTrusted !== false && config().get('enabled', false);
  const getPort = () => {
    const value = config().get('port', 39167);
    return Number.isInteger(value) && value > 0 && value < 65536 ? value : 39167;
  };
  const roots = () => (workspace.workspaceFolders || []).filter((folder) => folder.uri.scheme === 'file').map((folder) => canonicalPath(folder.uri.fsPath));
  const checkRoots = (requested) => {
    if (!enabled()) throw failure('workspace-disabled', 'MCP is disabled or this workspace is not trusted');
    const own = roots().map(pathKey);
    if (!Array.isArray(requested) || !requested.length || requested.some((root) => !own.includes(pathKey(root)))) throw failure('workspace-not-connected', 'The requested workspace is no longer connected');
  };
  const handle = async (method, params) => {
    if (method === 'preflight') { checkRoots(params.roots); preflight(params.roots, params.write); return {}; }
    if (method === 'execute') {
      checkRoots(params.roots);
      const write = isMutation(params.name, params.args);
      const task = () => withWorkspaceGuard(params.roots, write, () => toolSet.callTool(params.name, params.args));
      try { return await (write ? runMutation(params.roots, task, true) : task()); }
      catch (error) {
        log(`${error.code || 'operation-failed'}: ${error.message}`);
        window.showWarningMessage(`LocaleSail MCP: ${error.message}`);
        throw error;
      }
    }
    throw failure('unknown-method', `Unknown workspace method: ${method}`);
  };
  const disconnect = () => {
    clearTimeout(retryTimer);
    clearInterval(heartbeatTimer);
    retryTimer = heartbeatTimer = null;
    const old = peer;
    peer = null;
    registration = null;
    if (old) old.dispose();
  };
  const unavailable = () => { throw failure('broker-unavailable', 'LocaleSail MCP is reconnecting. Retry after the workspace reconnects.'); };
  const applyEnabled = async () => {
    const current = ++generation;
    disconnect();
    setCoordinator(enabled() ? { acquire: unavailable, release: async () => {} } : null);
    if (!enabled()) { log('This window is disconnected. The shared service exits after its last window disconnects and remains idle for 60 seconds.'); return; }
    try {
      token = await getSharedToken(storagePath, context.globalState.get('localeSail.mcp.token'));
      const controlToken = await getSharedToken(storagePath, null, 'mcp-control-token');
      if (current !== generation || !enabled()) return;
      const connection = await connectWorker({ storagePath, port: getPort(), token, controlToken, version: pkg.version,
        brokerPath: context.asAbsolutePath(path.join('dist', 'mcp-broker.cjs.js')), roots, handle, log,
        cancelled: () => current !== generation || !enabled(),
        onClose: () => {
          if (current !== generation || !peer) return;
          peer = null;
          registration = null;
          setCoordinator({ acquire: unavailable, release: async () => {} });
          clearInterval(heartbeatTimer);
          if (enabled()) retryTimer = setTimeout(applyEnabled, 1000);
        },
      });
      if (current !== generation || !enabled()) { connection.peer.dispose(); return; }
      peer = connection.peer;
      registration = connection.registration;
      lastError = '';
      const owner = peer;
      setCoordinator({
        acquire: async (requested) => { checkRoots(requested); return (await owner.request('acquire', { roots: requested })).lease; },
        release: (lease) => owner.request('release', { lease }),
      });
      heartbeatTimer = setInterval(() => owner.request('heartbeat', {}).catch(() => owner.dispose()), 10000);
      log(`Connected to independent MCP service (pid ${registration.pid}) at http://127.0.0.1:${getPort()}/mcp. Registered: ${roots().join(', ') || '(no folders)'}`);
    } catch (error) {
      if (current !== generation || !enabled()) return;
      lastError = error.message;
      log(`${error.code || 'connection-failed'}: ${error.message}`);
      retryTimer = setTimeout(applyEnabled, 10000);
    }
  };
  const copyMcpConfig = async () => {
    if (!peer || !token) { window.showWarningMessage(`LocaleSail MCP is not connected. ${lastError || 'Enable localeSail.mcp.enabled in a trusted workspace.'}`); return; }
    await env.clipboard.writeText(JSON.stringify({ mcpServers: { localesail: { type: 'http', url: `http://127.0.0.1:${getPort()}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }, null, 2));
    window.showInformationMessage('LocaleSail MCP configuration copied. The shared endpoint routes requests to their project windows.');
  };
  const showMcpStatus = async () => {
    let status;
    try { status = peer ? await peer.request('status', {}) : null; }
    catch (error) { lastError = error.message; }
    const lines = [`MCP: ${peer ? 'connected (independent service)' : 'disconnected'}`, `Endpoint: http://127.0.0.1:${getPort()}/mcp`, `This window: ${roots().join(', ') || '(no workspace)'}`];
    if (status) lines.push(`Service PID: ${status.pid}`, ...status.workspaces.map((item) => `Window ${item.windowId}: ${item.roots.join(', ')}`), ...status.writes.map((item) => `Write ${item.state}: ${item.workspaceRoot}`));
    if (lastError) lines.push(lastError);
    log(lines.join('\n'));
    const action = await window.showInformationMessage(lines.join('\n'), { modal: true }, 'Copy Configuration', 'Show Output');
    if (action === 'Copy Configuration') await copyMcpConfig();
    if (action === 'Show Output') output.show();
  };
  context.subscriptions.push(
    workspace.onDidChangeConfiguration((event) => { if (event.affectsConfiguration('localeSail.mcp')) applyEnabled(); }),
    workspace.onDidChangeWorkspaceFolders(() => { if (peer) peer.request('updateRoots', { roots: roots() }).catch(() => peer && peer.dispose()); }),
    registerCommand(operation.copyMcpConfig.cmd, copyMcpConfig), registerCommand(operation.showMcpStatus.cmd, showMcpStatus), output,
    { dispose: () => { disposed = true; generation++; setCoordinator(null); disconnect(); } },
  );
  if (workspace.onDidGrantWorkspaceTrust) context.subscriptions.push(workspace.onDidGrantWorkspaceTrust(applyEnabled));
  applyEnabled();
};
