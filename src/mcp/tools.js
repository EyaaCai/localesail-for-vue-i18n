const { TOOL_DEFINITIONS } = require('./definitions');
const fs = require('fs');
const path = require('path');
const { workspace } = require('../utils/vs');
const { assertOwnedPath, captureDocument } = require('./workspaceGuard');
const retrieveCN = require('../utils/retrieveCN');
const replaceWithI18nKeys = require('../lib/replaceWithI18nKeys');
const updateJson = require('../lib/updateJson');
const generateI18nFilesLogic = require('../lib/generateI18nFilesLogic');

const SUPPORTED_EXTENSIONS = ['.vue', '.js', '.ts', '.jsx', '.tsx'];
const IGNORED_DIRECTORIES = [
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'coverage',
  '.history',
];
const FILE_CONCURRENCY = 4;

const toText = (payload) => JSON.stringify(payload);

const messageOf = (error) => (error && error.message ? error.message : String(error));

const mapLimit = async (items, limit, worker) => {
  const results = new Array(items.length);
  let cursor = 0;
  const lane = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  };
  const laneCount = Math.min(Math.max(limit, 1), items.length);
  const lanes = [];
  for (let i = 0; i < laneCount; i++) {
    lanes.push(lane());
  }
  await Promise.all(lanes);
  return results;
};

const assertTarget = (target) => {
  if (typeof target !== 'string' || target.length === 0) {
    throw new Error('path is required');
  }
  if (!fs.existsSync(target)) {
    throw new Error(`path not found: ${target}`);
  }
  return target;
};

const resolveBatchTargets = (args) => {
  const paths = args && args.paths;
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('paths must be a non-empty array of file or directory paths');
  }
  paths.forEach((item) => {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error('paths items must be non-empty strings');
    }
  });
  return paths;
};

const collectTargetFiles = (target) => {
  const stat = fs.statSync(target);
  if (stat.isFile()) return [target];
  if (!stat.isDirectory()) {
    throw new Error(`unsupported path type: ${target}`);
  }
  const files = [];
  const walk = (dir) => {
    assertOwnedPath(dir);
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.indexOf(entry.name) !== -1) return;
        walk(path.join(dir, entry.name));
      } else if (
        entry.isFile() &&
        SUPPORTED_EXTENSIONS.indexOf(path.extname(entry.name)) !== -1
      ) {
        assertOwnedPath(path.join(dir, entry.name));
        files.push(path.join(dir, entry.name));
      }
    });
  };
  walk(target);
  return files;
};

const collectFilesFromTargets = (targets) => {
  const files = [];
  const errors = [];
  targets.forEach((target) => {
    if (!fs.existsSync(target)) {
      errors.push({ path: target, error: 'path-not-found' });
      return;
    }
    try {
      collectTargetFiles(target).forEach((file) => files.push(file));
    } catch (error) {
      errors.push({ path: target, error: messageOf(error) });
    }
  });
  return { files: Array.from(new Set(files)), errors };
};

const scanFile = async (filePath) => {
  const startedAt = Date.now();
  try {
    const document = await workspace.openTextDocument(filePath);
    captureDocument(document);
    const entriesMap = retrieveCN({ document });
    return Object.assign(
      { file: filePath, entries: Object.values(entriesMap) },
      { ms: Date.now() - startedAt },
    );
  } catch (error) {
    return {
      file: filePath,
      entries: [],
      error: messageOf(error),
      ms: Date.now() - startedAt,
    };
  }
};

const extractChinese = async (args) => {
  const batch = Array.isArray(args && args.paths);
  let singleTarget = null;
  let targets;
  if (batch) {
    targets = resolveBatchTargets(args);
  } else {
    singleTarget = assertTarget(args && args.path);
    targets = [singleTarget];
  }
  const { files, errors } = collectFilesFromTargets(targets);
  const results = await mapLimit(files, FILE_CONCURRENCY, scanFile);
  const fileResults = results.filter((item) => item.entries.length > 0 && !item.error);
  const totalEntries = results.reduce((sum, item) => sum + item.entries.length, 0);
  const payload = batch
    ? { targets, fileCount: files.length, totalEntries, files: fileResults }
    : { target: singleTarget, fileCount: files.length, totalEntries, files: fileResults };
  const allErrors = errors.concat(
    results
      .filter((item) => item.error)
      .map((item) => ({ path: item.file, error: item.error })),
  );
  if (allErrors.length > 0) payload.errors = allErrors;
  return payload;
};

