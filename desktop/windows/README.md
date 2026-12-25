# PaperGrader.exe 原生 Windows 启动器构建与运行说明

`PaperGrader.exe` 是一个小型 Win32 x64 GUI 程序（C++17，MSVC `/MT` 静态链接运行库），用户端**无需安装编译器、Node.js、npm 或 Electron**。构建编译器只在打包阶段使用。

## 1. 构建前提

构建机需要（仅需构建机）：
- Windows x64 构建环境。
- Visual Studio 2022 Build Tools（或更高版本），包含 **MSVC v143 x64/x86 生成工具** 与 **Windows 10/11 SDK**。
- 执行脚本通过 `vswhere.exe` 自动定位 MSVC 与 Windows SDK；也可显式传参：
  - `-VcToolsDir`（包含 `bin\Hostx64\x64\cl.exe` 的目录）
  - `-WindowsSdkDir`（包含 `Include\<版本>` 与 `Lib\<版本>` 的目录）与 `-WindowsSdkVersion`
  - 或环境变量 `PG_VC_TOOLS_DIR`、`PG_WINDOWS_SDK_DIR`、`PG_WINDOWS_SDK_VERSION`

## 2. 构建命令

单独编译启动器：

```powershell
.\desktop\windows\build-launcher.ps1 -OutExe ".\build\launcher\PaperGrader.exe"
```

完整便携包（推荐，自动调用上述脚本并内嵌官方 Node）：

```powershell
.\scripts\build-desktop-win.ps1 -NodeArchive $env:PAPER_GRADER_NODE_ZIP
```

`PaperGrader.exe` 内嵌的期望版本来自单一版本来源 `desktop/lib/version.mjs` 的 `DESKTOP_VERSION`（编译时通过宏 `PG_DESKTOP_VERSION` 与 EXE 版本资源注入），与 `/api/health` 的 `version` 完全一致；不会改动根包 `package.json` 的扩展版本。

## 3. 运行时行为契约

- 以自身 EXE 绝对路径（`GetModuleFileNameW`）定位安装根目录，不依赖当前工作目录。
- 服务子进程为 `<根目录>\runtime\node.exe`，参数为 `<根目录>\desktop\server.mjs` 绝对路径，工作目录设为根目录，端口固定 `4318`。通过宽字符 `CreateProcessW`（`CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT`）直接启动，**不经过 cmd 拼接、不调用 PowerShell/curl/ping**。
- 子进程环境受控：移除 `ELECTRON_RUN_AS_NODE`、`NODE_OPTIONS`、`NODE_USE_ENV_PROXY`（避免 Electron 环境变量干扰与双重代理），注入 `PORT=4318` 和本实例管道名/实例记录路径，环境块按 Windows 规范排序并以双 NUL 结尾。
- 启动前创建安装目录级互斥（`Local\PGDesktopBoot_<hash>`）与托盘驻留互斥（`Local\PGDesktopSup_<hash>`）。已有托盘实例驻留时，重复双击仅向驻留窗口发送“打开阅卷台”命令并退出，不再启动新服务或第二个托盘图标。
- 复用既有服务的条件（全部满足才复用，缺一不可）：
  1. 直连 `127.0.0.1:4318/api/health` 返回 200，且 `ok=true`、`app=gemini-paper-grader-desktop`、`platform=win32`；
  2. 健康响应 `version` 主版本号与本程序期望版本一致；
  3. `%LOCALAPPDATA%\GeminiPaperGraderDesktop\instances\<hash>.json` 本地实例记录存在，记录的 `installRoot` 与当前安装目录一致；
  4. `OpenProcess` 核对进程存活、启动时间（`GetProcessTimes`）合理且进程映像路径为当前目录的 `runtime\node.exe`；
  5. 按当前安装目录哈希计算的固定命名管道 `\\.\pipe\GeminiPaperGrader_<hash>` 接受带随机 token 的 `STATUS`，且返回的 `pid`、`listenPort`、`installRoot` 完全匹配。
- **归属失败或端口被占用时绝不误连、绝不杀对方进程、绝不自动换端口**：其他软件占 4318 退出码 `4`；其他安装目录/旧版/归属不明占 4318 退出码 `7`；缺少 `runtime\node.exe` 或 `server.mjs` 退出码 `3`；子进程提前退出退出码 `6`；启动超时退出码 `5`（默认 20 秒，可用环境变量 `PAPER_GRADER_START_TIMEOUT_MS` 覆盖）。失败时弹出对话框说明原因、日志路径和恢复办法；使用 `--no-dialog` 时改为写 stderr。
- 服务就绪后打开浏览器窗口：Chrome 优先（`ProgramFiles`/`ProgramFiles(x86)` 下），Edge 次选，默认浏览器兜底；独立窗口参数 `--app=http://127.0.0.1:4318 --window-size=1440,920 --user-data-dir="%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile"`。关闭浏览器窗口后服务继续驻留，托盘图标保留。
- 托盘菜单提供 **“打开阅卷台”** 和 **“退出服务”**。退出前弹出确认提示；确认后通过命名管道发送 `CLOSE <token>`，服务端校验 token 后调用 `app.close()` 并退出（管道输出 `BYE`）。启动器等待进程退出并确认 4318 释放后移除托盘退出；超时仅允许对本进程 `CreateProcess` 自建且仍存活的子进程句柄做兜底清理，**绝不结束其他 Node 程序**。
- 日志目录：`%LOCALAPPDATA%\GeminiPaperGraderDesktop\Logs\`（`launcher.log` 与 `service.log`），日志会脱敏 URL 内嵌凭据，不记录密钥、试卷内容或代理密码。

## 4. 运维/自动化辅助参数

- `--no-browser`（或环境变量 `PAPER_GRADER_NO_BROWSER=1`）：完成健康与归属检查但仍启动驻留，只把将打开的浏览器目标与参数写入 `launcher.log`，不真正弹出窗口（用于无头验证）。
- `--no-dialog`（或 `PAPER_GRADER_NO_DIALOG=1`）：失败时不弹模态框，改为 stderr 输出并以非零码退出。
- `--yes`（或 `PAPER_GRADER_AUTO_CONFIRM_EXIT=1`）：退出服务菜单跳过二次确认（供无人值守关闭脚本使用）。
- `--command open|exit|status`：向已驻留的托盘窗口发送对应命令或直接查询/退出本安装目录已验证归属的服务。
