const fs = require('fs');
const path = require('path');
const net = require('net');
const { runTests } = require('vscode-test');

// Optional real-formatter smoke test over public MCP HTTP and registered IDE commands.
// No test step opens an editor or switches tabs.
async function main() {
  const code = process.env.VSCODE_EXECUTABLE_PATH;
  const prettier = process.env.PRETTIER_EXTENSION_PATH;
  if (!code || !prettier)
    throw new Error(
      'Set VSCODE_EXECUTABLE_PATH and PRETTIER_EXTENSION_PATH to local installations.',
    );
  const repo = path.resolve(__dirname, '..');
  const testRoot = path.join(
    repo,
    '.vscode-test',
    `background-mcp-${Date.now()}`,
  );
  const profile = path.join(testRoot, 'profile');
  fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  fs.writeFileSync(
    path.join(profile, 'User/settings.json'),
    JSON.stringify({
      'localeSail.mcp.enabled': true,
      'localeSail.mcp.port': port,
      'workbench.startupEditor': 'none',
      'window.restoreWindows': 'none',
    }),
  );
  const folders = ['a', 'b'].map((name, index) => {
    const root = path.join(testRoot, name);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, '.vscode'));
    fs.writeFileSync(
      path.join(root, 'package.json'),
      '{"name":"background-mcp-smoke"}',
    );
    fs.writeFileSync(
      path.join(root, 'localesailrc.json'),
      JSON.stringify({
        defaultLocalesPath: 'locales',
        langFile: 'zh-cn.json',
        useCompactPathMode: true,
        useCompactModeBasePath: 'src',
        generateI18nFilesOutputDir: 'lang',
        generateI18nFilesExt: 'ts',
        notAlertBeforeUpdateI18n: true,
      }),
    );
    fs.writeFileSync(
      path.join(root, '.editorconfig'),
      'root = true\n[*]\nindent_style = space\nindent_size = 3\nend_of_line = lf\n',
    );
    fs.writeFileSync(
      path.join(root, '.prettierrc.json'),
      JSON.stringify(
        index
          ? { singleQuote: true, semi: true, useTabs: true, printWidth: 45 }
          : { singleQuote: false, semi: false, printWidth: 45 },
      ),
    );
    fs.writeFileSync(
      path.join(root, '.vscode/settings.json'),
      JSON.stringify({
        '[typescript]': {
          'editor.defaultFormatter': 'esbenp.prettier-vscode',
          'editor.formatOnSave': false,
        },
        '[json]': {
          'editor.defaultFormatter': index
            ? 'esbenp.prettier-vscode'
            : 'vscode.json-language-features',
          'editor.formatOnSave': false,
        },
        ...(index
          ? {
              'prettier.prettierPath': path.join(
                prettier,
                'node_modules/prettier/index.cjs',
              ),
            }
          : {}),
      }),
    );
    fs.writeFileSync(
      path.join(root, 'src/page.ts'),
      "const options={\nlabel:'测试文案'\n};\n",
    );
    return { path: root };
  });
  const workspaceFile = path.join(testRoot, 'test.code-workspace');
  fs.writeFileSync(workspaceFile, JSON.stringify({ folders }));
  process.env.LOCALESAIL_SMOKE_PORT = String(port);
  process.env.LOCALESAIL_SMOKE_STORAGE = path.join(
    profile,
    'User/globalStorage/eyaa.localesail-for-vue-i18n',
  );
  await runTests({
    vscodeExecutablePath: code,
    extensionDevelopmentPath: repo,
    extensionTestsPath: path.join(__dirname, 'background-mcp/index.js'),
    launchArgs: [
      workspaceFile,
      `--extensionDevelopmentPath=${prettier}`,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      `--user-data-dir=${profile}`,
      `--extensions-dir=${path.join(testRoot, 'extensions')}`,
    ],
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
