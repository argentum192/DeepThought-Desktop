# Deep Thought Desktop · 纸质试卷辅助阅卷台

独立维护的 Windows x64 原生桌面辅助阅卷软件（评分引擎内聚在 `desktop/engine/`，与 Chrome 扩展各自独立演进；零运行时第三方 npm 依赖）：直接读取扫描仪输出文件夹中的高清试卷图片、自动监听新扫描入库的答卷、按模板或 AI 原图直接切题、由复核模型生成标准答案与评分细则，并在高清整卷页面提供**左队列 + 中卷面原位标注 + 右详细打分单**联动批改视图。

桌面版只支持 **Windows x64 原生运行**（`process.platform === 'win32'`），使用原生浏览器 ES 模块、包内或本机 Windows Node.js 本地 HTTP 服务（固定 `http://127.0.0.1:4318`），**不引入 Electron，也不依赖任何外部 Linux 子系统或发行版**。

> 架构原理、接口契约、构建与开发说明请见 **[DEVELOPMENT.md](desktop/DEVELOPMENT.md)**。升级、数据导入与回退说明见 **[UPGRADE.md](desktop/windows/UPGRADE.md)**。
>
> **版本与验证状态**：当前版本 `2.2.0` 为个人维护版本，发布前已完成自动化测试、便携包离线验证与真实浏览器冒烟；未附带商业代码签名证书，也不承诺企业级 SLA。

---

## 界面预览

| 整卷综合阅卷台 | 日常逐空批阅 |
| --- | --- |
| ![整卷综合阅卷台](docs/images/grading-workbench.png) | ![日常逐空批阅](docs/images/daily-blanks.png) |

## 一、便携包使用步骤（普通教师 / 日常使用）

### 1. 获取并完整解压便携 ZIP

便携包文件名形如 `release/PaperGrader-win-x64-2.2.0.zip`（版本来自单一来源 `desktop/lib/version.mjs`），内部已包含：

- 原生 Win32 GUI 启动器 `PaperGrader.exe`（MSVC `/MT` 静态运行库编译，用户端无需编译器或 VC++ Redistributable）；
- 官方 Windows x64 `runtime\node.exe`（版本与 SHA-256 由 `desktop/windows/runtime-manifest.json` 固定，包内附 `runtime/LICENSE`）；
- 两个兼容 BAT、最小 ESM `package.json`、后端代码与内聚评分引擎 `desktop\`（含 `desktop\engine\`）、3 张纯代码生成的合成示例图、根目录 `LICENSE`、使用说明 `README.md` / `UPGRADE.md`、`release-manifest.json`（逐文件 SHA-256 清单）。

> **未签名说明与哈希校验**：本个人项目未购买商业代码签名证书，首次运行 `PaperGrader.exe` 时 Windows SmartScreen 可能提示“未知发布者”，确认 ZIP 来源可靠后选择“仍要运行”即可。Release 页面同时提供 `SHA256SUMS.txt`（首行为 ZIP 的 SHA-256），可用 PowerShell `Get-FileHash .\PaperGrader-win-x64-2.2.0.zip -Algorithm SHA256` 核对。

使用方法：

1. 右键 ZIP **“全部提取”** 完整解压到一个**可写目录**（例如桌面或 `D:\阅卷台\`；路径允许含中文、空格与 `&`）。
   - 不要直接在压缩软件窗口里双击运行，也不要解压到无写入权限的受保护系统目录。
   - 发布 ZIP **不含** `desktop\data\` 用户数据；若压缩包损坏或缺文件，请重新解压完整发布包。
2. 双击包根目录的 **`PaperGrader.exe`**（或双击 `启动试卷阅卷助手.bat` / `start-paper-grader.bat`——两个 BAT 只负责把兼容快捷方式非阻塞转调给 `PaperGrader.exe`，绝不回退调用系统 Node）。

### 2. 启动后行为

- 固定服务地址：`http://127.0.0.1:4318`（绝不自动换端口，也不使用随机端口或 `localhost` 替代）。
- 自动打开独立浏览器窗口（Chrome 优先、Edge 次选、默认浏览器降级），参数 `--app=http://127.0.0.1:4318 --window-size=1440,920 --user-data-dir="%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile"`。
- 关闭浏览器窗口后，本地服务与**系统托盘图标**继续驻留；再次双击 `PaperGrader.exe` 或点托盘 **“打开阅卷台”** 会重新打开窗口，进程树中始终只有本安装目录的一个服务实例。
- **退出服务**：托盘右键菜单点 **“退出服务”**（或命令行运行 `PaperGrader.exe --command exit`）。程序会先提示确认成绩已保存，再经本实例命名管道本地控制通道调用 `app.close()` 等待服务退出并释放 `4318` 端口；不会强制结束其他 Node 程序。

