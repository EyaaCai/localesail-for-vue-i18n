const fs = require('fs');
const path = require('path');
const { startBroker } = require('./broker');
const { ipcPath } = require('./paths');
const { TOOL_DEFINITIONS } = require('./definitions');
const pkg = require('../../package.json');

const STATUS_TOOL = {
  name: 'get_workspace_status',
  description: '查看独立 MCP 服务已连接的 VS Code 工作区和写入任务状态。项目未连接时请先打开项目并启用 MCP；结果待确认的写操作不能自动重试。',
  inputSchema: { type: 'object', properties: {} },
};

const main = async () => {
  const storagePath = process.argv[2];
  const port = Number(process.argv[3]);
  if (!storagePath || !path.isAbsolute(storagePath) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid broker arguments');
  const token = fs.readFileSync(path.join(storagePath, 'mcp-token'), 'utf8').trim();
  const controlToken = fs.readFileSync(path.join(storagePath, 'mcp-control-token'), 'utf8').trim();
  if (!/^[a-f0-9]{48}$/.test(token)) throw new Error('Invalid broker token file');
  if (!/^[a-f0-9]{48}$/.test(controlToken)) throw new Error('Invalid broker control token file');
  const broker = await startBroker({ storagePath, port, token, controlToken, ipcPath: ipcPath(storagePath, port), version: pkg.version,
    listTools: () => TOOL_DEFINITIONS.concat(STATUS_TOOL), onStop: () => process.exit(0) });
  process.once('SIGTERM', () => broker.stop());
  process.once('SIGINT', () => broker.stop());
};

main().catch((error) => {
  // The production bundle strips console output; stderr remains available for startup diagnostics.
  process.stderr.write(`LocaleSail MCP: ${error.code || 'startup-failed'}: ${error.message}\n`);
  process.exitCode = 1;
});
