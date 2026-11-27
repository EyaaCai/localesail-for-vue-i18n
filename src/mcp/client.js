const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createPeer } = require('./ipc');
const { ipcPath, failure } = require('./paths');
const { BROKER_PROTOCOL } = require('./broker');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getSharedToken = async (storagePath, previousToken, fileName = 'mcp-token') => {
  fs.mkdirSync(storagePath, { recursive: true, mode: 0o700 });
  const target = path.join(storagePath, fileName);
  const seed = /^[a-f0-9]{48}$/.test(previousToken || '') ? previousToken : crypto.randomBytes(24).toString('hex');
  try { fs.writeFileSync(target, seed, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  // Another window may have created the file but not finished its synchronous write yet.
  for (let attempt = 0; attempt < 10; attempt++) {
    const token = fs.readFileSync(target, 'utf8').trim();
    if (/^[a-f0-9]{48}$/.test(token)) return token;
    await wait(50);
  }
  throw failure('invalid-token-file', 'MCP token file is invalid. Inspect it before reconnecting.');
};

const connect = (address, handle, onClose) => new Promise((resolve, reject) => {
  const socket = net.connect(address);
  const timer = setTimeout(() => { socket.destroy(); reject(failure('connection-timeout', 'MCP service connection timed out')); }, 1500);
  const onError = (error) => { clearTimeout(timer); reject(error); };
  socket.once('error', onError);
  socket.once('connect', () => {
    clearTimeout(timer);
    socket.removeListener('error', onError);
    resolve(createPeer(socket, handle, onClose));
  });
});

const launchBroker = (options) => {
  const lockPath = path.join(options.storagePath, `mcp-start-${options.port}.lock`);
  let descriptor;
  try { descriptor = fs.openSync(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // A stale launch lock does not authorize terminating the process holding the port.
    let stat;
    try { stat = fs.statSync(lockPath); } catch (statError) { if (statError.code === 'ENOENT') return; throw statError; }
    if (Date.now() - stat.mtimeMs > 15000) {
      try { fs.unlinkSync(lockPath); } catch (_) { /* another launcher won */ }
    }
    return;
  }
  try { fs.writeFileSync(descriptor, String(process.pid)); }
  finally { fs.closeSync(descriptor); }
  const logFd = fs.openSync(path.join(options.storagePath, 'mcp-broker.log'), 'a', 0o600);
  const childEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
  delete childEnv.NODE_OPTIONS;
  delete childEnv.VSCODE_INSPECTOR_OPTIONS;
  try {
    const child = spawn(process.execPath, [options.brokerPath, options.storagePath, String(options.port)], {
      detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd], env: childEnv,
    });
    child.on('error', (error) => { if (options.log) options.log(`Broker launch failed: ${error.message}`); });
    child.unref();
  } finally { fs.closeSync(logFd); }
};

const connectWorker = async (options) => {
  const address = ipcPath(options.storagePath, options.port);
  let lastError;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (options.cancelled && options.cancelled()) throw failure('connection-cancelled', 'MCP was disabled');
    let peer;
    try {
      peer = await connect(address, options.handle, options.onClose);
      const registration = await peer.request('register', { token: options.controlToken, protocol: BROKER_PROTOCOL, version: options.version, pid: process.pid, roots: options.roots() });
      const lockPath = path.join(options.storagePath, `mcp-start-${options.port}.lock`);
      try { if (fs.readFileSync(lockPath, 'utf8') === String(process.pid)) fs.unlinkSync(lockPath); } catch (_) { /* not our launch lock */ }
      return { peer, registration };
    } catch (error) {
      if (peer) { peer.dispose(); throw error; }
      lastError = error;
      if (error.code === 'broker-version-mismatch' || error.code === 'unauthorized') throw error;
      if (attempt === 0 || attempt === 35) launchBroker(options);
      await wait(200);
    }
  }
  throw failure('broker-unavailable', `Could not connect to MCP service on port ${options.port}. Check mcp-broker.log and whether an older extension occupies the port. ${lastError ? lastError.message : ''}`);
};

module.exports = { getSharedToken, connectWorker };
