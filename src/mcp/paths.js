const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const canonicalPath = (value) => {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw Object.assign(new Error('An absolute file path is required'), { code: 'invalid-path' });
  }
  let current = path.resolve(value);
  const suffix = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...suffix);
};

const pathKey = (value) => {
  const resolved = canonicalPath(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const containsPath = (root, target) => {
  const relative = path.relative(pathKey(root), pathKey(target));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

const ipcPath = (storagePath, port) => {
  const hash = crypto.createHash('sha256').update(`${pathKey(storagePath)}:${port}`).digest('hex').slice(0, 24);
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\localesail-${hash}`
    : path.join(os.tmpdir(), `localesail-${hash}.sock`);
};

const failure = (code, message, details) => Object.assign(new Error(message), { code, details });

module.exports = { canonicalPath, pathKey, containsPath, ipcPath, failure };