### 3. 离线可用与在线评分边界

- **断网可完成**：启动服务、打开阅卷台与逐空页面、选择/粘贴/监听扫描目录、载入合成示例、查询已有成绩与人工改分、查看历史、导出 CSV/XLSX、生成打印套印矢量蒙版 PDF。
- **需要联网的部分**：真实模型在线切题、生成细则与评分（可配置模型服务与网络代理）。

---

## 二、源码开发步骤（开发者）

前置条件：在 Windows x64 上安装 **Windows 原生 Node.js 22+**（`process.platform === 'win32'`）。便携包构建另需 MSVC + Windows SDK（详见后文与 `desktop/windows/README.md`；没有 MSVC 时可复用已编译的 EXE 打包）。

```powershell
# 在仓库根目录（PowerShell）
npm run desktop          # 原生开发入口：node desktop/server.mjs（默认 127.0.0.1:4318）
```

源码检出尚未生成 `PaperGrader.exe` 时，双击根目录 `start-paper-grader.bat` 或 `启动试卷阅卷助手.bat` 也可以启动源码服务：优先使用仓库内 `runtime\node.exe`，其次在 PATH 中寻找 Windows Node.js 22+，最后检查 `release\desktop-win-x64\runtime\node.exe`。使用便携版自带的 Node.js 时，仍运行根目录下的 `desktop\server.mjs`，数据保存在根目录下的 `desktop\data`。找不到合格运行时会**立即非零退出**并提示安装 Windows Node 22+ 或使用完整便携包，绝不卡 30 秒空等。源码启动除校验 `/api/health` 服务身份外，还会核对本目录的命名管道实例状态（`STATUS` 返回的 `installRoot` 与 `listenPort`）：若 `4318` 已被**另一安装目录**的阅卷台实例占用，BAT 明确报错退出、绝不误连它的数据，也不会强杀对方进程。生产服务入口固定端口 `4318`，忽略环境变量 `PORT`。

### 构建原生启动器与完整便携包

```powershell
# 仅编译 PaperGrader.exe 到 build/launcher/（自动通过 vswhere 查找 MSVC 与 Windows SDK）
npm run desktop:build:launcher

# 完整构建独立便携包（自动编译 EXE + 校验官方 Node ZIP 与 SHA-256 + 白名单打包 + 外部目录重解包离线验证）
# 参数契约见 desktop/windows/runtime-manifest.json 与 scripts/build-desktop-win.ps1
npm run desktop:build:win -- -NodeArchive "D:\缓存\node-v22.24.0-win-x64.zip"
# 也可以直接使用默认清单缓存，或用环境变量 PAPER_GRADER_NODE_ZIP 指定预下载官方压缩包路径
```

构建产物输出到独立的 `release\desktop-win-x64\` 暂存目录与 `release\PaperGrader-win-x64-<桌面版本>.zip`（纯桌面项目，不依赖也不生成任何浏览器扩展产物）。构建过程中会自动把候选 ZIP 解压到仓库外含中文与空格的临时目录、隐藏开发机 PATH 中的系统 Node，仅用包内 `runtime\node.exe` 与 `PaperGrader.exe` 完成离线验证后才发布正式 ZIP；构建失败会保留上一个验证通过的 ZIP。

### 测试命令

```powershell
npm test                # 默认单元/集成测试（同 npm run test:unit / test:desktop）：
                        # 全部使用随机回环端口与临时目录，不要求 4318 空闲、不要求预构建 ZIP，
                        # 干净 clone 直接可跑，边开着软件边跑测试也不冲突
npm run test:e2e        # 带 [e2e-local] 标记的本机集成测试：需要 4318 端口空闲、
                        # 已用 build-desktop-win.ps1 生成的当前版本最终 ZIP 与已编译的 PaperGrader.exe
npm run test:all        # 运行全部测试（前置条件同 test:e2e）

