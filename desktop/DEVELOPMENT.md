# 纸质试卷辅助阅卷台（Windows 原生桌面版）开发与架构文档

**文档更新日期**：2026-12-26（成绩保护、配对检查与导出统计）
**适用版本**：Desktop `3.0.0-rc.1`（版本来源为 `desktop/lib/version.mjs` 的 `DESKTOP_VERSION`）
**文档用途**：面向后续开发者与编程代理，记录原生 Windows 运行架构、模块边界、接口契约、构建打包、数据升级与验收状态。

> **验证状态声明**：代码、单元/集成测试、便携包构建与“外部中文空格目录解包 + 空 PATH 用包内运行时离线验证”均在开发机完成；干净 Windows x64 机器上的 M11–M16 手测属于可选强化验收（见 9.2 节），如实记录状态、不以开发机结果冒充干净机结论即可。

---

## 目录

1. [项目定位与隔离边界](#1-项目定位与隔离边界)
2. [整体架构与数据流](#2-整体架构与数据流)
3. [目录结构与模块职责](#3-目录结构与模块职责)
4. [核心子系统实现原理](#4-核心子系统实现原理)
5. [本地 HTTP / 流式接口契约](#5-本地-http--流式接口契约)
6. [本地持久化与数据安全边界](#6-本地持久化与数据安全边界)
7. [便携包构建与升级](#7-便携包构建与升级)
8. [实机工程注意事项](#8-实机工程注意事项)
9. [测试体系与验收状态](#9-测试体系与验收状态)

---

## 1. 项目定位与隔离边界

### 1.1 业务目标与原生约束

配合扫描仪把纸质试卷扫描为高清图片写入指定文件夹，桌面端在 Windows x64 原生环境完成逐份高清闭环辅助阅卷。硬性约束：

- 仅支持 Windows 原生（`process.platform === 'win32'`）；生产入口 `server.mjs` 在非 `win32` 平台于 `isMain` 启动前明确退出码 `1`，但**在模块 import 阶段绝不调用 `process.exit`**，`createDesktopServer` 注入测试可在任意宿主平台构造实例（不过生产运行只支持 Windows）。
- 不使用任何外部 Linux 子系统、发行版环境或挂载盘路径转换；构建、开发、测试、启动、升级与故障恢复均只使用 Windows 原生 API 与程序内模块。
- 保留原生浏览器 ES 模块、Node 内置 `http` 本地服务（绑定 `127.0.0.1`、默认端口 `4318`、请求体上限 `45 MiB`），不引入 Electron，也不新增运行时 npm 依赖。

### 1.2 独立评分引擎与产品边界

- 本仓库为纯 Windows 桌面软件独立源码库，与 Chrome 扩展彻底分开演进，**不再共享或引用扩展仓库的根 `src/`**。
- 桌面代码位于 `desktop/`，构建与便携验证脚本位于 `scripts/`，原生启动器位于 `desktop/windows/`。
- 评分引擎直接内聚在 `desktop/engine/`（14 个自包含模块，内部相对引用不越出 `desktop/engine/`），后端 `desktop/lib/` 直接静态 `import` 这些模块，便携白名单将它们连同相对路径原样打入包内：

| 内聚的 `desktop/engine/` 模块                                                                                                                         | 复用能力                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `domain/task-spec.js`                                                                                                                                 | `defineTask` 题目规范校验与分值档位                       |
| `domain/point-comparison.js`                                                                                                                          | 一/二轮得分点对照                                         |
| `task-packs/chemistry-18-4/index.js`                                                                                                                  | 化学 18（4）专用规则包                                    |
| `adapters/models/gemini/providers.js` / `config.js` / `diagnostics.js` / `transport.js` / `errors.js`（及内部 `decisions.js`/`review.js`/`input.js`） | 模型 Provider、模型 ID 配置、连接诊断、请求超时与脱敏错误 |
| `adapters/models/chat-compatible.js`                                                                                                                  | 自定义 OpenAI 兼容接口、模型列表与校验                    |
| `policy/routing.js`                                                                                                                                   | 快判分流 → 独立复核 → 终审裁决策略                        |
| `persistence/env.js`                                                                                                                                  | `.env` 密钥安全解析                                       |

**保护约束**：评分策略、阈值、默认模型、配对规则与五类历史 JSON 存储格式保持稳定；如桌面自身迭代确需修改 `desktop/engine/`，由桌面仓库独立测试和发版负责。浏览器端只导入 `desktop/public/` 内模块（测试断言前端相对 import 不越出 `public/`）。

---

## 2. 整体架构与数据流

### 2.1 运行时架构（纯 Windows 原生）

```mermaid
flowchart LR
    EXE["PaperGrader.exe (Win32 x64 GUI /MT)"] -->|"1. 安装目录互斥 + 4318 直连健康检查与归属核对"| CHECK{"本实例已运行?"}
    EXE -->|"2. 未运行时 CreateProcessW (CREATE_NO_WINDOW)"| RT["包内 runtime\\node.exe desktop\\server.mjs"]
    BAT["两个兼容 BAT"] -->|"仅非阻塞转调 EXE"| EXE
    CHECK -->|"是：仅重开窗口"| OPEN["Chrome 优先 / Edge 次选 --app 独立窗口"]
    CHECK -->|"否：复用已验证本实例"| OPEN
    EXE -->|"启动就绪后打开窗口"| OPEN
    EXE <-->|"托盘：打开阅卷台 / 退出服务"| TRAY["系统托盘驻留 (关闭窗口服务不退出)"]
    EXE <-->|"本地命名管道 (token 鉴权 STATUS / CLOSE)"| CTRL["instance-control.mjs 控制服务"]

    OPEN --> UI["桌面 ES 模块前端 desktop/public/*"]
    UI -->|"文件夹列表 / 图片 / 配置 / 导出"| SRV["Node HTTP 服务 127.0.0.1:4318"]
    UI -->|"POST /api/folder/pick"| PICK["folder-service.mjs 原生 WinForms 选择框"]
    PICK -->|"powershell.exe -NoProfile -STA -EncodedCommand"| PS["Windows PowerShell + FolderBrowserDialog"]

    UI -->|"POST /api/grade/paper (NDJSON) / grade/question / layout / rubric / daily"| GRADE["lib/grading-service + task-factory + daily-grade"]
    GRADE --> SRC["desktop/engine/ 阅卷 Providers 与 routing policy"]
    SRC --> PROXY["proxy-fetch.mjs (HTTP CONNECT + TLS)"]
    PROXY --> API["模型服务（Google / 自定义 OpenAI 兼容）"]

    RT --> SRV
    SRV <--> DATA["程序相对 desktop/data/*.json (五类 JSON + .bak)"]
    UI <--> IDB["浏览器 Profile IndexedDB (paper-grader-daily 逐空数据)"]
```

### 2.2 阅卷台与 A/B/C/D 保护模块

A00–A08 在 `app.js` 外围抽离保护模块，B01–B08 继续抽离前端选择器/控制器/视图与外壳绑定，D04 将原本体 `app.js` 收口为**纯组装根**（`server.mjs`、`store.mjs`、`score-export.mjs` 同样收口为薄组装层）：`app.js` 只保留 `state`/`configClient`/`recordWriter`/`scoreOverlay`/两个 `BoxCanvasEditor` 实例、统一延迟转发依赖表 `sharedDeps` 与各子系统装配，并通过 `appShell` 暴露 `init`/`dispose`。组装辅助模块集中在 `public/app/`（`state.js`、`selectors.js`、`auto-next-panel.js`、`stage-ui.js`、`queue-workbench.js`、`grading-pipeline.js`、`grade-view.js`、`templates-wiring.js`、`settings-wiring.js`、`shell-groups.js`、`bootstrap.js`），互不横向循环引用、绝不反向 import `app.js`。后续修改**不得破坏以下已完成的契约**：

- 保存队列与保存检查：`public/grading/record-writer.js`（`createRecordWriter`，快照确认删除、单飞 flush、250ms 合并与 350ms 单次重试）与 `public/grading/save-check.js`（汇总/下载/自动翻页统一先 flush 与身份核对）。
- 会话与页面令牌：`public/queue/session.js`（目录代次 `folderEpoch`、页面打开序号 `openSeq`、记录合并与过期位图释放）。
- 评分运行与流终止：`public/grading/run-session.js`（首次 AI 定位前建 run 与 AbortController）、`public/grading/grade-stream.js`（`readGradeStream` 暂存 `complete` 至流正常结束才触发完成）、`lib/paper-result.mjs`（服务端提交前校验输入下标/长度/题 ID/取消信号，拒绝提交残卷）。
- 重评协调与自动翻页：`public/grading/commit.js`（先 flush 旧改分、保留旧快照、成功后替换与草稿合并）、`public/grading/auto-next.js`（复用 `auto-switch.js` 的 `evaluateAutoNext` 与延迟归一化，倒计时与 ESC/改分/切页取消）。

---

## 3. 目录结构与模块职责

### 3.1 根目录启动、构建与忽略规则

| 路径                                 | 职责                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `start-paper-grader.bat`             | UTF-8 无 BOM、CRLF、`DisableDelayedExpansion`。发布态：校验 `runtime\node.exe` 后用 `start ""` 非阻塞转调 `PaperGrader.exe`（缺运行时立即非零退出提示重新解压，绝不回退）。源码态：优先 `runtime\node.exe`，否则用绝对路径 `where.exe` 在 PATH 中找合格 Windows Node 22+，未找到时再检查 `release\desktop-win-x64\runtime\node.exe`。源码服务与数据目录保持不变。内嵌经语法校验的单 Node bootstrap 脚本校验 `/api/health` 身份与本目录实例记录（命名管道 `STATUS` 核对 `installRoot` 与 `listenPort`），确认是本目录实例才复用；遇到其他目录实例占用 `4318` 时明确报错退出（不误连、不强杀），端口空闲时启动 `server.mjs`。支持 `PAPER_GRADER_NO_BROWSER=1` 只起服务不开浏览器。 |
| `启动试卷阅卷助手.bat`               | CRLF、纯 ASCII 内容、`DisableDelayedExpansion`，仅 `call` 转调同目录 `start-paper-grader.bat` 并透传退出码。                                                                                                                                                                                                                                                                                                                                                                                                 |
| `scripts/build-desktop-win.ps1`      | 完整便携包构建总脚本（纯 ASCII，详见第 7 节）。                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `scripts/desktop-whitelist.mjs`      | 白名单文件清单与禁止项校验；只收集 `desktop/` 下代码并校验静态相对 import 闭包不越出 `desktop/`。                                                                                                                                                                                                                                                                                                                                                                                                            |
| `scripts/lib/zip-codec.mjs`          | 纯 `node:zlib` 的确定性 ZIP32 写入与读取（UTF-8 文件名、CRC32 校验、拒绝路径穿越），不依赖外部打包工具。                                                                                                                                                                                                                                                                                                                                                                                                     |
| `scripts/desktop-zip.mjs`            | 生成 `release-manifest.json`、按清单打包、内存审计（逐条目 SHA-256）与解包。                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `scripts/verify-desktop-package.mjs` | 用解压包内 `runtime\node.exe` 执行的独立离线包内验证脚本（不导入仓库脚本）。                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `scripts/generate-sample-images.mjs` | 生成纯代码合成的 3 张示例 PNG（`desktop/samples/`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `package.json`                       | 纯桌面仓库根包（`name: deep-thought-desktop`，`private: true` 防止误发布 npm，`engines.node >=22`）。`test`/`test:unit`/`test:desktop` 运行默认单元/集成测试，`test:e2e`/`test:all` 运行含固定端口与预构建 ZIP 的本机集成测试；另保留 `"desktop": "node desktop/server.mjs"`、`desktop:build:win` 与 `desktop:build:launcher`。                                                                                                                                                                                                                                                                                                                    |
| `.gitignore`                         | 通用忽略规则：排除 `node_modules/`、`desktop/data/`（本地密钥与运行数据）、`build/`、`release/`、`.env` 与密钥后缀、`.workbuddy/`、编辑器/OS 元数据及日志临时文件。                                                                                                                                                                                                                                                                                                                                                                                       |
| `.gitattributes`                     | `.gitattributes` 保证文本 LF 与 `*.bat` CRLF 检出、二进制不转换；`.editorconfig` 声明 UTF-8、换行、缩进与 Markdown 行尾空格保留约定。二者仅作仓库与编辑器辅助，**不是运行依赖**。                                                                                                                                                                                                                                                                                                                                                                                        |

- `scripts/run-tests.mjs`：跨命令行环境的测试运行器，按 `e2e-local` 标签拆分默认单元测试与本机打包/端口测试，非 `unit` 模式下自动为 `PAPER_GRADER_TEST_EXE` 指向已存在的启动器 EXE。
- `docs/`：仅放公开文档资产（`docs/images/` 界面截图、`docs/design/` 设计说明）；测试夹具统一放在 `desktop/tests/fixtures/`（含 `daily-decisions-cases.json`），不放在文档目录。

### 3.2 原生 Windows 启动器与本地控制（`desktop/windows/`、`desktop/lib/`）

| 文件                                                | 职责                                                                                                                                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `desktop/windows/paper_grader_launcher.cpp`         | 单文件 Win32 x64 GUI C++17 启动器 + 托盘驻留监管器（详见 4.6 节）。                                                                                                                  |
| `desktop/windows/build-launcher.ps1`                | 纯 ASCII 构建脚本：vswhere 或显式参数/环境变量查找 MSVC x64 与 Windows SDK；UTF-16LE BOM 响应文件支持中文路径；`/MT` 静态链接、`rc.exe` 嵌入版本资源（版本号读 `lib/version.mjs`）。 |
| `desktop/windows/runtime-manifest.json`             | 仓库维护的官方 Node 固定版本与 SHA-256 清单（默认 `22.24.0` `win-x64`），不接受 `latest`。                                                                                           |
| `desktop/windows/README.md`                         | 启动器构建参数、运行契约、退出码与运维参数说明。                                                                                                                                     |
| `desktop/windows/PORTABLE-README.md` / `UPGRADE.md` | 打包进 ZIP 根目录的用户说明（`README.md` / `UPGRADE.md`）。                                                                                                                          |
| `desktop/lib/version.mjs`                           | 唯一桌面版本常量 `DESKTOP_VERSION`，health、EXE 版本资源/宏与 ZIP 文件名共用。                                                                                                       |
| `desktop/lib/instance-control.mjs`                  | 本机命名管道控制服务（`STATUS`/`CLOSE` 随机 token 校验）、原子写入用户私有实例记录 JSON、退出清理。                                                                                  |
| `desktop/lib/paths.mjs`                             | 程序相对路径常量（`DESKTOP_DIR`/`DATA_DIR`）、`normalizeLocalPath`、`isWindowsAbsolutePath`、`sameFolder`、`checkProductionPlatform`。                                               |
| `desktop/lib/data-location.mjs`                     | `ensureDataDirWritable` 独立独占临时文件可写探测；固定浏览器 Profile 路径辅助与固定源地址常量。                                                                                      |
| `desktop/lib/data-upgrade.mjs`                      | 新目录数据导入（五类 JSON + `.bak`）与原目录按清单程序更新（不镜像删、不动数据）。                                                                                                   |

### 3.3 后端模块（`desktop/lib/`）——C01–C06 拆分后结构

- **入口 `server.mjs`（123 行）**：`createDesktopServer({ dataDir, fetcher, folderPicker, store })` 返回 `{ server, store, listen, close }`（参数、默认值与返回值完全不变）。在入口解析 `PUBLIC_DIR` 传入 `createStaticHandler`，组装 `effectiveFetcher`（未注入 `fetcher` 时用 `createProxyFetch` 读取 store 的 `proxyUrl`）与 8 组路由，统一由 `lib/http/io.mjs` 的 `handleHttpError` 处理未捕获异常。`isMain` 启动顺序：平台守卫 → `ensureDataDirWritable` → `createDesktopServer({ dataDir: DATA_DIR })` → `listen` → `startInstanceControl` → SIGINT/SIGTERM 清理退出。原超长 `handleApi` 已删除。
- **HTTP 底座与路由组**：`lib/http/io.mjs`（45 MiB 请求上限、JSON body 解析、统一错误出口）、`lib/http/static.mjs`（MIME、防目录穿越静态文件）、`lib/http/router.mjs`（精确 `method + pathname` 匹配优先，前缀只保留 `GET /api/samples/` 与 `DELETE /api/templates/`；每请求最多命中一个处理器）。`lib/http/routes/` 下 8 个注册函数模块：`system.mjs`（health/task-packs/samples/history）、`folder.mjs`（目录与图片）、`records.mjs`（scan index 与成绩记录）、`export.mjs`（汇总与 CSV/XLSX 下载）、`daily.mjs`（逐空接口）、`templates.mjs`（模板 CRUD/layout/rubric）、`settings.mjs`（config 与 provider 测试/模型列表/导入）、`grading.mjs`（正反面分类、整卷 NDJSON、单题评分，唯一 `complete` 发送点）。
- **整卷用例与结果保护**：`lib/grade-paper.mjs` 编排 `gradePaperQuestions`、A06 `paper-result.mjs` 校验/汇总与独立 `appendHistory`/`upsertGradeRecord` 落盘，纯数据 outcome 返回、不碰 HTTP；断连/中止/稀疏槽不写残卷。
- **存储组装与五个领域模块**：`store.mjs` 只做每实例唯一 `fileLocks` 锁表、共享 `readJson`/`writeJson`、5 域组装与旧具名导出兼容重导出；内部读改写只调 unlocked 私有闭包，避免锁内重入。底层在 `lib/store/json-file.mjs`（原子 `.tmp`+`fsync`+重试 `rename`+`.bak` 刷新/恢复、`fsOps`/`retryDelaysMs` 注入、`readJsonSafe`/`writeJsonAtomic`）与 `lib/store/normalize.mjs`（清洗与 `normalizeFolderKey`），五个领域模块为 `config.mjs`、`templates.mjs`、`history.mjs`（保留 500 条上限）、`scan-index.mjs`（保留手动标记保护与 30 桶上限）、`grade-records.mjs`（不限制目录数量，含单条/批量/meta/删除）。不引入跨进程锁。
- **报表计算与编码**：`score-export.mjs` 仅做 5 个原具名导出重导出转发；`lib/export/report.mjs` 负责配对/列/行/班级统计纯计算，`lib/export/csv.mjs`（UTF-8 BOM、CRLF、引号转义）与 `lib/export/xlsx.mjs`（零依赖双工作表 OOXML）负责编码。`side-classifier.mjs` 未改，仍从 `score-export.mjs` 引用 `normalizePageSide`。
- **其他服务模块**：`folder-service.mjs`（安全目录校验、自然/时间排序、防目录穿越读图、`pickFolderNative`）、`proxy-fetch.mjs`（零依赖 HTTP CONNECT + TLS 代理与代理解析降级）、`grading-service.mjs`/`layout-detector.mjs`/`rubric-generator.mjs`/`reference-files.mjs`/`daily-grade.mjs`/`task-factory.mjs`/`side-classifier.mjs` 评分及参考文件职责保持原样。纯元数据函数（`normalizePaperCode`、`clampCodeRegion`、`sanitizeLayoutFingerprint` 与指纹常量）在 `public/shared/paper-meta.js` 单一定义，后端从该纯模块导入而不再把像素算法模块拉入后端静态加载图；`paper-analyzer.js` 保留像素识别能力并从 `paper-meta` 重导出旧具名导出（见 D03）。

---

## 4. 核心子系统实现原理

### 4.1 原生路径、目录比较与旧数据识别

- `normalizeLocalPath(raw)`：仅去除首尾空白、成对单/双引号并做原生 Windows 分隔符规范化；**保留盘符根目录（`C:\`）、UNC 路径、尾分隔符、中文与空格、大小写**，绝不把非原生挂载路径转换成其他盘符或 cwd。
- `isWindowsAbsolutePath` 与 `resolveFolderPath`：严格拒绝空字符串、裸盘符 `C:`、盘符相对 `C:foo`、单反斜杠当前盘根相对 `\foo`、相对路径以及非 Windows 绝对路径，一律抛 `400`（绝不静默 `path.resolve` 到工作目录）。盘符根目录 `C:\` 与合法 UNC 路径按正常绝对路径处理。
- `sameFolder(left, right)`：先规范化再用 `path.win32.resolve` 纯词法解析并比较 `path.win32.relative(a, b) === ''`（大小写不敏感、尾分隔符兼容；任一空串/裸盘符/非原生路径直接返回 `false`）。统一用于读图目录核对（`409`）与导出目录切换核对（`409`），mtime 不一致的图片读取仍返回 `409`。
- 历史配置若残留非 Windows 路径，`GET /api/folder/files` 返回 `configured: true, missing: true, legacyPathInvalid: true` 与提示“请重新选择原来的 Windows 扫描文件夹”的错误文本（前端直接展示 `folder.error`），**不启动外部子系统、不猜测新目录、不静默创建空记录**。旧 Windows 目录桶中的记录（含人工 `0` 分）重新 `select` 同一目录后原样恢复并参与汇总与导出。

### 4.2 原生选目录与降级

- `pickFolderNative` 只保留 `powershell.exe`（不拼接挂载路径），参数固定 `-NoProfile -STA -EncodedCommand`（UTF-16LE Base64 脚本），脚本内 `[Console]::OutputEncoding = UTF8`，初始路径以 UTF-8 Base64 传入经 `FromBase64String` 还原（防引号注入），并设 `windowsHide: true` 避免黑框闪现。
- 取消选择或返回空串时返回 `{ cancelled: true, path: '' }`；服务端 `/api/folder/pick` 不改配置并返回 `{ ok: true, cancelled: true }`。
- PowerShell 缺失（ENOENT）、受限（禁止运行脚本）或超时时返回 `400` 并附“可直接在输入框粘贴文件夹路径”提示，原目录配置保持不变；前端 catch 分支保留手填输入框与拖拽图片入口。

### 4.3 零依赖代理通道与避免双重代理

`proxy-fetch.mjs` 的 `resolveEffectiveProxy` 优先级：回环与 `NO_PROXY` 绕过 → 手动代理或 `direct` → 环境变量（分 `HTTPS_PROXY`/`HTTP_PROXY`）→ Windows 系统代理（`reg.exe` 只读查询，支持分协议解析与 5 秒缓存，可关闭缓存）→ 直连。

- `reg.exe query` 参数固定为 `['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']`，从不执行 `add`/`delete`；2.5 秒超时或读取失败/被安全策略拦截时降级为无系统代理。
- 本地健康检查使用 Winsock 直连 `127.0.0.1`（C++ 启动器）或 Node `http.get` 显式 loopback（BAT 内嵌 bootstrap），不会走 HTTP 代理。
- 子进程环境清除 `NODE_USE_ENV_PROXY`，避免 Node 内建 fetch 代理与 `createProxyFetch` 叠加破坏 `manual-direct`。

### 4.4 高清原图旋转切题与模型评分

- 原图 `createImageBitmap` 直接绘制；0/90/180/270° 无损旋转；题框按归一化坐标原图裁切 PNG（最长边 1600px），整页定位上下文最长边 2000px JPEG（参数未改）。
- `public/shared/concurrency.js` 提供按需取任务的 `runConcurrent` 和按等待顺序分配名额的 `createTaskLimiter`。并发范围为 1～6，默认 3。模板批量生成细则沿用阅卷台设置，草稿、卷图或题目变化时保护新内容。
- `public/grading/paper-batch.js` 在整队配对后跳过已有成绩，每页独立裁图、读流。整卷批次设置 `onlyUngraded`，服务端在同一并发设置下为各页自动切题和题目评分共用限额。发起评分前和成绩文件锁内均检查同名记录。任何题请求失败则整页留待续批，待人工核分仍可保存。
- `gradePaperQuestions` 并发默认 `3`（可调 `1..6`）保持原始结果下标；服务端 `/api/grade/paper` 提交前经 `canCommitPaperResult` 校验取消信号、响应销毁、数组长度与逐槽位题 ID，取消或残卷不写 history、不覆盖成绩、不发成功 `complete`。

### 4.5 重评替换、保存队列与自动翻页保护

见 2.2 节模块清单。核心不变量：人工分优先于模型分且 `0` 为有效分；重评前不提前 `DELETE` 服务端记录，失败只读恢复旧快照；导出/自动翻页前必须通过 `checkSavesBeforeAction` 排空保存队列并核对目录与页面令牌。

整卷重评中如有主评、复核或终审请求失败，存储模块会在同一文件锁内拒绝覆盖原记录，返回流错误并恢复旧快照。首次批阅允许保留部分成功的结果，全部请求失败时不提交。正常的待核结果仍可保存。「复核详解」保留已有人工分，「恢复 AI 分」可显式撤销人工分。

### 4.5a 配对、面次与成绩汇总规则（明确替代旧“按识别码汇总”口径）

- 新成绩的可选 `pairing` 字段保存面次、单面模式、配对文件名和修改时间。旧记录回退到 `pageSide`。汇总和导出发现冲突时返回 `409 PAIRING_CHANGED`，教师核对后以 `X-Confirm-Pairing` 携带本次目录、队列及冲突对应的签名重试。签名仅在本次对话框内复用，确认不改写成绩。尚缺另一面的末页允许后续补扫。
- 班级均分、极值、平均得分率与单题均分只计算已完成卷。进度字段 `gradedPapers` 包含已开始评分的试卷，`fullGradedPapers`、`pendingPapers`、`partialPapers` 分别统计已完成、待核、部分已评。未完成卷可见已得分，全部待核的卷总分留空。同面重复题号优先按题目 ID 对齐，缺少匹配 ID 时按出现顺序独立分列。

- **主配对只按扫描自然顺序与首面设置**：`public/scan-order.js` 将 `files` 按自然文件名（或文件列表顺序语义）排序，首面由 `scanner.firstSide`（`front`/`back`）决定，之后按 2 张一组配对为正+背（或首面/次面顺序），奇数末张保留为缺面单页。文件列表排序参数（`name-asc`/`name-desc`/`mtime-asc`/`mtime-desc`）与配对顺序语义分离；过滤与分组只改变展示，不改变配对与序号。
- **旧识别码不参与配对和报表序号**：`scan-index.json` 与输入 `file.paperCode` 中的历史识别码（如 `046`）仅作记录/展示/兼容元数据保存与 `patchGradeRecordMeta` 同步，**绝不改变 `scan-order` 页序、绝不拉入已删除文件、绝不作为报表 `paperCode` 排序或分组依据**。报表 `paperCode` / `displayCode` 恒按配对后顺序从 `'001'` 递增生成。
- **成绩取值与 mtime 身份**：`grade-records.json` 的桶键为 `normalizeFolderKey(folderPath)`（小写、反斜杠转 `/`、去尾斜杠，空目录回退 `__local__`）。只有文件无 `mtimeMs` 或记录无 `mtimeMs` 或二者相等时成绩才计入当前汇总（过期 mtime 成绩视为旧文件，不计入）；人工分 `manualScore` 有限值优先（**人工 `0` 分是有效成绩**），否则取模型 `score`，`null` 为待核（不参与总分但计入待核列表）。导出汇总列优先取前/背模板题号列再补记录中额外题目列；同题号跨面碰撞时列标签加 `正-`/`背-` 前缀。

### 4.5b 逐空子系统分层（D01–D02）

「日常逐空批阅」独立于整卷队列，不与整卷保存队列混用：

- **入口 `public/daily.js`**：只保留 DOM 事件绑定、列表/打分面板渲染、原图加载与 `modelImage` 缩放转换、Blob 下载与 iframe 打印预览绑定，以及页面内状态（当前目录、`pages`、当前下标、`busy`/`stop`、`placing`、内存 `records` 与 `positions`）。
- **存储 `public/daily/repository.js`**：库名 `paper-grader-daily`、版本 `1`、对象仓库 `pages`；主键严格为 `[folder, page.name, page.size, page.mtimeMs, page.side, rulesText.trim()]`，偏好键严格为 `'daily:settings:' + folder`。开始读写时立即快照主键副本（绝不 `await` 后从 DOM 重取）；`saveRecord` 只在事务 `oncomplete` 后 resolve，`onabort` 拒绝；`savePageRecord` 在写库成功后才更新内存 `Map`，失败保留旧内存结果并由 UI 显示错误原因。
- **批次 `public/daily/batch.js`** 在开始时固定模式、方案、规则、位置和模型配置版本。批量只选未评页，单页重评需确认覆盖人工校正。精细批阅每页发一次 `/api/daily/grade`，失败暂停，先写 IndexedDB 成功再更新内存。连批并发数按目录保存，页面批阅与跨卷复核共用名额。暂停或失败后停止派发，等待在途请求保存，刷新后可按未完成页续批。连批在同一读写事务内保留较早提交的人工分，复核组按最新记录串行合并。
- **Decisions 规则与视图纯模块**：`public/daily/decision-rules.js` 被浏览器与后端共用（只依赖 `parseRules`），提供 `parseDecisionRules`（保留原 `id/max/answer`/`line`，解析第三栏 `【分档=…】` 并拒绝坏分档，错误带 `statusCode:400`）、阈值校验（`0.50–0.99`，默认 `0.98`，比较用原始数值 `>=`）及 `createDecisionQuestionPlan`（生成 `b001…b150` 题键，`Map` 映射到规则、行号、允许选项与 `scoreByChoice`，支持 `__proto__` 等原始空号）。`public/daily/decision-view.js` 提供纯展示派生（`modeCallHint`、`decisionAvailability`（基于 `GET /api/config` 公开字段）、`blankAuditText`（冲突格式含 `0` 候选）、`transcriptionDisplay`（`未转录`/`无法辨认`）、`scoreSourceLabel`（读各空 `audit`，区分 `scoreEdited` 与 `moved`）、`scoreSubtotalText`/`pairTotalText`、`buildTrialComparison`、`ruleScalePreviewText`）。
- **原生传输与单页编排**：`lib/daily-decisions.mjs` 解析 PNG/JPEG/WebP Data URL（保留真实 MIME、去前缀），`buildDailyDecisionsRequest` 用单张共享图片（`resolution:'high'`）构造 `DECISIONS_URL` 原生 `choice` 多问题请求（`layout` + `b001…b150`，最多 151 问）；`validateDailyDecisionsResponse` 严格校验自有键集合、`type:'choice'`、选项归属、概率 `[0,1]` 与三项容差（和 `0.02`、top-1 `0.001`、置信度 `0.02`）；`postDailyDecisions` 复用 `postJson`（`MODELS.decision.timeoutMs` 与代理 fetcher），错误统一经 `upstreamStageError` 输出不含密钥/请求体/上游原文的安全消息（`502`/`504`）。`lib/daily-decision-grade.mjs` 的 `gradeDailyDecisionPage` 先参数 400 再配置 409（Google、`googleApiKey` 非空、`isDecisionsModel(decision)`，`smart` 预检 `review` 非 Decisions），快判 1 次后先做 `layout === 'match'` 且置信度过阈值（否则 `422`），极速按阈值直接采用/转人工，智能把 `partial`/`unknown` 与低置信数值空的原 `line` 合并成子集 `rulesText` 调一次 `gradeDailyPage(..., fixedPositions:true, reviewHint)`。`daily-grade.mjs` 的 `gradeDailyPage` 新增可选 `reviewHint`（仅追加到 `systemPrompt`，`userPrompt` 仍为 `JSON.stringify(parseRules(...))` 规则子集，旧调用不传时提示与输出完全不变），`normalizeDailyResult` 额外显式拒绝重复 `id`。合并严格按 `-1`→`off_grid`→`conflict`→`reviewed` 顺序；返回 `{ blanks, summary }`，每空 `x/y` 为 `null`（位置由前端套用）、带 `audit`（`v,mode,threshold,decisionModel,choice,candidateScore,confidence,reviewModel,reviewScore,route,reasonCode`），后端无状态不写 `history.json`/成绩 JSON。
- **路由与前端契约**：`lib/http/routes/daily.mjs` 在 `registerDailyRoutes` 单独注册 `POST /api/daily/decide`，旧 `/prepare`、`/grade` 路由与错误状态码不变（旧非法规则/结果仍为 `500`）。`batch.js` 的 `runDailyGrade` 新增可选 `decisionPrefs` 与 `requestDecide`，异步前快照目录、规则、模式、阈值与位置，新模式响应先经 `validatePageBlanksResponse` 校验条数/ID/分数/audit 再 `applyFixedPositions` 后一次 `saveRecord` 事务提交；`output.js` 的 `positionBlanks`/`buildPresetFromBlanks` 只认自有 `[0,1]` 坐标点并保持 `moved` 优先，区分 `pageNeedsScoreReview` 与 `pageNeedsPositionReview`（可重叠），CSV 维持 12 列 BOM 与「未完成」规则。
- **输出 `public/daily/output.js`**：`positionBlanks` 只对未手动移动（非 `moved`）的空应用预设套印位置（手动移动/拖动优先）；生成 UTF-8 BOM CSV（含公式注入前缀 `'` 保护、未评行和整卷未完成标记）；调用原 `public/print-mask.js` 生成纯矢量蒙版 PDF——不含学生底图，毫米偏移正背独立，未评页、`null` 待核分、缺失/越界坐标和超纸边标记一律抛错拒印。打印按钮只触发本地预览/下载，测试用预览无需连接真实打印机。

### 4.6 原生 EXE 启动器（`PaperGrader.exe`）与实例归属

1. **路径与子进程**：通过 `GetModuleFileNameW` 获取自身绝对路径所在目录（与当前工作目录无关），用宽字符 `CreateProcessW`（`lpApplicationName` 指向 `<root>\runtime\node.exe`，独立参数经标准 CommandLineToArgvW 引号规则拼接，绝不经过 cmd）启动 `<root>\desktop\server.mjs`，`cwd` 设为根目录，`PORT=4318`。标志为 `CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT`；stdin 接 `NUL`，stdout/stderr 重定向到日志文件句柄。环境块按 Unicode 字符串排序并以双 NUL 结尾，剔除 `ELECTRON_RUN_AS_NODE`、`NODE_OPTIONS`、`NODE_USE_ENV_PROXY` 并注入管道与实例记录路径。
2. **并发双击与单服务**：两级互斥 `Local\PGDesktopBoot_<hash>`（启动期）与 `Local\PGDesktopSup_<hash>`（托盘监管期，用 `WaitForSingleObject` 内核所有权接管避免退出释放窗口竞态）。已驻留时后续双击仅向驻留窗口发 `WM_COMMAND ID_OPEN` 并重开浏览器窗口，然后立即退出。进程树只有一个本安装目录服务。
3. **复用与端口冲突判定**：只复用同时满足健康 `app`/`platform='win32'`/`version` 主版本兼容、本地实例记录 `installRoot` 匹配、进程存活且启动时间合理、进程映像路径等于本目录 `runtime\node.exe`、固定管道名 `STATUS` 返回 `pid`/`listenPort`/`installRoot` 匹配的实例。其他软件占 4318 退出码 `4`；另一目录/旧版/归属不明退出码 `7`；缺文件退出码 `3`；子进程提前退出退出码 `6`；超时（默认 20 秒）退出码 `5`。**绝不杀对方进程、绝不自动换端口、绝不误开浏览器到占用端口。**
4. **托盘与退出**：隐藏窗口类名 `PGSupervisorWnd_<hash>` + `Shell_NotifyIconW` 托盘（菜单精确为“打开阅卷台”和“退出服务”），处理 `TaskbarCreated` 重挂图标。退出先确认保存 → 命名管道 `CLOSE <token>` → 服务端 `app.close()` → 等进程退出并轮询确认 4318 释放 → 移除托盘与互斥退出。只有 `CreateProcess` 自建且未退出的子进程句柄允许兜底终止，绝不触碰其他 Node 进程。`--command exit` 会等驻留窗口所属进程真正退出后再返回。
5. **日志与排障输出**：日志目录 `%LOCALAPPDATA%\GeminiPaperGraderDesktop\Logs\`（`launcher.log` 与 `service.log`），URL 内嵌凭据写日志前替换为 `***:***`，不读取 `config.json` 密钥写日志。对话框含原因、日志位置与恢复办法（`--no-dialog` 时写 stderr 供自动化测试）。

---

## 5. 本地 HTTP / 流式接口契约

服务监听 `http://127.0.0.1:4318`（生产入口固定 `4318`，**忽略环境变量 `PORT`** 以保护浏览器 IndexedDB 源地址；测试通过 `createDesktopServer().listen(port, '127.0.0.1')` 指定随机端口），最大请求体 `45 MiB`。

**本地 HTTP 安全边界（`desktop/lib/http/security.mjs`，2.2.0 起）**：
- `Host` 请求头必须是回环 IP 字面量 `127.0.0.1:<实际监听端口>` 或裸 IP `127.0.0.1`（后者兼容 `PaperGrader.exe` 的 HTTP/1.0 健康检查请求头 `Host: 127.0.0.1`），拒绝 `localhost`、任何域名与 DNS rebinding 伪造 Host；浏览器请固定使用 `http://127.0.0.1:4318` 访问。
- 若携带 `Origin` 请求头，必须与当前源 `http://127.0.0.1:<端口>` 完全一致（含拒绝 `Origin: null`）；`Sec-Fetch-Site: cross-site` 一律拒绝（`403`）。服务从不发送任何 CORS 允许头。
- 所有 `POST` / `PUT` / `PATCH`（以及携带非空 body 的 `DELETE`）必须携带 `Content-Type: application/json`，否则返回 `415`——阻断网页表单的 `text/plain` / `application/x-www-form-urlencoded` 盲写 CSRF。无 body 的 `DELETE` 仍允许不带 `Content-Type`。
- 所有响应附带 `Content-Security-Policy`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY` 与 `Referrer-Policy: no-referrer`。
- 参数校验失败（如非法 `proxyUrl`、不存在的 `provider.active`、非法模型配置）返回 `400`；手改 `config.json` 写入非法代理时 `GET /api/config` 仍返回 `200`（`effectiveProxySource: 'invalid-config'`）以便界面自救，不会自动覆写磁盘文件。

| 方法                  | 路径                                     | 用途                                | 关键请求 / 响应                                                                                                                                                                                                                                   |
| --------------------- | ---------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`                 | `/api/health`                            | 健康检查                            | `{ ok: true, app: 'gemini-paper-grader-desktop', version: '3.0.0-rc.1', platform: 'win32' }`（`isWsl` 字段已移除）                                                                                                                                     |
| `GET`                 | `/api/task-packs`                        | 内置专用规则包                      | `{ taskPacks: [...] }`（含 `chemistry-18-4`）                                                                                                                                                                                                     |
| `GET`                 | `/api/samples` 与 `/api/samples/:id`     | 内置合成示例                        | 列表 3 个固定 ID；返回 `image/png` 二进制                                                                                                                                                                                                         |
| `GET`                 | `/api/folder/files`                      | 列出扫描文件夹图片                  | `?path=&sort=` → `{ configured, missing, displayPath, folderName, totalCount, unsupportedCount, files[] }`；旧非 Windows 残留路径返回 `missing:true, legacyPathInvalid:true`                                                                      |
| `POST`                | `/api/folder/select`                     | 校验并保存目录                      | `{ folderPath, sortOrder? }` → `{ ok, config, folder }`；非原生绝对路径返回 `400`                                                                                                                                                                 |
| `POST`                | `/api/folder/pick`                       | 原生 Windows 选目录                 | `{ ok, cancelled, config?, folder? }`；PowerShell 不可用返回 `400` 保留原配置与手填                                                                                                                                                               |
| `GET`                 | `/api/folder/image`                      | 读取当前目录图片                    | `?name=&folder=&mtime=`；目录不符或 mtime 变化返回 `409`                                                                                                                                                                                          |
| `GET`/`POST`          | `/api/folder/index`                      | 识别码与正反匹配索引（兼容缓存）    | 读写 `scan-index.json`，保护人工确认字段；人工/同步标记时同步成绩记录元数据，但不改变主配对顺序                                                                                                                                                   |
| `GET`/`POST`/`DELETE` | `/api/folder/records`                    | 逐页评分记录读写与删除              | 单条 `{folderKey, record}` 或批量 `{folderKey, records}` 返回 `{ok, folderKey, count, records}` 或 `{ok, folderKey, record}`；`DELETE` 返回 `{ok, deleted}`                                                                                       |
| `POST`                | `/api/paper/classify-side`               | 可选低置信度 AI 正反兜底            | 需至少 2 个候选模板，走决策模型分类（候选不足返回 `400`）                                                                                                                                                                                         |
| `GET`/`POST`          | `/api/export/summary`                    | **按扫描顺序自然配对**的成绩汇总    | 按 `scan-order` 自然序、`firstSide` 首面每两页配对，**报表序号从 `001` 递增，不按旧识别码分组/排序**；`folderKey` 非 `__local__` 且与当前扫描目录不一致返回 `409`；过期 mtime 成绩不计入                                                          |
| `GET`/`POST`          | `/api/export/scores`                     | 导出 CSV / XLSX                     | `format=xlsx\|csv`，UTF-8 BOM CSV 与双工作表（`成绩汇总`/`逐页明细`）XLSX；支持 `__local__`（POST `files` 或读取已有记录键）和目录模式，目录不一致同样返回 `409`                                                                                  |
| `GET`/`POST`          | `/api/config`                            | 读/写脱敏配置                       | `publicConfig` + `network.effectiveProxy`；明文密钥不回显                                                                                                                                                                                         |
| `POST`                | `/api/provider/import-env`               | 导入 `.env` 密钥                    | 解析并只存本机 `config.json`                                                                                                                                                                                                                      |
| `POST`                | `/api/provider/test`                     | 测试模型连通                        | 走代理通道与 `fetcher`                                                                                                                                                                                                                            |
| `POST`                | `/api/provider/models`                   | 拉取自定义模型列表                  | 走代理通道                                                                                                                                                                                                                                        |
| `GET`/`POST`/`DELETE` | `/api/templates` 与 `/api/templates/:id` | 模板 CRUD                           | 保留原字段清洗                                                                                                                                                                                                                                    |
| `POST`                | `/api/layout/detect`                     | AI 识别整卷题框                     | `0..1000` `box_2d` 解析不变                                                                                                                                                                                                                       |
| `POST`                | `/api/rubric/parse-reference`            | 解析参考文件                        | 文件大小与类型限制不变                                                                                                                                                                                                                            |
| `POST`                | `/api/rubric/generate`                   | 二轮模型生成细则                    | 模型参数与路由不变                                                                                                                                                                                                                                |
| `GET`                 | `/api/grade/capabilities`                | 整卷连批能力探测                    | 需返回 `onlyUngraded: true` 才可发起连批，避免旧服务忽略成绩保护 |
| `POST`                | `/api/grade/paper`                       | 整卷并发流式评分                    | `application/x-ndjson`：`question_start`/`question_stage`/`question_done` → 终止时单个 `complete` 或 `error`；取消/缺槽不提交残卷                                                                                                                 |
| `POST`                | `/api/grade/question`                    | 单题复核                            | 返回 `{ ok, result }`                                                                                                                                                                                                                             |
| `POST`                | `/api/daily/prepare`、`/api/daily/grade` | 逐空评分表生成与单页精细批阅        | 保留原契约（含自定义供应商、原 `500` 错误状态与旧提示），与整卷队列独立                                                                                                                                                                           |
| `POST`                | `/api/daily/decide`                      | 日常极速/智能单页快判与按需合并复核 | `{image, side:front\|back, rulesText, mode:fast\|smart, threshold}` → `{blanks(含 audit), summary}`；错误：`400` 参数/分档/图片、`409` 非 Google/缺 Key/模型槽不合规、`413` 超 45 MiB、`422` 版面拦截、`502` 上游或协议异常（无重试）、`504` 超时 |
| `GET`                 | `/api/history`                           | 最近历史记录                        | `{ history: [...] }`（不含原图与密钥）                                                                                                                                                                                                            |

---

## 6. 本地持久化与数据安全边界

### 6.1 程序相对五类 JSON（`desktop/data/`）

默认数据目录由 `paths.mjs` 通过自身模块 URL 定位（`DESKTOP_DIR/data`），源码与解压版都位于 `<程序目录>/desktop/data/`，**不依赖启动时 cwd**。五个文件：

- `config.json`：模型配置、明文 API Key（仅本机读取，`publicConfig` 脱敏）、评分参数、扫描偏好与代理配置。
- `templates.json`：试卷模板、题框与细则。
- `history.json`：整卷完成汇总（**保留最多 500 条**上限与字段规则）。
- `scan-index.json`：目录识别码/面次索引缓存（**保留最多 30 个桶**，超出按插入顺序淘汰最早桶）。
- `grade-records.json`：按 `normalizeFolderKey(folderPath)` 分桶的逐页成绩与人工改分记录，不按目录数量淘汰。

原子写入、锁与 `.bak` 语义未改：底层在 `lib/store/json-file.mjs`（唯一 `.tmp` 临时文件 + `fsync` + 同目录 `rename` 覆盖 + `.bak` 同步刷新；读遇 `ENOENT`/语法损坏尝试 `.bak` 恢复；持续锁抛 `503` 或损坏无备份抛 `500` 拒绝覆盖）；`store.mjs` 每实例只建一张按文件路径索引的 `fileLocks` 表供 5 个领域模块共用（单进程内互斥，不做跨进程文件锁）。测试全部使用临时 `dataDir`、合成数据与假 fetcher，严禁触碰 `desktop/data` 真实文件。

### 6.2 可写性探测与升级保护

- 生产 `isMain` 在监听前调用 `ensureDataDirWritable(DATA_DIR)`：先 `mkdir(recursive)`，再用 `'wx'` 独占方式创建 `.pg-write-probe-<pid>-<rand>.tmp` 独立临时文件写入并删除。目录只读、无权限或被锁定（如路径被同名普通文件占用）时抛出带 `dataDir` 与原 `code` 的错误并退出码 `1`，**绝不回退到新的空数据目录**。
- 升级与导入模块（`lib/data-upgrade.mjs`）只接受显式路径与用户确认，从不写浏览器 Profile 目录；详见第 7 节与 `UPGRADE.md`。

### 6.3 浏览器 Profile 与逐空 IndexedDB

- 固定 Profile：`%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile`；固定源地址：`http://127.0.0.1:4318`。
- 逐空记录与套印偏移存在该 Profile 的 IndexedDB（库名 `paper-grader-daily`、版本 `1`、对象仓库 `pages`；页面主键 `[folder,name,size,mtimeMs,side,rulesText.trim()]`，套印偏好与模板参数键为 `localStorage` 的 `'daily:settings:'+folder`）。更换浏览器、使用隐身窗口、改用随机端口或 `localhost` 替换 `127.0.0.1` 都会改变存储位置或源地址，导致读不到原数据，**严禁用这些手段规避 4318 冲突**。本批已通过本机真实 Chrome（同一 `--user-data-dir` 与同一回环来源）验证旧主键读取、`Page.reload` 刷新恢复、暂停后重开续批与套印偏移恢复；M14/M15 的干净机手测仍待完成（见 9.2）。

---

## 7. 便携包构建与升级

实验性中文填空笔迹复核的[组件构建、离线自检与本地接口](../scripts/eduocr/README.md)独立于基础包。常规构建无需 Python 或权重，开关默认关闭。

### 7.1 版本、运行时与校验

- 桌面版本以 `desktop/lib/version.mjs` 为准，决定 `health.version`、编译进 EXE 的 `PG_DESKTOP_VERSION` 宏与版本资源、ZIP 文件名和包内 `package.json` 版本。根目录 `package.json` 和 `package-lock.json` 版本须同步更新。
- 官方 Node 运行时由仓库清单 `desktop/windows/runtime-manifest.json` 固定（版本 `22.24.0`、`win-x64`、官方 URL 与固定 SHA-256 `4263b6f7...`），用户首次启动**从不下载运行时**；构建也只使用预下载缓存或显式传入的 `-NodeArchive`（或显式 `-DownloadIfMissing` 从清单官方 URL 下载到 `build/cache/`）。不接受 `latest`、不采用 PATH 上任意 `node.exe`。

### 7.2 构建步骤与命令

发布候选版使用 `x.y.z-rc.N`。构建脚本将完整版本号写入启动器和 Windows 版本说明，候选版还带有预发布标记。跨大版本发布请重新编译启动器。标准构建不带 EduOCR，生成带中文权重和不带权重的两份附件见 [EduOCR 打包说明](../scripts/eduocr/README.md#制作-github-release-附件)。

构建机需要 Windows x64 + MSVC v143 + Windows SDK（`build-launcher.ps1` 自动经 `vswhere.exe` 查找，或用 `-VcToolsDir`/`-WindowsSdkDir` 指定）。文档契约命令：

```powershell
# 在仓库根目录、Windows x64 开发者 PowerShell 中执行
.\scripts\build-desktop-win.ps1 -NodeArchive $env:PAPER_GRADER_NODE_ZIP
# 等价 npm 脚本（推荐在项目内执行）：
npm run desktop:build:win -- -NodeArchive "D:\缓存\node-v22.24.0-win-x64.zip"
```

可选参数 `-PrebuiltLauncherExe <path>`：当本机未安装 MSVC 且 C++ 启动器源码未改动时，可显式传入上一正式 ZIP 中的 `PaperGrader.exe`（脚本校验其为 PE x64 后复用，并在 `build.log` 如实记录未现场编译与文件 SHA-256；仍需通过后续 ZIP 审计与包外离线验证）。若默认验证端口 `4318` 被本机正在运行的阅卷服务占用，可用 `-VerifyPort <空闲端口>` 指定包内离线验证所用的临时 HTTP 端口（不影响生产固定 4318 契约）。

`build-desktop-win.ps1` 内部流程：

1. 校验版本非 `latest`、清单 SHA-256 与传入 `-ExpectedSha256` 一致；核对压缩包文件名与 SHA-256。
2. 用 Windows 自带 `System32\tar.exe`（bsdtar）只选择性提取官方压缩包中的 `node.exe` 与 `LICENSE` 到 `runtime\`；校验 PE x64 机器码并执行 `runtime\node.exe -p ...` 验证 `win32`/`x64`/版本号。
3. 用 `runtime\node.exe` 运行 `scripts/desktop-whitelist.mjs` 计算白名单（`server.mjs` + 全部 `lib/*.mjs` + `public` 前端文件 + 3 张合成 PNG + 内聚在 `desktop/engine/` 的评分引擎模块（14 个文件）），连同 `PaperGrader.exe`（现场用 MSVC `/MT` 编译到暂存目录，obj 中间文件放在 `release/.obj-launcher` 不混入包内）、两个 CRLF BAT、最小 ESM `package.json`（`type: module`）、`README.md` 与 `UPGRADE.md` 写入 `release\desktop-win-x64\`。**从不包含** `desktop/data`、Profile、`.env`、密钥、救援成绩、真实扫描件、`tests`、`文档`、`node_modules`、Linux 脚本或缓存。
4. 生成 `release-manifest.json`（含每个文件 SHA-256、`version`、`nodeVersion`、`nodeArchiveSha256` 与 `files` 清单）并打成候选 ZIP；在内存中对候选 ZIP 逐条目做 CRC32 与 SHA-256 比对。
5. 把候选 ZIP 解压到**仓库外含中文与空格的临时目录**，把子进程 `PATH` 设为仅 `System32`（隐藏开发机 Node 与 npm），从无关 cwd 运行解压包内的 `runtime\node.exe` 执行 `scripts/verify-desktop-package.mjs` 做离线验证（假模型 fetcher，不发起真实付费模型请求）。
6. **只有验证通过后才把候选 ZIP 覆盖发布到** `release\PaperGrader-win-x64-<版本>.zip`；失败时保留上一个验证通过的正式 ZIP。通过后输出 `SHA256SUMS.txt`（ZIP + 全部暂存文件 SHA-256）、`build-info.json`、`last-verified.json`（记录 `cleanMachineM11M16Acceptance: 'pending-clean-machine'`）与 `release\build.log`。

### 7.3 升级、导入与回退原则

- **先退出旧服务**：托盘“退出服务”或 `--command exit`（使用仅限本实例的命名管道调用 `app.close()`，不新增公开 HTTP 关机接口），确认 4318 释放。
- **原目录更新**：`applyInPlaceProgramUpdate` 要求 `confirmServiceStopped: true`，拒绝清单含 `desktop/data` 或越界路径，先预检全部源文件再逐文件临时文件+`rename` 原子替换；只替换 `release-manifest.json` 清单内程序文件，**不镜像删除清单外文件，不动数据目录**。
- **新目录导入**：`importDataToNewLocation` 使用用户选定的旧数据副本（源副本不变），把存在的五类 JSON 与对应 `.bak` 全部复制到目标；目标已有任一上述文件即拒绝覆盖；拒绝同目录或互相嵌套目录。
- **回退演练**：只恢复程序文件备份（不动数据），**绝不恢复外部 Linux 子系统启动脚本或路径转换**。详细步骤见 `windows/UPGRADE.md`。

---

## 8. 实机工程注意事项

1. **批处理特殊字符路径与延迟变量展开**：路径含空格、中文、`&`、`!` 时，BAT 必须 `setlocal DisableDelayedExpansion` 并用双引号包裹所有路径变量；从 Node 等外部程序用 `cmd /d /s /c ""bat路径" 参数"` 调起时，配合 verbatim 命令行才不会被 `/c` 首末引号剥离拆断 `&`。读取子命令退出码用 `if errorlevel N` 或独立行 `%ERRORLEVEL%`，避免括号块内提前展开。
2. **BAT 转调 GUI EXE 用非阻塞 `start ""`**：实测 cmd 在批处理内直接运行 GUI 子系统 EXE 会等待其整个生命周期（黑窗会一直挂到服务退出）。发布态 BAT 先检查 `runtime\node.exe` 存在，再用 `start "" "%ROOT%\PaperGrader.exe" %*` 转调后立即退出控制台，由 EXE 自身弹窗报告故障。
3. **PowerShell 5.1 脚本编码**：`.ps1` 若是 UTF-8 无 BOM，PS 5.1 会按 ANSI/GBK 读取导致中文字面量错位解析失败。因此本仓库两个 `.ps1` 构建脚本保持**纯 ASCII**（需要中文文件名/目录名时用 `[char]0xXXXX` 码点拼接）；MSVC `cl.exe`/`link.exe` 的 `.rsp` 响应文件则写为 **UTF-16LE 带 BOM**（cl 默认按 ANSI 读响应文件，`/utf-8` 只作用于源文件），并分两步 `cl /c` 再 `link.exe`（响应文件内 `/link` 分段不可靠）。
4. **注册表只读探测与环境安全策略**：`detectWindowsSystemProxy` 只用 `reg.exe query`，不写注册表。在启用 `reg.exe` 程序黑名单的沙箱中该命令会被拦截，代码 `catch` 降级返回空系统代理继续直连，不影响本地服务与健康检查。PowerShell 文件夹弹窗仅由用户主动点击触发，服务启动与健康检查不依赖 PowerShell。
5. **云同步盘目录清理**：构建脚本在 SynologyDrive 等实时同步目录内清理暂存目录时，用 .NET `Directory.Move` 把目录原子移入系统 Temp 再自底向上删除重试，避免同步扫描导致 `Directory.Delete` 报“目录不是空的”；同时规避 PowerShell 外层 `Remove-Item` 钩子。

---

## 9. 测试体系与验收状态

### 9.1 自动化测试命令

在仓库根目录、Windows Node 22+ 下运行（测试统一使用系统临时目录、合成数据与假 fetcher，绝不触碰仓库 `desktop/data`）。测试通过 `scripts/run-tests.mjs` 分为两组，避免维护者开着软件办公时无法跑测试：

```powershell
npm test                # 默认单元/集成测试（同 test:unit / test:desktop）：随机回环端口，
                        # 不要求 4318 空闲、不要求已构建最终 ZIP，干净 clone 即可运行
npm run test:unit       # 同 npm test
npm run test:e2e        # 运行带 [e2e-local] 标记的集成测试：需要 4318 空闲、已构建的
                        # release/PaperGrader-win-x64-<版本>.zip 与已编译的 PaperGrader.exe
npm run test:all        # 运行全部测试（前置条件同 test:e2e）
```

说明：`test:e2e` 与 `test:all` 默认复用 `build/launcher/PaperGrader.exe`（或 `release/desktop-win-x64/PaperGrader.exe`）作为 `PAPER_GRADER_TEST_EXE`，不会仅因 `version.mjs` mtime 更新就强制重编 MSVC；需要重编 `PaperGrader.exe` 时可用 `npm run desktop:build:launcher`（需 MSVC + Windows SDK），或显式设置 `PAPER_GRADER_TEST_EXE` 指向目标 EXE。直接 `node --test desktop/tests/<文件>` 单跑某个测试文件时也会包含其中的 `[e2e-local]` 用例。

桌面测试清单（在原有用例基础上新增）：

- 原有用例：`folder-service.test.mjs`、`paper-image.test.mjs`、`task-factory.test.mjs`、`grading-service.test.mjs`、`layout-detector.test.mjs`、`rubric-generator.test.mjs`、`proxy-fetch.test.mjs`、`overlay.test.mjs`、`server.test.mjs`、`store.test.mjs`、`score-export.test.mjs`、`daily.test.mjs`、`auto-switch.test.mjs`、`paper-analyzer.test.mjs`。
- A 组保护测试（A00–A08）：`a00-baseline`、`record-writer`、`save-check`、`queue-session`、`run-session`、`grade-stream`、`paper-result`、`grade-commit`、`auto-next`、`acceptance-m1-m5`（含 A06 服务端残卷拒交、人工 0 恢复、保存失败阻断导出与翻页等）。
- C/D 批契约、用例与模块边界测试：`http-contracts`、`grade-paper`、`store-split`、`export-split`、`daily-repository`、`daily-batch`、`daily-output`、`paper-meta`、`module-boundaries` 及 `paper-meta` 无环/兼容测试。
- W 组原生迁移测试（W01–W07）：`windows-entry.test.mjs`（W01 BAT 动态/静态 + W07 全量源码与最终 ZIP 防回退静态审计）、`windows-paths.test.mjs`（W02 原生路径/health/旧人工 0/平台守卫）、`folder-service.test.mjs` 与 `proxy-fetch.test.mjs` 内 W03 注入用例、`data-location.test.mjs`（W04 数据位置与升级演练）、`instance-control.test.mjs` 与 `launcher-win.test.mjs`（W05 管道控制与真实 EXE 生命周期/互斥/归属/超时）、`portable-package.test.mjs`（W06 白名单/zip 完整性/负向输入保包/最终 ZIP 空 PATH 实测）。

### 9.2 M11–M16 干净机验收参考清单（个人项目非发布硬门禁）

本项目由个人独立维护，**3.0.0-rc.1 版本发布以 `npm test`（默认测试集）、针对性 `test:e2e` / 解压包离线验证与真实浏览器冒烟通过为准**，不要求完成下列全量人工表格。M11–M16 保留作为面向大规模公开分发或陌生用户反馈问题时的**可选强化验收清单**；如执行，应在未启用外部子系统、无系统 Node/npm 的标准用户干净 Windows x64 机器上使用最终解压 ZIP 实测：

| 编号 | 干净机验收重点                                                                                                                                                       | 当前状态                                                                                                                                      |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| M11  | 标准用户、无外部子系统、无系统 Node/npm、断网，解压到中文空格路径双击 EXE；两个入口和示例可用，health 正确，进程树服务来自包内 runtime、无外部子系统进程、无在线安装 | **待干净机实测**（本机已在空 PATH 下用最终 ZIP 验证 EXE 启动与进程映像来自包内 runtime）                                                      |
| M12  | 两个 BAT、EXE 与非安装目录启动、连续双击、端口占用、缺 runtime、托盘退出                                                                                             | **待干净机手测确认**（本机已通过自动化 EXE 进程测试覆盖对应逻辑）                                                                             |
| M13  | 原生选目录弹窗、取消、手填、中文/UNC、轮询新图、系统代理受限降级                                                                                                     | **待干净机手测确认**（选目录弹窗与真实 UNC 浏览需 GUI 手测；命令注入与降级已单测）                                                            |
| M14  | 同目录升级、新目录导入、重启与回退，人工 0、首面、模板、逐空 IndexedDB 与偏移恢复                                                                                    | **待干净机浏览器手测确认**（文件层五类 JSON+.bak 与回退已用合成数据自动化演练；浏览器 IndexedDB 跨重启恢复需在浏览器中核对）                  |
| M15  | 包内本机模拟模型双面评分、人工改分、逐空续批、CSV/XLSX、PDF 预览                                                                                                     | **部分本机离线验证通过，干净机手测待完成**（包内整卷 NDJSON、单题、人工 0、CSV/XLSX 已离线验证；逐空浏览器续批与套印 PDF 预览需在浏览器核完） |
| M16  | 审计最终 ZIP、源码和构建日志，对照发布文件清单，无敏感数据并记录版本摘要环境                                                                                         | **本机静态与清单审计已通过；干净机环境下复核待做**                                                                                            |

上述 M11–M16 干净机项目完成情况如实记录在发布说明或 `release/last-verified.json` 中即可，不作为个人版本发布的阻断条件。

### 9.3 六批重构完成状态与后续边界守护

- A/B（前端成绩保护与状态控制器收口）、W（Windows 原生迁移）、C01–C06（后端 HTTP 8 组路由、整卷用例、存储 5 域共用锁表、报表与 CSV/XLSX 编码拆分）及 D01–D04（逐空存储/批次/输出拆分、兼容元数据隔离、入口组装收口、模块边界测试与文档同步）均已完成代码与自动化测试。
- D 批新增测试：`daily-repository.test.mjs`、`daily-batch.test.mjs`、`daily-output.test.mjs`、`paper-meta.test.mjs` 与 `module-boundaries.test.mjs`（覆盖相对 import/re-export 可解析、静态依赖图无环、`shared/` 无 DOM/Node 依赖、业务模块不反向 import `app.js`/`server.mjs`、纯模块 Node 直导入、旧具名导出与移除符号检查、四个入口行数与组装职责；覆盖范围说明见文件头注释——字面量动态导入包含在正则提取内，非字面量动态拼接不在覆盖内）。同时 `scripts/verify-desktop-package.mjs` 已改为递归导入全部嵌套 `desktop/lib/**/*.mjs` 模块做包内可导入性验证。
- 真实 Chrome（非假仓库）验证脚本（开发机可选运行，不代替干净机 M11–M16）：
  - `node scripts/verify-app-browser.mjs --stage=parallel` 用 7 页单面合成试卷验证并行批阅、人工零分、暂停及刷新后仅补批未评页。双面配对和按面选择模板见 `desktop/tests/paper-batch.test.mjs`。
  - `node scripts/verify-automation-browser.mjs` 使用合成扫描件和本地模拟服务验证整卷策略、持续扫描、预算中止、原窗口续批、限流降并发重试、集中复核和人工零分。可用 `PG_VERIFY_SERVER_MODULE` 指向解压后的 `desktop/server.mjs`，用 `PG_VERIFY_CAPTURE_DIR` 保存截图。
  - 逐空 D02 另查预算不足时停止派发、单页旋转与偏移、预览、保存和重置。Decisions 场景另查严谨预设、改回自定义和集中复核筛选。
  - `node scripts/verify-daily-browser.mjs --stage=d02`：同一临时 Chrome Profile 与同一回环来源地址，用原生 IndexedDB + `Page.reload` 验证库 v1/主键、旧键恢复、换面/规则/目录隔离，以及 3 页串行批第 1 页暂停只存 1 页、真刷新后并发续批 2 页、改 0、点击落笔、导入固定位置与坏坐标保护、待核拒印、3 页纯矢量 PDF 正背独立偏移与 CSV。
  - `node scripts/verify-app-browser.mjs`：真实加载重构后的 `app.js`，验证干净启动、三视图切换、自动切页设置持久化、样例模型评分、目录打开/队列筛选/快捷键、模板保存、策略保存与导出对话框开关，并断言全程 0 未捕获运行时异常。
- 每批结束须执行 `build-desktop-win.ps1` 重建发布包并重跑 W07 与 `portable-package.test.mjs`。W02 明确移除的符号与健康字段不得重新引入。M11–M16 干净机手测按 9.2 节记录实际覆盖范围。

---

## 10. DeepSeek 原生接入与单模型批阅（2026-12-25 批次）

### 10.1 模块与职责边界

- **共用执行计划**：`public/shared/execution-plan.js`（纯模块、无 DOM/Node 依赖、前后端同构）导出 `buildExecutionPlan(providerOrConfig, { selectedDailyMode, visionStrategy })` 与 `computeExecutionConfigVersion(provider)`。把供应商（`providerKind`：`google`/`deepseek`/`custom`）、模型能力（原生 Decisions 数、可用生成式视觉模型去重数、纯文本模型、读图测试失败的未知模型）与批阅方式分开。输出同时包含 `selectedMode`（用户所选）与 `effectiveMode`（本批实际执行）、可用/禁用模式原因、`daily` 调用次数与跨卷权限、`paper.strategy`（`native-routing` / `single-model` / `multi-generative` / `decisions-only` / `unavailable`）以及两行 `badgeLines` 摘要和 `configVersion`。
- **单模型去重与兼容**：`validateProfile`（`chat-compatible.js`）允许部分空槽（全空报错），仅一个非空槽或去重后仅一个模型（含显式 `singleModel: true`）时写入 `singleModel: true` 并把所有槽临时映射到同一主模型（旧接口读取 `models.review` 等字段不报错，但执行计划禁止据此启动额外阶段）。显式 `googleModels` 中的空串视为清空槽，仅在 `googleModels` 整体缺省（未经 `mergeConfig` 的旧直接调用）时使用 Google 默认三模型。已知视觉模型（Flash 家族、Google 生成式模型）不会因一次探针波动被拉黑；未知/自定义别名读图测试失败后才按缺少能力处理。
- **存储与脱敏**：`customProfiles` 持久化 `singleModel` 与 `settingsMode`（`simple`/`advanced`）；`provider.modelChecks` 只持久化白名单字段 `{ ok, code: ok|auth|no_vision|format, at }`（不存上游原文、不存密钥），`publicConfig` 增加 `modelChecks`，`GET/POST /api/config` 响应额外带 `executionPlan` 与 `configVersion`，明文密钥与密钥 Map 不回显。旧 `https://api.deepseek.com/v1` 与新 `https://api.deepseek.com` 各自作为独立 profile 与 `customKeys` 键共存。

### 10.2 统一视觉请求与合成图探针

- `chat-compatible.js` 的 `postChatVisionCompletion` / `buildChatVisionRequestBody` 统一构造 OpenAI 兼容多模态消息（`response_format: {type:'json_object'}`，system 提示附 JSON Schema 与 `schemaExample` 示例），DeepSeek 常规 `reasoning_effort: 'low'`（复杂终审 `high`）、探针 `thinking: {type:'disabled'}`；请求体附带 `detail: 'high'` 内联图，逐图标签紧跟对应图片。D 和 D+ 精简关闭参数重试。其他入口遇到参数不被接受（400 且命中参数名）时在**同一端点同一模型**下去掉 `response_format`/`thinking`/`reasoning_effort` 重试一次，绝不换模型或换供应商。只解析 `message.content` 最终正文（剥离 `<think>` 标签与外层代码块），绝不读取 `reasoning_content`。
- 限额与结构拦截在发送前完成：单图解码后 ≤32 MiB、编码后 JSON 请求体 ≤48 MiB、单边像素（本地解析 PNG/JPEG/WebP 尺寸头）≤8192（≥15 图时 ≤4096）；非 PNG/JPEG/WebP 直接拒绝。返回后检查 `finish_reason`（DeepSeek 必须 `'stop'`；任何 `length` 截断拒绝）、正文非空。`LAYOUT_MISMATCH` 等业务错误带 `code`（`handleHttpError` 输出白名单大写 `code` 字段）。
- `lib/model-probe.mjs` 用 5×7 点阵字体在 560×200 画布绘制 5 位无歧义随机短码，本地 `zlib` 编码为 PNG。`/api/provider/test` 默认（带 `vision:true` 或 `target` 时）对去重后的目标模型逐个探针并保存 `modelChecks`；不带参数的旧调用保持「3 阶段文本连接成功」响应格式不变。

### 10.3 逐空与阅卷台路径、配置版本与用量

- 逐空 `/api/daily/grade` 对携带 `selectedMode`、`enforceLayout:true` 或使用新分区协议的客户端返回 `{ blanks, requestedMode, selectedMode, effectiveMode, summary }`。非 Decisions 模型校验版面与本地分档。旧客户端只传整图和原字段时仍返回 `{ blanks }`。`runDailyGrade` 根据 `effectiveMode` 选择 `requestGrade` 或 `requestDecide` 及是否建 `crossReview`。试判只作对照，不保存成绩。

#### 非 Decisions 逐空方案

- 共用执行计划仅在未使用原生 Decisions 且有可用生成式视觉模型时给出 `daily.visionStrategy`。扫描目录偏好 `adaptive` 对应 D，`transcribe-first` 对应 D+ 精简。旧目录默认 D。切换方案不改成绩主键、快判配置或阅卷台策略。开始连批时锁定方案，服务端以自身模型配置核验请求。
- `public/daily/adaptive-layout.js` 只使用缩放后页面像素，依据连通域字高、墨迹密度和行间留白确定分区和重叠。`adaptive-image.js` 保留整图 Data URL 或生成 `image = { width, height, sections: [{ left, right, top, bottom, image }] }`。坐标使用像素，右、下边界不含端点。多图共 2–4 张，按上到下排列，不重复附整图。PNG 超出本地预算时在发送前改用高质量 JPEG。
- `lib/daily-page-sections.mjs` 在请求前检查边界、顺序、覆盖连续性和图片尺寸。按空号去重，空号重复或不完整时整页不提交。预设落笔时模型只返回分数、转录和理由。多图自动定位时用从 1 起的 `section` 和分区内 0–1000 的 `x,y` 反算原页位置。无法定位时用 `-1,-1`，保留合法分数。
- `lib/daily-grade.mjs` 对 D+ 精简追加简短转录指令，并把 `transcription` 排在 `score` 前。两个方案都只调用一次主模型。DeepSeek 显式启用推理，兼容接口使用 `reasoning_effort: low`。支持分级的 Gemini 用 LOW，支持预算的 Gemini 2.5 用 512。请求失败交由用户重试。用量和响应摘要保留方案名及图片数，分区数不计作请求数。

#### 其他路径与记录
- 单模型批次中遗留的 `isQueued` 跨卷空保持 `score:null` 与 `pendingReview` 原状态、不计入完成页，前端展示「切回原配置继续」（切回 Google 原生并沿用智能续跑）与「转人工」（本地事务移出队列、分数仍为 `null` 待教师定分），绝不把原裁片发给新供应商。
- 阅卷台 `gradeSingleQuestion` 按 `plan.paper.strategy` 分流：单模型仅调用一次 `primary` 并用 `policy.singleModelOutcome` 判定；多生成式模型用互不相同的 primary/review/carbon 提供器，无独立碳审模型时分歧直接 `human`；`native-routing` 保留原策略并在碳审/复核模型与上游相同时拒绝冒充独立终审。前端结果卡用 `executionStrategy === 'single-model'` 渲染「单模型判分 / 待教师确认」、禁用对照按钮并显示「主评试判」。
- 批次配置锁定：`runDailyGrade` 快照单次批次的 `configVersion` 放入每页请求的 `expectedConfigVersion`，后端 `checkConfigVersion` 不一致即抛 `409 code='CONFIG_CHANGED'` 暂停；`run-session.js` 支持注入 `getExpectedConfigVersion`（`app/grading-pipeline.js` 注入实时 `state.config.configVersion`）。失败不自动换模型、不判 0，已完成页已写入 IndexedDB，重新点「连续批阅未评页」即可续批重试。
- 用量：`daily-usage.mjs` 用 `createBusinessTracker()` 在路由完成业务校验后结算结果（`finally` 中不 `return` 以免吞异常、也不阻塞响应以免死锁；各请求独立等待业务结果并串行追加日志，`usage.read()` 等待同目录已登记的回执后读取 JSONL）。行仍标 `version:1`（旧文件可读），新增 `provider`、`model`（优先取实际发出请求体的 model）、`businessOk`（`true`/`false`/`null`）与 `businessCode`；`public/daily/usage.js` 分组键含供应商，单列业务通过与失败数，未计价模型费用显示「未计价」（`estimateUsd` 对非 Google 模型恒为 `null`）。

### 10.4 测试与验收

新增测试文件：

- `model-routing-plan.test.mjs`：预设、空槽与别名去重、五类能力行、合成探针 PNG 编码、成功/错码/空白/401/不收图分类、多图标签、截断、取消与 PDF 拦截、各视觉入口统一端点与主模型。
- `deepseek-single-model.test.mjs`：简易保存与重启持久化、新旧地址密钥隔离、真实像素解码探针与去重、32 空实例（31 确定 + 1 待核）、档外/版面/截断/限流拒收与业务用量记账、`runDailyGrade` 失败暂停与零跨卷、阅卷台 12 裁题 12 请求与证据门槛、两模型分歧不终审、真实本地 HTTP 服务 + 假 DOM/IndexedDB 下的前端试判/连批/改 0/切回与遗留队列转人工。
- `single-model-eggs.test.mjs`：42 第二层交互与最小 document 兼容、小鲸尾本地触发不重复请求、设置简易视图与重启持久化、红笔下班触发条件与文案。