const applyOne = async (target, context) => {
  const startedAt = Date.now();
  if (!fs.existsSync(target)) {
    return { file: target, ok: false, error: 'path-not-found', ms: Date.now() - startedAt };
  }
  try {
    const document = await workspace.openTextDocument(target);
    captureDocument(document);
    const outcome = await replaceWithI18nKeys({
      editor: { document },
      context,
      headless: true,
    });
    return Object.assign(
      { file: target, ms: Date.now() - startedAt },
      outcome || { ok: false, error: 'unknown-error' },
    );
  } catch (error) {
    return { file: target, ok: false, error: error.code || 'operation-failed', message: messageOf(error), details: error.details, ms: Date.now() - startedAt };
  }
};

const applyI18nKeys = async (args, context) => {
  if (!Array.isArray(args && args.paths)) {
    const target = assertTarget(args && args.path);
    return applyOne(target, context);
  }
  const targets = resolveBatchTargets(args);
  const results = await mapLimit(targets, FILE_CONCURRENCY, (target) =>
    applyOne(target, context),
  );
  const okCount = results.filter((item) => item.ok).length;
  return {
    totalFiles: results.length,
    okCount,
    failedCount: results.length - okCount,
    ok: okCount === results.length,
    results,
  };
};

const writeOne = async (target, context, dryRun) => {
  const startedAt = Date.now();
  if (!fs.existsSync(target)) {
    return { file: target, ok: false, error: 'path-not-found', ms: Date.now() - startedAt };
  }
  try {
    const document = await workspace.openTextDocument(target);
    captureDocument(document);
    const outcome = await updateJson({
      editor: { document },
      context,
      headless: true,
      dryRun,
    });
    return Object.assign(
      { file: target, ms: Date.now() - startedAt },
      outcome || { ok: false, error: 'unknown-error' },
    );
  } catch (error) {
    return { file: target, ok: false, error: error.code || 'operation-failed', message: messageOf(error), details: error.details, ms: Date.now() - startedAt };
  }
};

// 暂存 JSON 的读改写必须串行，批量与并发调用共用同一把进程内锁
let stagingWriteQueue = Promise.resolve();

const withStagingWriteLock = (task) => {
  const next = stagingWriteQueue.then(() => task());
  stagingWriteQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
};

const writeLocale = async (args, context) => {
  const dryRun = Boolean(args && args.dryRun);
  if (!Array.isArray(args && args.paths)) {
    const target = assertTarget(args && args.path);
    return withStagingWriteLock(() => writeOne(target, context, dryRun));
  }
  const targets = resolveBatchTargets(args);
  return withStagingWriteLock(async () => {
    const results = [];
    for (const target of targets) {
      results.push(await writeOne(target, context, dryRun));
    }
    const okCount = results.filter((item) => item.ok).length;
    return {
      dryRun,
      totalFiles: results.length,
      okCount,
      failedCount: results.length - okCount,
      ok: okCount === results.length,
      results,
    };
  });
};

const splitLocaleModules = async (args, context) => {
  const target = assertTarget(args.path);
  const outcome = await generateI18nFilesLogic({
    context,
    uri: { fsPath: target },
    headless: true,
    dryRun: Boolean(args.dryRun),
  });
  return outcome || { ok: false, error: 'unknown-error' };
};

const createToolSet = (context, options) => {
  const log =
    options && typeof options.log === 'function' ? options.log : () => {};
  const dispatch = (name, args) => {
    if (name === 'extract_chinese') return extractChinese(args);
    if (name === 'apply_i18n_keys') return applyI18nKeys(args, context);
    if (name === 'write_locale') return writeLocale(args, context);
    if (name === 'split_locale_modules') return splitLocaleModules(args, context);
    throw new Error(`Unknown tool: ${name}`);
  };
  return {
    listTools: () => TOOL_DEFINITIONS,
    callTool: async (name, args) => {
      const startedAt = Date.now();
      const targetCount =
        args && Array.isArray(args.paths) ? args.paths.length : 1;
      try {
        const payload = await dispatch(name, args || {});
        const ms = Date.now() - startedAt;
        const summary = [];
        if (payload && typeof payload.fileCount === 'number') {
          summary.push(`files=${payload.fileCount}`);
        }
        if (payload && typeof payload.totalFiles === 'number') {
          summary.push(`files=${payload.totalFiles} ok=${payload.okCount}`);
        }
        log(
          `tools/call ${name} targets=${targetCount}${summary
            .map((item) => ` ${item}`)
            .join('')} ms=${ms}`,
        );
        const result =
          payload && typeof payload === 'object'
            ? Object.assign({}, payload, { timing: { ms } })
            : payload;
        return toText(result);
      } catch (error) {
        const ms = Date.now() - startedAt;
        log(
          `tools/call ${name} targets=${targetCount} ms=${ms} error=${messageOf(
            error,
          )}`,
        );
        throw error;
      }
    },
  };
};

module.exports = { createToolSet, TOOL_DEFINITIONS };
module.exports._private = {
  mapLimit,
  resolveBatchTargets,
  collectFilesFromTargets,
};