# 也可直接单跑某几个测试文件（单跑文件会包含其中的 [e2e-local] 用例）：
node --test desktop/tests/http-security.test.mjs desktop/tests/config-hardening.test.mjs
```

说明：`npm run test:e2e` 与 `npm run test:all` 会自动把已存在的 `build/launcher/PaperGrader.exe`（或 `release/desktop-win-x64/PaperGrader.exe`）设为 `PAPER_GRADER_TEST_EXE` 复用，避免仅因版本文件修改时间变化而无谓触发 MSVC 重编；需要重编 EXE 时请先运行 `npm run desktop:build:launcher` 或显式指定 `PAPER_GRADER_TEST_EXE`。打包测试运行前请关闭正在占用 `4318` 的本机阅卷服务。

---

## 三、使用流程

1. **首次配置模型密钥与网络**：
   - 切到「设置 → 模型连接」，导入含 `DECISIONS_API_KEY` 的 `.env` 文件，或粘贴密钥 / 配置自定义 OpenAI 兼容视觉接口。
   - 密钥仅保存在本机 `desktop\data\config.json`（明文本地存储，接口通过 `GET /api/config` 下发脱敏配置、不回显明文密钥）。后台按既定优先级解析代理，可点「测试模型连接」检查连通性。
   - **数据流向与免费层提示（重要）**：本软件没有自建云端服务器，阅卷图片、题干与评分表会从你的电脑**直接发送给你所选模型的服务商**（Google AI Studio、DeepSeek 或自定义 OpenAI 兼容接口），各服务商的隐私政策与数据处理条款均适用。特别注意：**Google AI Studio 免费层会将输入与输出用于改进产品，且可能有人工审核（官方条款提示不要提交个人信息）**。请勿上传含学生姓名、考号等身份信息的未遮挡原图，或先遮挡卷首信息，并自行确认使用方式符合学校/所在机构规定（敏感场景建议使用付费层或机构批准的接口）。
2. **连接扫描仪输出文件夹**：
   - 点「📂 选择扫描文件夹」弹出原生 Windows WinForms 文件夹选择框（或直接在输入框粘贴 `D:\扫描试卷\高一化学` 这类 Windows 绝对路径），或在设置页手动输入。
   - 若系统策略禁用 PowerShell 脚本导致弹窗失败，界面保留手填路径与拖拽本地图片阅卷两条路，不会卡住或丢当前目录。
   - 扫描中文件保护：自动忽略隐藏文件、`.tmp`/`.part`/`.crdownload` 临时文件和 0 字节占位文件；遇到 TIFF/PDF 给出格式提示。
   - 也支持直接拖拽本地图片到画布，或点「加载示例卷」载入包内合成示例页快速体验。
3. **准备试卷模板与配对**：
   - 图片按 `public/scan-order.js` 自然文件名顺序排列，每两张合成一份，首张可选正面或背面，奇数末张保留并标注缺面。筛选/分组不会改变配对序号，成绩单序号从 `001` 顺序生成。历史识别码（如 `046`）仍可查询、保存在索引或成绩元数据里，但**不参与主配对顺序，也不作为成绩单按识别码分组的依据**。
   - 过期 `mtime` 的同名旧文件成绩不计入当前页汇总；人工改分（含 `0` 分）优先于模型分给分，`null` 为待核。
4. **阅卷与导出**：
   - 按 Space 或点击开始阅卷；人工改分（含人工 `0` 分）优先于模型分写入成绩。
   - 导出前会先检查并排空待保存队列；若写盘失败，汇总/CSV/XLSX 下载与自动翻页都会被阻止并提示重试，不会把旧成绩冒充最新成绩导出。

## 四、日常逐空批阅与数据归属

「阅卷台」「逐空批阅」「试卷模板」「设置」共用一个窗口。切换时保留当前页和批阅进度。旧地址 `/daily.html` 仍可进入逐空批阅。两种批阅方式共享模型配置、扫描目录和模板，成绩与写入队列各自独立。

逐空批阅的精细模式每页只请求一次设置中的复核视觉模型，失败不会自动换用更贵模型重试。结果、人工改分、落笔位置与套印偏移保存在**当前浏览器 Profile 的 IndexedDB**（库名 `paper-grader-daily`、版本 `1`、对象仓库 `pages`，主键严格为 `[目录, 文件名, size, mtimeMs, 面次, rulesText.trim()]`；面板偏好与套印偏移另存 `localStorage` 的 `daily:settings:<目录>` 键）。

- 内部结构：`daily.js` 负责界面与浏览器事件绑定，存储、批次与输出分别在 `public/daily/repository.js`、`public/daily/batch.js`、`public/daily/output.js` 中纯数据实现。写库在事务 `oncomplete` 成功后才更新内存结果；失败保留旧结果并提示原因。
- 批量批阅只评未评页；单页重评会先确认是否替换人工校正。点「暂停」会在**当前页保存完成后**停下，刷新页面或重开后继续批量只补剩余未评页。
- 人工改分（含人工 `0` 分）优先；落笔位置手动调整优先于导入评分表附带的预设位置，换评分表后预设位置按空号匹配（若预设位置缺空号会自动清空重新核对）。
- 导出与打印：CSV 为 UTF-8 BOM 编码，未评页与未完成整卷明确标注；套印蒙版 PDF 为纯矢量（不含学生试卷底图），正反面毫米偏移独立，默认在存在未评页、待核分（空分）或缺坐标/越界坐标时拒绝生成并提示原因。打印使用浏览器预览，无需在测试中连接真实打印机。
- 必须保持**固定浏览器 Profile + 固定源地址 `http://127.0.0.1:4318`** 才能读回这些记录；本批已在真实 Chrome 同一 Profile 与同一来源下验证旧记录、人工 0 与套印偏移刷新恢复。

