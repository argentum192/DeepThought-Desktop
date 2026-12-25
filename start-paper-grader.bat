@echo off
setlocal DisableDelayedExpansion

rem Set UTF-8 console codepage for readable echo messages using absolute system path.
set "CHCP_EXE=%SystemRoot%\System32\chcp.com"
if not exist "%CHCP_EXE%" set "CHCP_EXE=chcp"
"%CHCP_EXE%" 65001 >nul 2>nul

set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
set "NODE_USE_ENV_PROXY="

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "PORT=4318"
set "URL=http://127.0.0.1:%PORT%"
set "PROFILE_DIR=%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile"
if not defined LOCALAPPDATA set "PROFILE_DIR=%USERPROFILE%\AppData\Local\GeminiPaperGraderDesktop\Profile"

rem 1. Release package entry: PaperGrader.exe is authoritative. Never fall back to system Node.
if exist "%ROOT%\PaperGrader.exe" goto :run_release_exe

rem 2. Source checkout (no EXE): only Windows Node 22+ is allowed.
if not exist "%ROOT%\desktop\server.mjs" goto :missing_server

set "NODE_EXE="
if not exist "%ROOT%\runtime\node.exe" goto :find_path_node
set "NODE_EXE=%ROOT%\runtime\node.exe"
call :is_valid_node "%NODE_EXE%"
if errorlevel 1 goto :broken_builtin_runtime
goto :start_service

:find_path_node
set "WHERE_EXE=%SystemRoot%\System32\where.exe"
if not exist "%WHERE_EXE%" set "WHERE_EXE=where.exe"
for /f "delims=" %%P in ('"%WHERE_EXE%" node.exe 2^>nul') do if not defined NODE_EXE call :try_path_node "%%~fP"
if defined NODE_EXE goto :start_service

rem Reuse only the staged runtime. Keep the source server and data outside the build directory.
set "NODE_EXE=%ROOT%\release\desktop-win-x64\runtime\node.exe"
if not exist "%NODE_EXE%" goto :no_qualified_node
call :is_valid_node "%NODE_EXE%"
if errorlevel 1 goto :no_qualified_node

