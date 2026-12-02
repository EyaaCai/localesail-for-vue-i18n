# MCP 独立服务

## 进程与路由

- `dist/mcp-broker.cjs.js` 是独立服务入口，随 VSIX 一起打包；扩展使用 VS Code 自带的 Node 运行时启动它，无额外下载和安装步骤。
- 通过共享存储目录的启动锁协调并发启动，公共端口的独占监听保证最终只保留一个服务。占用端口的其他进程不会被终止。
- 扩展窗口通过已鉴权的命名管道／Unix socket 注册工作区；控制令牌与复制给 AI 客户端的公共令牌分开。公共 HTTP 服务只分派工具调用，不使用某个窗口的配置直接操作文件。
- 按真实绝对路径（解析符号链接／junction，Windows 忽略路径大小写）匹配工作区，优先匹配更具体的根目录。工作区外路径拒绝执行。
- 同一服务的窗口需使用一致的版本、令牌、端口与用户存储目录。本地、WSL、SSH、容器以及不同 VS Code 用户配置目录分别隔离。仅连接当前环境的回环地址。
- 关闭某窗口只移除该窗口的路由；最后一个窗口断开、没有未确认写入并空闲 60 秒后退出。

## 配置与写入一致性

`localesailrc.json`／兼容配置文件仍优先；缺省配置通过目标文件 URI 读取 VS Code 的用户、工作区和文件夹设置。项目配置声明为 resource scope，服务端口为 machine scope。

写入流程包括：验证目标工作区、预检未保存文档、获取项目租约、在目标窗口执行编辑、校验文档版本及磁盘快照、保存、释放租约。手动提取／替换／拆分命令在 MCP 开启期间也参与协调。同一项目被多个窗口注册时拒绝写入，避免在不了解另一窗口编辑状态时选择写入方。

服务对工作区执行设置两分钟响应期限。超时只停止等待，不重试、不释放仍在执行的写入租约；任务实际完成才释放。断连租约进入 unknown 状态，记录原扩展宿主 PID，确认原宿主退出才自动清理。租约存入 `mcp-writes-<port>.json`，服务重启后对仍存活的原宿主保持保护。跨项目批量操作可能部分完成，错误提供已完成结果供调用方核实。

这些检查针对协作式编辑冲突，不提供跨多个文件或外部任意程序的原子事务。默认要求先保存当前项目的所有文档；配置输出指向连接工作区之外也会被拒绝。

## 项目格式化

提词后的语言包 JSON、替换后的源码和拆分后的模块，都在目标项目的 VS Code 窗口中格式化并保存。配置按文件 URI 和实际语言读取，支持多根工作区、`[vue]`、`[typescript]`、`[json]` 等语言覆盖。

- 手动命令与 MCP 提词、替换和拆分均在后台完成（包括资源管理器右键入口）：加载文档模型不等于打开编辑器，不新增或关闭标签、不切换活动编辑器、不主动移动光标。执行时可以继续查看其他文件；目标文档或磁盘在执行中发生变化时仍会拦截写入。
- MCP 配置 `editor.defaultFormatter` 为 `esbenp.prettier-vscode` 时，直接调用目标项目的 Prettier（`prettier.prettierPath` 优先，其次项目依赖，最后扩展自带版本）。由 Prettier 读取 `.prettierrc`、`.editorconfig`、覆盖与忽略规则，支持 `prettier.configPath`、`ignorePath`、`requireConfig` 等资源级配置；不会自动安装 Prettier。需要全局 Prettier 时请通过 `prettier.prettierPath` 显式指定。
- 手动命令与 MCP 同时支持内置 JSON formatter，使用相同的 `jsonc-parser` 格式化引擎与目标资源的缩进、`json.format.enable`、`json.format.keepLines` 配置。VS Code 公共 API 无法在不打开编辑器时指定任意默认 formatter；尚无后台适配的已配置 formatter 返回 `formatter-background-unsupported`，不自动打开文件或改用其他 formatter。手动提词、替换和拆分也使用相同的后台格式化链路，不自动打开、关闭标签或切换活动编辑器；只有用户主动点击通知中的 View it 才打开文件。
- 显式缩进设置优先；没有显式设置时，依次参考目标编辑器的有效缩进、目标文档、项目内相邻文件。没有配置默认 formatter 时，兼容已注册的格式化 provider；没有 provider 时保留生成的基础排版。
- 已配置但未安装／启用的 formatter 会返回 `formatter-unavailable`，不静默换用其他 formatter。请在目标项目窗口安装并启用 formatter，并为各语言设置 `editor.defaultFormatter`。无需为此开启 `editor.formatOnSave`；保存时 VS Code 原有保存参与者照常执行。

## 安全与发布

截至 2026-11-18，已核对以下 VS Code 官方资料：

- [Language Server Extension Guide](https://code.visualstudio.com/api/language-extensions/language-server-extension-guide)：官方扩展架构包含扩展启动独立语言服务进程的用法。独立进程本身不是禁止的扩展形态。
- [Publishing Extensions](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)：扩展仍须遵守市场发布、安全与扫描要求。
- [Extension Runtime Security](https://code.visualstudio.com/docs/configure/extensions/extension-runtime-security)：扩展具有宿主环境的执行权限，发布者需对扩展及启动代码负责。

本实现默认关闭、仅受信任工作区启用、只监听回环地址、校验 Bearer Token 及 Host／Origin；令牌和执行代码不从项目配置加载，不安装系统服务或自启动项，所有窗口退出后空闲自动停止。Unix 文件使用用户私有模式；Windows 文件继承 VS Code 用户存储目录权限。最终能否通过上架审核由 VS Marketplace 决定，不能由本地测试保证。

## 验证

- `npm run test:mcp`：公共 HTTP、IPC 鉴权与多工作区路由、首窗口断开、重复窗口、租约、超时保锁、断连、持久化恢复与空闲退出。
- `npm test`：本机 VS Code 隔离测试配置；包含真实文档的提词→替换→拆分、未保存修改／执行中修改拦截、文件夹／语言格式化配置、默认 JSON formatter 与竞争 provider、后台执行无标签／焦点变更、并发格式化，以及使用 VS Code 运行时同时启动两个客户端并复用同一个打包后服务。
- `npm run test:background-mcp`：设置 `VSCODE_EXECUTABLE_PATH` 和 `PRETTIER_EXTENSION_PATH` 为本机安装路径后，启动全新隔离配置，从空编辑器经真实 HTTP 接口执行 MCP 全流程。脚本不主动打开／切换文件，并断言新增标签、活动编辑器变更事件均为 0。使用构建后的扩展和服务，覆盖内置 JSON 与 Prettier 2/3；需要先构建。普通回归测试会主动切换编辑器来模拟用户操作，两者不要混淆。
- `npm run vscode:prepublish`：生成扩展入口和服务入口；VSIX 必须同时包含两份 bundle，以及打包进扩展的 JSON 格式化引擎。

升级后先重新加载原先启用服务的窗口，释放旧版本占用的端口，再确认所有目标工作区已注册。复制一次 MCP 配置并检查状态即可开始调用。