### 单面作业和双面卷选面批阅（源码版）

- **单面作业**。扫描目录内每张图各属于一名学生，在阅卷台或逐空批阅的「扫描方式」选择「单面·全是正面」或「单面·全是背面」。每张图单独编号、计分、导出，只用所选面的模板和评分表。用参考答案制表时只需一张样卷。两种批阅方式共用扫描默认值，逐空批阅优先恢复本目录上次明确选择的扫描方式。换批次请核对。
- **双面卷只批一面**。保留「双面·正面先扫」或「双面·背面先扫」，在逐空批阅把「批阅范围」选为「只批正面」或「只批背面」。先配对再筛选，保留原卷号和扫描页序。只批选定的数据，CSV 标为本面得分，套印仅输出该面。恢复「正反两面」可继续批另一面，已评页和人工分保留。范围按扫描目录记忆。不要对正反交替的扫描图使用「单面·全是背面」。
- **双面批阅，分两次套印**。扫描仪从纸堆底部开始、首张图为末份背面时，选「双面·背面先扫」，批阅范围保留「正反两面」。在「原卷套印」中默认按试卷倒序打印。若扫描文件为 0 至 5，双面蒙版依次为 5、4、3、2、1、0。分两次打印时先选「只印正面」（5、3、1），再翻面装纸选「只印背面」（4、2、0），两次都在打印机选单面、实际大小 100%。若翻面后进纸顺序相反，切换「打印进纸顺序」并核对首末张文件名。手动选择的顺序按目录保存，不影响成绩、批阅顺序或当前页校准。
- **左上角正确率**。原图预览和每页蒙版显示本面全对空数占总空数的百分比，最多保留一位小数。部分得分不算全对。按人工改分后的结果计算，有待核分时暂不显示。

### 逐空批阅的消耗统计、冲突处理与套印