:start_service
echo [信息] 正在检查并启动本地阅卷服务 (%URL%) ...
set "BOOTSTRAP_JS=(async function main() { const http = require('node:http'); const fs = require('node:fs'); const path = require('node:path'); const net = require('node:net'); const { spawn } = require('node:child_process'); const root = process.argv[1]; const port = Number(process.argv[2]); const serverPath = root + '/desktop/server.mjs'; const normRoot = (s) => { let k = path.win32.resolve(String(s || '')).replaceAll('/', '\\'); while (k.length > 3 && k.endsWith('\\')) k = k.slice(0, -1); return k.toLowerCase(); }; const rootKey = normRoot(root); let h = 0xcbf29ce484222325n; const prime = 0x100000001b3n; for (const b of Buffer.from(rootKey, 'utf8')) h = ((h ^ BigInt(b)) * prime) & 0xffffffffffffffffn; const hash = h.toString(16).padStart(16, '0'); const localApp = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local'); const recPath = path.join(localApp, 'GeminiPaperGraderDesktop', 'instances', hash + '.json'); const pipeName = '\\\\.\\pipe\\GeminiPaperGrader_' + hash; const pipeStatus = (token) => new Promise((resolve) => { const sock = net.createConnection(pipeName); let out = ''; sock.setTimeout(1500, () => { sock.destroy(); resolve(null); }); sock.on('error', () => resolve(null)); sock.on('connect', () => sock.write('STATUS ' + token + '\n')); sock.on('data', (c) => { out += c; }); sock.on('end', () => { try { resolve(JSON.parse(out.trim())); } catch (e) { resolve(null); } }); }); const ownState = async () => { if (!fs.existsSync(recPath)) return 'pending'; let rec = null; try { rec = JSON.parse(fs.readFileSync(recPath, 'utf8')); } catch (e) { return 'pending'; } if (!rec || rec.installRoot && normRoot(rec.installRoot) !== rootKey || !rec.token || rec.pipeName && rec.pipeName !== pipeName) return 'foreign'; const st = await pipeStatus(rec.token); if (st && st.ok === true && Number(st.listenPort) === port && st.installRoot && normRoot(st.installRoot) === rootKey) return 'own'; return 'foreign'; }; const check = () => new Promise((resolve) => { const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 800, agent: false }, (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (c) => { if (b.length < 65536) b += c; }); res.on('end', () => { if (res.statusCode !== 200) return resolve('occupied'); try { const j = JSON.parse(b); if (j && j.ok === true && j.app === 'gemini-paper-grader-desktop' && j.platform === 'win32') return resolve('app'); resolve('occupied'); } catch (e) { resolve('occupied'); } }); }); req.on('timeout', () => { req.destroy(); resolve('down'); }); req.on('error', () => { resolve('down'); }); }); const checkKind = async () => { const base = await check(); if (base !== 'app') return base; return ownState(); }; const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); let st = await checkKind(); if (st === 'own') process.exit(0); if (st === 'pending' || st === 'foreign') { console.error('端口 ' + port + ' 已有阅卷台服务，但无法确认属于当前目录（另一安装目录或归属不明实例）。请先到原目录托盘退出服务后重试；本启动器不会误连或强杀对方进程。'); process.exit(20); } if (st === 'occupied') { console.error('端口 ' + port + ' 已被其他程序或非本阅卷台服务占用，请退出占用程序后重试。'); process.exit(20); } const env = Object.assign({}, process.env, { PORT: String(port), ELECTRON_RUN_AS_NODE: '' }); delete env.NODE_OPTIONS; delete env.NODE_USE_ENV_PROXY; let exited = false; let exitCode = -1; const child = spawn(process.execPath, [serverPath], { cwd: root, env, windowsHide: true, detached: true, stdio: 'ignore' }); child.on('error', () => { exited = true; }); child.on('exit', (c) => { exited = true; exitCode = c; }); child.unref(); const deadline = Date.now() + 15000; while (Date.now() < deadline) { if (exited) { console.error('本地阅卷服务进程提前退出（退出码 ' + exitCode + '），请检查 desktop/server.mjs 与运行时是否完整。'); process.exit(11); } st = await checkKind(); if (st === 'own' || st === 'pending') process.exit(0); if (st === 'occupied') { try { child.kill(); } catch (e) {} console.error('端口 ' + port + ' 被其他程序占用。'); process.exit(20); } await sleep(200); } if (!exited) { try { child.kill(); } catch (e) {} } console.error('等待本地阅卷服务就绪超时（可能 4318 被其他实例占用）。'); process.exit(12); })().catch(function(e) { console.error(String(e && e.message ? e.message : e)); process.exit(13); });"
"%NODE_EXE%" -e "%BOOTSTRAP_JS%" "%ROOT%" "%PORT%"
if errorlevel 1 goto :service_failed

goto :open_window

:run_release_exe
if not exist "%ROOT%\runtime\node.exe" goto :release_corrupt
start "" "%ROOT%\PaperGrader.exe" %*
if errorlevel 1 goto :release_corrupt
exit /b 0

:release_corrupt
echo [错误] 便携包 EXE 或内置运行时 runtime\node.exe 缺失或损坏，请重新解压完整发布包。
exit /b 1

:is_valid_node
"%~1" -e "process.exit(process.platform==='win32'&&Number(process.versions.node.split('.')[0])>=22?0:1)" >nul 2>nul
if errorlevel 1 exit /b 1
exit /b 0

:try_path_node
call :is_valid_node "%~1"
if errorlevel 1 exit /b 0
set "NODE_EXE=%~f1"
exit /b 0

:open_window
if defined PAPER_GRADER_NO_BROWSER exit /b 0
set "BROWSER="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER goto :open_default_browser
start "" "%BROWSER%" --app="%URL%" --window-size=1440,920 --user-data-dir="%PROFILE_DIR%"
exit /b 0

:open_default_browser
start "" "%URL%"
exit /b 0

:broken_builtin_runtime
echo [错误] 内置 Node 运行时（runtime\node.exe）校验失败或已损坏，请重新解压完整发布包。
exit /b 1

:no_qualified_node
echo [错误] 未找到符合要求的 Windows Node.js 22+（需 Windows 原生且版本 22 及以上）。
echo 请使用完整便携版解压包，或为开发环境安装 Windows Node.js 22+。
exit /b 1

:missing_server
echo [错误] 缺少 desktop\server.mjs，当前目录不完整，请重新解压完整发布包或在完整仓库中运行。
exit /b 1

:service_failed
echo [错误] 本地阅卷服务未能通过身份健康检查，未打开浏览器窗口。
exit /b 1
