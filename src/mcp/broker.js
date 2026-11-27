const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createPeer } = require('./ipc');
const { startMcpServer } = require('./server');
const { canonicalPath, pathKey, containsPath, failure } = require('./paths');

const BROKER_PROTOCOL = 1;
const isMutation = (name, args = {}) => name !== 'extract_chinese' && name !== 'get_workspace_status' && !((name === 'write_locale' || name === 'split_locale_modules') && args.dryRun === true);
const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
};

const startBroker = async (options) => {
  const workers = new Map();
  const controlToken = options.controlToken;
  if (typeof controlToken !== 'string' || !/^[a-f0-9]{48}$/.test(controlToken)) throw failure('invalid-control-token', 'A separate workspace control token is required');
  const locks = new Map();
  const peers = new Set();
  const idleMs = options.idleMs === undefined ? 60000 : options.idleMs;
  const taskTimeoutMs = options.taskTimeoutMs || 120000;
  let idleSince = Date.now();
  let stopped = false;
  let httpServer;
  const journalPath = options.storagePath ? path.join(options.storagePath, `mcp-writes-${options.port}.json`) : null;
  const persistLocks = () => {
    if (!journalPath) return;
    const temporary = `${journalPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(Array.from(locks.entries())), { mode: 0o600 });
    fs.renameSync(temporary, journalPath);
  };
  if (journalPath && fs.existsSync(journalPath)) {
    const previous = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    if (!Array.isArray(previous)) throw failure('invalid-write-journal', 'Inspect the MCP write journal before restarting');
    previous.forEach(([root, lock]) => {
      if (!path.isAbsolute(root) || !lock || !Number.isInteger(lock.pid) || lock.pid < 1) throw failure('invalid-write-journal', 'Invalid MCP write journal');
      if (isAlive(lock.pid)) locks.set(pathKey(root), Object.assign({}, lock, { unknown: true }));
    });
  }

  const routesFor = (target) => {
    const routes = [];
    workers.forEach((worker) => worker.roots.forEach((root) => {
      if (containsPath(root, target)) routes.push({ worker, root });
    }));
    routes.sort((a, b) => b.root.length - a.root.length);
    return routes;
  };
  const cleanLocks = () => {
    let changed = false;
    locks.forEach((lock, key) => {
      if (lock.unknown && !isAlive(lock.pid)) { locks.delete(key); changed = true; }
    });
    if (changed) persistLocks();
  };
  const assertAvailable = (roots) => {
    cleanLocks();
    roots.forEach((root) => locks.forEach((lock, held) => {
      if (containsPath(held, root) || containsPath(root, held)) {
        throw failure(lock.unknown ? 'write-state-unknown' : 'workspace-busy',
          lock.unknown ? 'Previous writer disconnected. Close its VS Code window before retrying; inspect files for partial changes.' : 'Another LocaleSail write is running in this workspace', { workspaceRoot: root });
      }
    }));
  };
  const assertUniqueWriter = (root, worker) => {
    const other = Array.from(workers.values()).find((candidate) => candidate !== worker && candidate.roots.some((candidateRoot) => containsPath(candidateRoot, root) || containsPath(root, candidateRoot)));
    if (other) throw failure('workspace-ambiguous', 'This project is open in multiple connected windows. Keep one connected window before writing.', { workspaceRoot: root });
  };
  const acquire = (roots, worker) => {
    roots.forEach((root) => assertUniqueWriter(root, worker));
    assertAvailable(roots);
    const lease = crypto.randomBytes(16).toString('hex');
    roots.forEach((root) => locks.set(pathKey(root), { lease, workerId: worker.id, pid: worker.pid, unknown: false }));
    try { persistLocks(); }
    catch (error) { roots.forEach((root) => locks.delete(pathKey(root))); throw error; }
    return lease;
  };
  const release = (lease, worker) => {
    const removed = [];
    locks.forEach((lock, key) => {
      if (lock.lease === lease && lock.workerId === worker.id) { removed.push([key, lock]); locks.delete(key); }
    });
    if (!removed.length) return;
    try { persistLocks(); }
    catch (error) {
      removed.forEach(([key, lock]) => locks.set(key, Object.assign({}, lock, { unknown: true })));
      process.stderr.write(`LocaleSail MCP write journal: ${error.message}\n`);
    }
  };
  const status = () => ({
    ok: true, pid: process.pid, version: options.version, protocol: BROKER_PROTOCOL,
    workspaces: Array.from(workers.values()).map((worker) => ({ windowId: worker.id, roots: worker.roots, pid: worker.pid })),
    writes: Array.from(locks.entries()).map(([root, lock]) => ({ workspaceRoot: root, windowId: lock.workerId, state: lock.unknown ? 'unknown' : 'running' })),
  });

  const callTool = async (name, args) => {
    const startedAt = Date.now();
    args = args || {};
    if (name === 'get_workspace_status') return JSON.stringify(status());
    if (!['extract_chinese', 'apply_i18n_keys', 'write_locale', 'split_locale_modules'].includes(name)) throw failure('unknown-tool', `Unknown tool: ${name}`);
    if (args.path !== undefined && args.paths !== undefined) throw failure('invalid-path', 'Use either path or paths, not both');
    if (args.paths !== undefined && (!Array.isArray(args.paths) || name === 'split_locale_modules')) throw failure('invalid-path', 'This tool requires the documented path or paths input');
    if (args.dryRun !== undefined && (typeof args.dryRun !== 'boolean' || !['write_locale', 'split_locale_modules'].includes(name))) throw failure('invalid-arguments', 'dryRun is supported only by write_locale and split_locale_modules');
    const targets = Array.isArray(args.paths) ? args.paths : [args.path];
    if (!targets.length) throw failure('invalid-path', 'paths must not be empty');
    const groups = new Map();
    targets.forEach((target, index) => {
      const resolved = canonicalPath(target);
      const routes = routesFor(resolved);
      if (!routes.length) throw failure('workspace-not-connected', 'Open the target project in VS Code and enable LocaleSail MCP there', { path: target });
      const { worker, root } = routes[0];
      if (isMutation(name, args)) assertUniqueWriter(root, worker);
      if (!groups.has(worker.id)) groups.set(worker.id, { worker, roots: new Set(), targets: [], indices: [] });
      const group = groups.get(worker.id);
      group.roots.add(root);
      group.targets.push(resolved);
      group.indices.push(index);
    });
    // Preflight every workspace before starting a cross-project batch.
    for (const group of groups.values()) {
      const roots = Array.from(group.roots);
      if (isMutation(name, args)) assertAvailable(roots);
      await group.worker.peer.request('preflight', { roots, write: isMutation(name, args) });
    }
    const responses = [];
    for (const group of groups.values()) {
      const roots = Array.from(group.roots);
      let timer;
      try {
        const lease = isMutation(name, args) ? acquire(roots, group.worker) : null;
        const forwarded = Object.assign({}, args, Array.isArray(args.paths) ? { paths: group.targets } : { path: group.targets[0] });
        const execution = group.worker.peer.request('execute', { name, args: forwarded, roots }, 0);
        // Keep the lease until execution actually finishes, even after the caller times out.
        execution.then(() => release(lease, group.worker), (error) => {
          if (error.code === 'worker-disconnected') locks.forEach((lock) => { if (lock.lease === lease) lock.unknown = true; });
          else release(lease, group.worker);
        });
        const result = await Promise.race([execution, new Promise((_, reject) => {
          timer = setTimeout(() => reject(failure('operation-timeout', 'Workspace operation timed out; it has not been retried. Inspect workspace status before writing again.', { roots })), taskTimeoutMs);
        })]);
        responses.push({ group, result: JSON.parse(result) });
      } catch (error) {
        if (responses.length) error.details = Object.assign({}, error.details, { partial: true, completed: responses.map(({ group: done, result }) => ({ targets: done.targets, result })), failedTargets: group.targets });
        throw error;
      } finally { clearTimeout(timer); }
    }
    if (responses.length === 1) return JSON.stringify(Object.assign({}, responses[0].result, { workspaceRoots: Array.from(responses[0].group.roots) }));
    if (name === 'extract_chinese') {
      const results = responses.map(({ result }) => result);
      return JSON.stringify({ targets, fileCount: results.reduce((n, r) => n + r.fileCount, 0), totalEntries: results.reduce((n, r) => n + r.totalEntries, 0), files: [].concat(...results.map((r) => r.files)), errors: [].concat(...results.map((r) => r.errors || [])), timing: { ms: Date.now() - startedAt } });
    }
    const results = new Array(targets.length);
    responses.forEach(({ group, result }) => group.indices.forEach((index, local) => { results[index] = result.results[local]; }));
    const okCount = results.filter((result) => result.ok).length;
    return JSON.stringify({ ok: okCount === results.length, totalFiles: results.length, okCount, failedCount: results.length - okCount, results, timing: { ms: Date.now() - startedAt } });
  };

  const ipcServer = net.createServer((socket) => {
    let worker;
    const authTimer = setTimeout(() => socket.destroy(), 5000);
    const peer = createPeer(socket, async (method, params) => {
      if (!worker) {
        if (method !== 'register' || typeof params.token !== 'string' || Buffer.byteLength(params.token) !== Buffer.byteLength(controlToken) || !crypto.timingSafeEqual(Buffer.from(params.token), Buffer.from(controlToken))) {
          throw failure('unauthorized', 'Invalid workspace credentials');
        }
        if (params.protocol !== BROKER_PROTOCOL || params.version !== options.version) throw failure('broker-version-mismatch', 'Close older LocaleSail windows and reopen them to use the updated service');
        if (!Number.isInteger(params.pid) || params.pid <= 0) throw failure('invalid-worker', 'Invalid worker process');
        const roots = (params.roots || []).map(canonicalPath);
        worker = { id: crypto.randomBytes(12).toString('hex'), pid: params.pid, roots, peer, lastSeen: Date.now() };
        workers.set(worker.id, worker);
        clearTimeout(authTimer);
        return { windowId: worker.id, pid: process.pid, protocol: BROKER_PROTOCOL, version: options.version };
      }
      worker.lastSeen = Date.now();
      if (method === 'heartbeat') return {};
      if (method === 'updateRoots') { worker.roots = (params.roots || []).map(canonicalPath); return {}; }
      if (method === 'status') return status();
      if (method === 'acquire') {
        const roots = (params.roots || []).map(canonicalPath);
        if (!roots.length || roots.some((root) => !worker.roots.some((own) => pathKey(own) === pathKey(root)))) throw failure('invalid-workspace', 'Cannot acquire another workspace');
        return { lease: acquire(roots, worker) };
      }
      if (method === 'release') { release(params.lease, worker); return {}; }
      throw failure('unknown-method', `Unknown broker method: ${method}`);
    }, () => {
      clearTimeout(authTimer);
      peers.delete(peer);
      if (worker) {
        workers.delete(worker.id);
        locks.forEach((lock) => { if (lock.workerId === worker.id) lock.unknown = true; });
        try { persistLocks(); } catch (error) { process.stderr.write(`LocaleSail MCP write journal: ${error.message}\n`); }
      }
      if (worker && !workers.size) idleSince = Date.now();
    });
    peers.add(peer);
  });
  // Claim the public port first: an occupied endpoint is never killed or replaced.
  httpServer = await startMcpServer({ port: options.port, token: options.token, listTools: options.listTools, callTool, serverName: 'LocaleSail for Vue i18n', serverVersion: options.version });
  try {
    if (process.platform !== 'win32' && fs.existsSync(options.ipcPath)) {
      await new Promise((resolve, reject) => {
        const probe = net.connect(options.ipcPath);
        const timeout = setTimeout(() => { probe.destroy(); reject(failure('ipc-address-in-use', 'Workspace socket is already in use')); }, 1500);
        probe.once('connect', () => { clearTimeout(timeout); probe.destroy(); reject(failure('ipc-address-in-use', 'Workspace socket is already in use')); });
        probe.once('error', (error) => {
          clearTimeout(timeout);
          if (error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT') { reject(error); return; }
          try { fs.unlinkSync(options.ipcPath); } catch (removeError) { if (removeError.code !== 'ENOENT') { reject(removeError); return; } }
          resolve();
        });
      });
    }
    await new Promise((resolve, reject) => { ipcServer.once('error', reject); ipcServer.listen(options.ipcPath, resolve); });
    if (process.platform !== 'win32') fs.chmodSync(options.ipcPath, 0o600);
  } catch (error) {
    httpServer.close();
    throw error;
  }
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    peers.forEach((peer) => peer.dispose());
    if (httpServer.closeAllConnections) httpServer.closeAllConnections();
    await Promise.all([new Promise((resolve) => httpServer.close(resolve)), new Promise((resolve) => ipcServer.close(resolve))]);
    if (options.onStop) options.onStop();
  };
  const timer = setInterval(() => {
    try { cleanLocks(); } catch (error) { process.stderr.write(`LocaleSail MCP write journal: ${error.message}\n`); }
    workers.forEach((worker) => { if (Date.now() - worker.lastSeen > 35000) worker.peer.dispose(); });
    if (!workers.size && !locks.size && Date.now() - idleSince >= idleMs) stop();
  }, Math.min(1000, idleMs));
  return { stop, status, callTool, address: httpServer.address() };
};

module.exports = { startBroker, BROKER_PROTOCOL, isMutation };