- 点逐空批阅底部「消耗统计」，按当前扫描目录或单次操作查看模型请求、HTTP 或网络失败、输入、缓存、输出、思考、总 Token 和预估美元费用，可导出 JSON 明细。试判、重评、精细、整页复核、跨卷复核和制表均计入，每次点击连批或继续批阅单独分组。服务商未返回的字段按缺失处理。历史成绩只能反推部分次数，不重复累加入账。
- 明细存放在 `desktop/data/daily-usage/`，按目录摘要分文件。仅保存计量信息，不保存密钥、试卷内容或学生作答。查询接口为 `GET /api/daily/usage`。费用按 [Google 标准定价](https://aistudio.google.com/docs/pricing) 估算，仅覆盖 Decision 1/2 和 Hydrogen，未扣免费额度。以实际账单为准。
- 「设置 → 模式与跨卷复核 → 智能批阅分数冲突」按目录保存。默认采用复核分，含 0 分。可选「留给教师确认」。整页和跨卷使用相同策略。已有数据不自动改写，点「对已有冲突采用复核分」并确认可本地处理当前范围的未改分冲突。后台参数 `conflictPolicy` 可取 `review` 或 `human`。
- 在「套印与校准」手动勾选「允许带待核空导出和打印」后，本页校准、整批下载和打印都会跳过待核空，并省略该页正确率。页序及成绩不变。未评页、已评分但无有效坐标、纸张越界等仍会拦截。开关默认关闭，重新载入批次后复位。

### 智能连批的跨卷复核（源码版）

在「设置 → 逐空批阅 → 模式与跨卷复核」选择「智能」。也可以从逐空批阅顶部的「批阅设置」直接进入。正面和背面分别选用与扫描图方向、版式一致的试卷模板，空号与题号相同的会自动匹配。展开「核对及预览」可手动指定题框，多个空可以共用同一大题框。预览使用当前页或目录中该面的第一张原图，不调用模型。请检查题号、跨行答案、涂改和边缘是否完整。选了模板却未配齐题框时，连批会在提交前提示。

点「连续批阅未评页」。选择了模板的面每页先快判一次，已确认的分数直接保存，疑难空按面次和空号各自排队。每组最多 10 份，过大自动拆分，末批不足 10 份也会送到设置中的复核模型。每个请求只发一次评分细则及带独立编号的裁片，不附快判分数。判分冲突默认采用有效的复核分，可改为留给教师确认。分档外或看不清的答案仍待核。未选择模板的面、单页批阅和试判均按原整页方式复核。若疑难空分散或批量很小，跨卷调用数可能高于逐页复核。

暂停会等在途请求完成。浏览器按原目录、文件版本、面次和评分表保存待复核状态与原题框，不存裁片。刷新后用原浏览器配置、相同目录及规则，切回「智能」并点「继续批阅及复核」。已保存的快判不会重做，未提交的复核会继续，已发出但未成功保存的组可能再次计费。人工改分（含 0 分）优先。待复核分数为空，整卷总分标为未完成，不能直接套印。

### 精细 / 极速 / 智能批阅模式（Gemini Decisions，默认仍为精细）

精细 `detail` 保持原有行为（每页一次复核视觉模型、支持自定义供应商）。新增极速 `fast` 与智能 `smart` 仅走 **Google 原生 Gemini Decisions API**（`POST https://generativelanguage.googleapis.com/v1beta/decisions`，模型来自服务端 `provider.googleModels.decision`，支持 `gemini-decision-1`、`gemini-decision-2`），一次请求把本面 1–150 空加 1 个版面检查（最多 151 问）合并发送，**严禁逐空循环调用模型**。本地接口 `POST /api/daily/decide`（请求 `{ image, side, rulesText, mode, threshold }`，只接受 `front/back` 与 `fast/smart`），试判与正式批阅共用同一端点与校验路径；密钥、URL、模型一律由服务端配置决定。

| 模式 | 常规整页调用预算（跨卷复核见上节） | 结果去向 |
| --- | --- | --- |
| 精细 `detail`（默认） | 1 次当前复核视觉模型（自定义供应商仍可用） | 原有逐空转录、理由、分数与可选定位 |
| 极速 `fast` | 1 次原生 Decisions，0 次复核 | 明确数值且置信度 `>=` 阈值（默认 `0.98`，可调 `0.50–0.99`）直接采用；`partial`/`unknown` 或低于阈值交人工待核 |
| 智能 `smart` | 1 次原生 Decisions + 0 或 1 次合并复核 | 数值且过阈值直接采用（不被复核覆盖）；疑难空按原顺序合并为一次复核（只送原题号规则子集与整页图，不送快判结论）；其余规则同左 |

- **评分表分档语法（向后兼容）**：先用原 `parseRules` 解析并保留原 `id/max/answer` 与额外竖线；仅第三栏开头 `【分档=0,1.5,3】正文` 为新语法（2–20 个非负十进制数、英文逗号分隔、严格递增、首项 `0`、末项等于满分、正文非空，拒绝科学计数法/重复/空项/坏括号）。无标记时选项为 `s0=0`、`s1=max`、`partial`、`unknown`；显式分档映射 `s0…sN` 对应实际分值（如 `s1=1.5`），未选中的高置信 `unknown` 绝不当作 `0` 分。坏分档在发请求前按行报错。
- **整页校验与版面拦截**：上游返回必须 `type: 'choice'`、自有题键集合与请求完全一致（无漏项/额外项）、选项合法、概率键完整且在 `[0,1]`，概率和偏差 `<=0.02`、所选概率距最大概率 `<=0.001`、置信度与所选概率差 `<=0.02`；乱序返回按评分表顺序还原。`layout` 必须为 `match` 且原始置信度 `>= threshold`，否则返回 `422` 停止在当前页，绝不整页填零、换面或自动重试。错误码约定：参数错误 `400`、供应商/模型不满足 `409`（`smart` 预检复核槽禁止 Decisions，`fast` 无需复核槽资格）、超限 `413`、版面拦截 `422`、上游/协议错误 `502`（如「快判服务限流（429），本页未保存」）、超时 `504`；错误消息绝不包含密钥、图片或上游原始错误正文。
- **复核合并优先级**：复核 `-1`（归一化为 `null`）→ `human / review_unknown`；显式分档外的分值 → `human / off_grid`；快判数值候选（含 `0`）与复核分值不同 → 默认 `review / review_override`，选择人工确认时为 `human / conflict`（保留双方候选，如「快判候选 0 分 · 61%　复核 1 分　请确认」）；两次一致或快判为 `partial`/`unknown` 而复核给出合法分 → `review / reviewed`。未声明分档时复核允许区间内小数。每个 `human` 的 `score` 恒为 `null`（候选只在 `audit.candidateScore` 供参考），老师确认改分后才计入分数。
- **试判与批处理**：「试判本页」只在面板显示与原成绩的并列对照预览，不写 IndexedDB、不改进度、不落笔标记；切页、换目录、换规则、改模式/阈值或关闭预览时清除。「连续批阅未评页」跳过重评已评页，暂停仍在当前页（含必要复核与 IndexedDB 事务）完成后生效；任一页失败即整批停止，不重试、不换模型、不写半页。
- **持久化、人工改分与套印**：IndexedDB 库名/版本/六元主键不变（不含模式和阈值，切换模式不隐藏旧成绩也不触发重评）。`decisionPrefs: { mode, threshold }` 合并存入 `daily:settings:<目录>`，按目录恢复，无有效偏好默认精细。人工改分写 `manual: true, scoreEdited: true` 并保留原 `audit`；单纯移动位置只写 `manual/moved`，分数来源仍读各空自身 `audit`。人工输入校验允许 `0` 与空值（`null` 待核），绝不用 `score || fallback`。
- **位置复用与输出**：「将本页位置用于同面试卷」只对本面空号与当前评分表完全一致且每空坐标在 `[0,1]` 的已保存页可用，覆盖已有预设前确认，作用于同面所有未手调的空；「清除本面预设」正背独立，**不会清除已写入记录的历史坐标**。无预设时仍可评分与导出 CSV（提示「尚无落笔位置，可从已校正样卷复用或手动设置」）。CSV 保持原 12 列、顺序、BOM 与公式注入防护，无转录的「学生作答」留空且判分依据注明未转录；正背未都评或有空分待核时整卷得分写「未完成」，界面显示「已确认小计」。默认在存在未评页、分数待核或坐标缺失/越界时拒绝整批打印；单页校准蒙版在本页分数与坐标齐备时可下载，PDF 保持纯矢量不含学生底图。
- **可用性与回退**：界面读取 `GET /api/config` 的 `provider.active / hasGoogleApiKey / googleModels` 做可用性提示；非 Google 供应商、空 Key、决策槽非 Decisions 或智能复核槽为 Decisions 时禁用新动作并给出「设置」入口，旧成绩照常可读，精细自定义供应商照常工作。**回退只需把模式下拉框切回「精细」**；不要删除 IndexedDB。旧版仍能读取新数组的标准字段（忽略 `audit`）。

两类数据严格区分：

| 数据                                               | 位置                                                                                                   | 升级/换机注意                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 五类 JSON + `.bak`（配置/模板/历史/索引/整卷成绩） | 程序目录下 `desktop\data\`（按程序文件自身位置解析，与启动工作目录无关）                               | 原目录升级只换清单内程序文件；新目录导入使用用户选定的数据副本且不覆盖已有目标数据                                                          |
| 逐空批阅记录、人工校正与正背套印偏移               | `%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile` 下 IndexedDB，绑定固定源地址 `http://127.0.0.1:4318` | **不随 ZIP 搬迁**；换浏览器、隐身窗口或改端口都会读不到原数据。跨电脑迁移需关闭浏览器后备份整个 Profile（并保留 4318 源地址）或提前导出 CSV |

## 五、系统代理、健康接口与日志

### 代理优先级（`lib/proxy-fetch.mjs`）

`createProxyFetch` 严格按以下顺序解析外部模型请求的代理：

1. **回环地址与 `NO_PROXY` 绕过**：`127.0.0.1`、`localhost`、`::1` 永远直连；匹配 `NO_PROXY` 的主机直连（`source: 'bypass'`）。
2. **手动配置**：`network.proxyUrl` 填 `direct`（或 `none`）强制直连（`manual-direct`），否则使用手动 HTTP/HTTPS 代理 URL（`manual`）。
3. **环境变量**：`HTTPS_PROXY`（HTTPS 目标）或 `HTTP_PROXY`（HTTP 目标）（`env`）。
4. **Windows 系统代理**：只在原生 `win32` 上用 `reg.exe query` **只读**查询当前用户 Internet Settings，支持 `http=...;https=...` 分协议串并优先匹配目标协议；`ProxyEnable=0`、查询超时（2.5 秒）或注册表不可读时明确降级为空系统代理（继续向直连回退），从不修改注册表（`windows-system`）。
5. **直连**（`direct`）。

启动器与 BAT **不会设置 `NODE_USE_ENV_PROXY=1`**，并在子进程环境中清除该变量与 `NODE_OPTIONS`、`ELECTRON_RUN_AS_NODE`，避免 Node 全局代理与应用内 `createProxyFetch` 双重叠加导致手动 `direct` 失效。

### 健康接口（`/api/health`）

`GET /api/health` 返回：

```json
{
  "ok": true,
  "app": "gemini-paper-grader-desktop",
  "version": "2.2.0",
  "platform": "win32"
}
```

- 保留字段：`ok`、`app`、`version`、`platform`（Windows 生产服务固定为 `"win32"`）。
- **接口变更**：原 `isWsl` 布尔字段已移除；仓库外的健康检查调用方若读取该字段，请改用 `platform === 'win32'` 判断。
- 本地实例记录与 token 保存在用户私有 `%LOCALAPPDATA%\GeminiPaperGraderDesktop\instances\`，**不通过公开 health 暴露数据目录路径**。
- **本地访问安全边界**：服务只接受回环 IP 字面量 `Host`（`127.0.0.1:4318`，或本地启动器 HTTP/1.0 健康检查用的裸 IP `127.0.0.1`），用 `http://localhost:4318` 或任何域名访问都会被 `403` 拒绝（防 DNS 重绑定读取试卷）；携带的 `Origin` 非本机同源时拒绝，`Sec-Fetch-Site: cross-site` 拒绝；所有 `POST`/`PUT`/`PATCH` 必须带 `Content-Type: application/json`（否则 `415`），服务不开启任何跨域 CORS 头。页面和接口响应均带 `Content-Security-Policy` 与 `X-Content-Type-Options: nosniff`。关闭页面或中断请求时，服务端会同步中止对应的上游模型调用（`AbortController`），避免无意义的模型扣费。

### 日志与常见问题排障

- **日志位置**：`%LOCALAPPDATA%\GeminiPaperGraderDesktop\Logs\`（`launcher.log` 记录启动/窗口/退出事件并脱敏 URL 凭据；`service.log` 保存服务子进程标准输出与错误）。
- **提示 4318 被占用**：
  - 被其他软件占用（启动器退出码 `4`）：先关闭占用该端口的软件，绝不强杀对方进程。
  - 被另一安装目录或旧版/归属不明的阅卷实例占用（退出码 `7`）：先到对应原实例托盘点“退出服务”，本实例绝不误连其他班级的数据、也绝不自动换端口或打开它的页面。
- **提示缺内置运行时 / 启动文件不完整**（退出码 `3`）：说明没有解压完整或文件损坏，请**重新解压完整发布 ZIP**；便携包 BAT 也不会绕回系统 Node。
- **启动超时（退出码 `5`）或子进程提前退出（退出码 `6`）**：查看 `service.log` 与 `launcher.log`，常见原因是目录无写权限或配置文件异常。超时/早退只会清理本次自己创建的子进程。
- **提示数据目录只读/锁定**：`desktop\data` 在首次启动时会以独占临时探测文件验证可写性，失败会明确报错退出而**不会偷偷换到空数据目录**；请把整个文件夹解压到桌面或文档下的可写普通目录。
- **旧配置残留非 Windows 路径**：`GET /api/folder/files` 会返回 `missing: true` 并在界面提示“请重新选择原来的 Windows 扫描文件夹”，不会自动猜测目录或创建空记录。原有的旧 Windows 目录成绩桶（含人工 `0` 分）在重新选择同一 Windows 目录后会原样恢复，无需迁移工具改写。

## 六、升级、导入与回退

详细步骤与内置 `runtime\node.exe` 命令示例见 **[UPGRADE.md](desktop/windows/UPGRADE.md)**：

- 升级前先退出旧服务并确认 4318 释放，再复制备份 `desktop\data`。
- **首选新目录安装 + 复制数据**：把新版 ZIP 解压到新目录，将旧 `desktop\data` 复制过去即可（同机浏览器 Profile 中的 IndexedDB 因源地址 `http://127.0.0.1:4318` 不变会自动沿用）。
- 若选原目录原地更新，只按 `release-manifest.json` 清单替换程序文件，不镜像删除、不碰 `desktop\data`，更新后同步替换包内的 `release-manifest.json`。
- 回退只恢复程序文件备份，绝不恢复外部 Linux 子系统启动脚本或路径回退逻辑。

## 七、独立评分引擎与代码结构

本仓库为**纯桌面产品**源码库（不依赖 Chrome 扩展源码，也不产出浏览器扩展包）：

- 评分引擎完整内聚在 `desktop/engine/`（14 个自包含模块：Gemini / OpenAI 兼容模型适配、分流策略 `routing.js`、任务规范与得分点对照 `domain/`、`.env` 解析与化学 18（4）题包），由 `desktop/lib/` 直接引用。
- `scripts/desktop-whitelist.mjs` 只收集 `desktop/` 下的代码与静态资源并校验依赖闭包不越出 `desktop/`；白名单禁止规则明确拦截根 `src/` 与扩展 `manifest.json`。
- 架构分层（重构已全部完成并解耦）：`server.mjs` 纯组装与启动、8 组精确路由、`grade-paper.mjs` 整卷用例、`store.mjs` 单锁表组装五个领域存储、`score-export.mjs` 纯转发与 `lib/export/` 报表/编码分离；`app.js` 纯组装根，逐空存储/批次/输出分层在 `public/daily/`。
- 模块边界测试 `desktop/tests/module-boundaries.test.mjs` 对 `public`、`lib`、`engine` 和 `server.mjs` 做全静态依赖解析与 0 环检测。测试通过 `scripts/run-tests.mjs` 分为默认单元/集成测试（`npm test`）与本机打包/端口集成测试（`npm run test:e2e` / `test:all`），不在文档中硬编码测试条数。

## 八、许可证、版权与数据/隐私边界

- **许可证与“源码可见”定位**：见根目录 [`LICENSE`](LICENSE)（自定义 `Apache 2.0-NC`，`SPDX-License-Identifier: LicenseRef-Apache-2.0-NC`）。本仓库属于**源码可见（Source-Available）软件，采用非 OSI 认证的开源定义外许可**：
  - 条款中的 **`NC` 指 “No Claude” / 排除特定实体与用途**（具体定义以 `LICENSE` 第 10 节为准），**不是 `NonCommercial`（非商业使用）**。
  - 请不要把本项目称为“OSI 认证开源软件”或“Apache-2.0 标准许可”；第三方组件官方 Node.js 运行时适用其自身许可证（便携包内附 `runtime/LICENSE`）。若你对外再分发 ZIP，请保留包内 `LICENSE` 文件。

### 密钥、用户数据与隐私边界

- **Git 仓库与发布 ZIP 不含用户数据或密钥**：`.gitignore` 已明确排除 `desktop/data/`、`build/`、`release/`、`node_modules/`、`.env` 与私钥文件；发布 ZIP 通过白名单构建并审计，绝不打包 `desktop/data/`。
- **本地运行后的真实文件状态**：只要在本源码目录启动过软件，程序就会在本机自动创建并写入 `desktop/data/`（如 `config.json` 保存明文密钥、`templates.json`、`history.json`、`grade-records.json`、`daily-usage/` 等）。**请勿把运行过的 `desktop/data/` 上传 Git、打包发人或放进对外共享的网盘目录**；若曾把本目录整体分享过他人，请先去 Google AI Studio 吊销并更换对应密钥。
- **浏览器本地数据**：逐空批阅成绩、人工改分与套印偏移保存在 `%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile` 的 IndexedDB 中，换电脑时需连同 Profile 备份或先导出 CSV。
- **模型服务数据流向**：见第三节“数据流向与免费层提示”——软件本身不上传任何数据到开发者服务器，所有模型请求由你的电脑直达所选服务商。
