const { containsPath, pathKey, failure } = require('./paths');

const activeRoots = new Set();
let coordinator = null;
const setCoordinator = (value) => { coordinator = value; };

const runMutation = async (roots, task, remote = false) => {
  const normalized = Array.from(new Set(roots.map(pathKey)));
  normalized.forEach((root) => activeRoots.forEach((active) => {
    if (containsPath(active, root) || containsPath(root, active)) throw failure('workspace-busy', 'Another LocaleSail operation is running in this workspace');
  }));
  normalized.forEach((root) => activeRoots.add(root));
  let lease;
  const owner = coordinator;
  try {
    if (owner && !remote) lease = await owner.acquire(normalized);
    return await task();
  } finally {
    try { if (lease) await owner.release(lease); }
    catch (_) { /* The broker retains an unacknowledged lease for inspection. */ }
    finally { normalized.forEach((root) => activeRoots.delete(root)); }
  }
};

module.exports = { runMutation, setCoordinator, hasCoordinator: () => Boolean(coordinator) };
