const { failure } = require('./paths');

const MAX_FRAME_BYTES = 16 * 1024 * 1024;

// Bidirectional RPC. A timeout does not cancel or replay a mutation.
const createPeer = (socket, handle, onClose = () => {}) => {
  let nextId = 0;
  let buffer = '';
  let closed = false;
  const pending = new Map();
  socket.setEncoding('utf8');
  const send = (message) => {
    if (closed || socket.destroyed) throw failure('worker-disconnected', 'Workspace connection closed');
    const frame = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw failure('response-too-large', 'IPC message exceeds 16 MiB');
    socket.write(frame);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    pending.forEach(({ reject, timer }) => {
      clearTimeout(timer);
      reject(failure('worker-disconnected', 'Workspace disconnected; an interrupted write may have partially completed'));
    });
    pending.clear();
    onClose();
  };
  const receive = async (message) => {
    if (!message || typeof message !== 'object') throw new Error('Invalid IPC message');
    if (typeof message.method === 'string') {
      try {
        const result = await handle(message.method, message.params || {});
        send({ id: message.id, result });
      } catch (error) {
        try {
          send({ id: message.id, error: { code: error.code || 'operation-failed', message: error.message, details: error.details } });
        } catch (_) { socket.destroy(); }
      }
    } else {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(failure(message.error.code, message.error.message, message.error.details));
      else entry.resolve(message.result);
    }
  };
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) { socket.destroy(); return; }
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try { receive(JSON.parse(line)).catch(() => socket.destroy()); }
      catch (_) { socket.destroy(); return; }
    }
  });
  socket.on('error', close);
  socket.on('close', close);
  return {
    request: (method, params, timeout = 10000) => new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = timeout > 0 ? setTimeout(() => {
        pending.delete(id);
        reject(failure('request-timeout', `Timed out waiting for ${method}`));
      }, timeout) : null;
      pending.set(id, { resolve, reject, timer });
      try { send({ id, method, params }); }
      catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
    }),
    dispose: () => { socket.destroy(); close(); },
  };
};

module.exports = { createPeer };
