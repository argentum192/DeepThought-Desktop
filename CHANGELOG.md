# CHANGELOG

## Desktop 2.4.0 · 并行批阅（2026-12-27）

- **整卷连批**　在「阅卷台」左侧点「并行批阅未评页」，按完整队列确定正背面，跳过已有成绩的页面。自动切题和逐题评分共用并发上限。
- **逐空连批**　可同时批阅多页和复核多组疑难作答。「批阅设置 → 连批并发数」初始沿用阅卷台设置，默认 3，可选 1～6，按扫描目录保存。
- **暂停与续批**　暂停后停止派发新页，已提交的页面继续批完并保存。整卷连批中有题目请求失败时，该页留待重试。连批不会覆盖其他窗口已保存的人工分，包括 0 分。
- **模板与扫描**　AI 批量生成细则可并行处理多道题，保留等待期间的手动编辑。扫描目录并行读取文件信息，保持原有排序和配对。

## Desktop 2.3.0 · 逐空批阅自适应分区（2026-12-27）

- **默认方案 D**　DeepSeek 等非决策式多模态模型按页面字迹和留白保留整图或切成 2–4 个分区。同页所有图片合并为一次请求，默认低档推理。
- **可选 D+ 精简版**　在「逐空批阅 → 批阅设置」中可选择先照录笔迹再判分，两步在同一次回答中完成。选择按扫描目录保存，切换方案后保留已评页和人工校正。
- **定位和用量**　分区中的落笔位置自动换算回原页，也可沿用预设位置。消耗统计按方案区分请求和 Token 用量。接口拒绝参数时暂停，避免自动重发。
- **兼容性**　原生 Gemini Decisions 的精细、极速、智能与跨卷复核流程保持不变，阅卷台继续按模板逐题处理。

## Desktop 2.2.1 · 整卷成绩保护与导出修复（2026-12-26）

- **整卷重评**　主评、复核或终审请求失败时，保留原成绩和人工改分。首次批阅可以保存部分成功的结果，全部请求失败时不提交。
- **双面配对**　记录批阅时的面次与配对图片。扫描图增删或替换导致配对变化时，汇总和导出会暂停，待教师核对。确认仅对当前汇总窗口和当前文件列表有效。旧记录按已有面次检查。
- **班级统计**　平均分、最高分、最低分、平均得分率和单题均分只计算已完成卷。未完成卷保留已得分，全部待核时总分留空。已确认的零分正常参与统计。
- **成绩保留**　取消整卷成绩的 30 个目录上限，单条和批量保存都不会淘汰较早目录。旧版已删除的记录需要从备份恢复。
- **复核详解**　保留已有人工分，包括人工 0 分。点击「恢复 AI 分」可采用模型分。
- **重复题号**　汇总、CSV 和 XLSX 为同面重复题号分别建列，优先按题目 ID 对齐，旧记录可按出现顺序匹配。

补充了上述场景的回归测试，并更新了旧数据升级验收用例、报表快照和导出校验值。

## Desktop 2.2.0 · 本地安全边界、模型预设更新与源码公开整理（2026-12-25）

- **本地 HTTP 安全边界（SEC-01）**：新增 `desktop/lib/http/security.mjs`，校验 `Host` 为回环 IP 字面量 `127.0.0.1:<端口>` 或裸 IP `127.0.0.1`（兼容原生启动器 HTTP/1.0 健康检查；防 DNS 重绑定，`localhost` 与域名访问均拒绝）、校验同源 `Origin` 与 `Sec-Fetch-Site: cross-site`、写操作强制 `Content-Type: application/json`（防 `text/plain` 盲写 CSRF，返回 `415`），并统一附加 CSP、`nosniff`、`X-Frame-Options` 等响应头；从不发送 CORS 允许头。
- **断连中止上游调用（SEC-05）**：修复 `/api/paper/classify-side`、`/api/layout/detect`、`/api/rubric/generate`、`/api/grade/question` 在 `readJsonBody` 后监听已结束的 `req.close` 导致断连不中止的问题，统一改为 `res.close` 且未写完响应时 `controller.abort()`；逐空三个路由同步避免正常结束后误 abort。
- **配置自愈与参数校验（SEC-03）**：非法 `proxyUrl` 保存与直接调用 `store.saveConfig` 返回 `400` 且不落盘；手改 `config.json` 写入非法代理或失效 `provider.active` 时，`GET /api/config` 返回 `200`（`effectiveProxySource: 'invalid-config'`）供设置页自救，不自动覆写磁盘文件；`provider.active` 做已保存供应商白名单校验，非法自定义 profile/代理/模型参数统一返回 `400` 而非 `500`。
- **模型预设与建议列表更新（MDL-01 / MDL-02）**：OpenRouter 默认预设更新为 `google/gemini-3.5-flash-lite`（快判）、`google/gemini-4-hydrogen`（复核）、`google/gemini-4-carbon`（终审），建议列表同步清理已下架的 `gemini-2.5-flash/pro`、`claude-sonnet-4` 等项（已按 OpenRouter `/api/v1/models` 核对图像输入与结构化输出支持）；Google 建议列表用 `gemini-3.8-flash`、`gemini-3.5-flash-lite` 替换已改路由的 2.5 Flash/Pro（不改动用户已保存的 `googleModels`）。
- **用量业务计时器（MDL-05）**：`createBusinessTracker` 兜底超时由 15 秒上调至默认 180 秒（可配置 `timeoutMs`）且只结算一次，避免 20–120 秒的正常模型请求被提前记成 `unresolved_timeout`。
- **端口与实例归属（SEC-04）**：生产入口固定监听 `4318`，忽略环境变量 `PORT`（保护浏览器 IndexedDB 源地址）；源码 BAT 启动前校验本目录实例记录与命名管道 `STATUS`（`installRoot` 与 `listenPort` 匹配），遇到另一安装目录实例占用 `4318` 时明确拒绝连接或强杀。
- **版本与测试工程（REL-01 / ENG-01）**：统一版本来源 `desktop/lib/version.mjs` 并同步根 `package.json` / `package-lock.json` 与 C++ 默认版本宏为 `2.2.0`，删除测试硬编码 `1.0.0` 与 `git show` 锁文件比对；新增跨 shell 的 `scripts/run-tests.mjs` 与 `test:unit` / `test:e2e` 分层，默认 `npm test` 在 `4318` 被占用且无预构建 ZIP 时也能直接跑通。补充 SEC-01/03/05、MDL-05 与预设、BAT 归属回归测试。
- **打包与文档**：便携 ZIP 根目录附项目 `LICENSE`，`build-info.json` 记录 `launcherBuildMode`（`msvc` 或 `prebuilt`）；文档统一改为“源码可见（Source-Available），非 OSI 开源，`NC = No Claude`（非非商业）”口径，补充模型数据流向与 Google 免费层提示，修正升级文档命令（读取真实存在的 `release-manifest.json` 并标明参数路径）与默认数据目录说明。

## 2026-12-25 · DeepSeek 原生接入与单模型批阅（基于 2.1.0 源码）

- **DeepSeek 官方入口并列**：「设置 → 模型连接」新增 `DeepSeek 官方`（默认 `https://api.deepseek.com`，对话接口自动拼接 `/chat/completions`，Bearer 鉴权），与 Google AI Studio、自定义 OpenAI 兼容接口并列。默认展开简易设置：视觉下拉只列 `deepseek-flash` 并预选，仅需填 API Key；基础地址与三阶段输入框在简易模式下隐藏。旧 `/v1` 配置原位保留，密钥按基础地址独立存放、互不合并，两条配置可同时存在并由老师选用。
- **单模型识别与共用执行计划**：新增前后端共用的纯模块 `public/shared/execution-plan.js`（`buildExecutionPlan`、`configVersion` 指纹）。按规范化端点 + 等价模型 ID 去重（官方 Flash 旧别名 `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` 归并到 Flash；第三方未知别名按原标识展示）；简易保存记 `singleModel: true`，高级设置仅一个槽有值或三槽同模型也按单模型处理；提供「仅用此模型」按钮供历史默认配置显式确认。设置页直接展示两行能力摘要。
- **合成短码小图连接探针**：`lib/model-probe.mjs` 纯本地生成随机 5 位短码 PNG（零依赖 `node:zlib`），一次请求同时验证鉴权、看图和 JSON 输出；`POST /api/provider/test` 支持 `vision: true` + `target`（可测未保存的表单值与临时密钥），同端点同模型去重，明确区分「密钥无效 / 模型不收图 / 读图或格式校验未通过」，不读学生卷；旧文本测试模式保留兼容。
- **统一视觉请求策略**：`chat-compatible.js` 新增 `postChatVisionCompletion` / `buildChatVisionRequestBody`，覆盖阅卷台分阶段主评/复核/终审、逐空与制表（`vision-json.mjs`）、选面（`side-classifier.mjs`）、AI 切题与生成细则（`rubric-generator.mjs`）。支持逐图标签、思考关闭（`thinking: {type:'disabled'}`）或 `reasoning_effort`（常规 low）、按任务输出预算、JSON Schema + 示例提示，只读最终正文（绝不回退 `reasoning_content`），强制检查 DeepSeek `finish_reason === 'stop'`、空白正文与截断，拦截 32 MiB 单图 / 48 MiB 请求体 / 8192（多图 4096）像素上限。DeepSeek 官方 PDF 答案/参考文件在请求前提示转图片，Google 与非 DeepSeek 自定义接口保留原 PDF 行为。
- **逐空单模型路径**：选择「极速/智能」后切到单模型配置，保留 `selectedMode`（所选模式）并执行 `effectiveMode: 'detail'`（单模型精细），常驻提示并置灰不生效的阈值与冲突选项（偏好全部保留）。单页、连批、试判统一走 `/api/daily/grade`（每页 1 次），不发 `/api/daily/decide` 或跨卷裁片；精细试判支持对照展示（转录、得分、理由、待核项），`purpose=trial` 记用量且不写 IndexedDB/成绩/审计字段。同一次响应内做 `layout` 版面核对（错面/未确认整页拒收 422，保留旧结果），本地分档门控（档内部分分直接采用，档外分该空转待核且不二次调用）。遗留跨卷等待项单列显示，提供「切回原配置继续」和「转人工」两条路径。
- **阅卷台单模型路径**：单模型配合 `AUTO`、`forceReview`、`compareAll` 任一开关均每题只发 1 次主评请求。证据充分、分档合法、得分点一致且模型自评过门槛才采纳（标注「模型自评」，显示「单模型判分」）；否则正式分 `null`、保留候选分/转录/原因并显示「待教师确认」。多生成式模型缺原生 Decisions 时逐空用指定视觉主模型精细，阅卷台仅调用已配置的不同模型（两模型分歧无独立终审时交人工，绝不复用其一终审）；只有原生 Decisions 时逐空仅开放极速。卡片对照按钮在单模型下提示「需另配复核模型」并提供「主评试判」。
- **配置版本锁定、故障暂停与用量**：批次固定 `configVersion`（端点/模型/策略版本），逐空每次发出前校验，变更返回 `409 code=CONFIG_CHANGED` 暂停并保留进度；超时、限流、额度、鉴权、截断或结构错误均不静默换供应商/模型、不判零分。用量日志新增 `provider`、实际请求 `model`、`businessOk` / `businessCode`（HTTP 200 与业务通过分开统计），思考 Token 不重复计入输出，非 Google 费率显示「未计价」，日志不含密钥、原图、学生作答与思考正文。
- **彩蛋**：42 第二层（点数字 `42` 展开「作答 42 ｜ 得分 待核 ｜ 理由 请补充题干」迷你批阅单）、深海来信（DeepSeek 读图测试成功后点小鲸尾播放本地翻尾动画并浮出「看得见。最后一排也看得见。」，绝不重新请求）、红笔下班（本批评完无等待任务且最后待核项人工确认保存后，点「待核 0」旁笔帽合盖显示「这次，轮到老师交卷了。」）。均支持键盘与减少动态，不读学生数据、不进打印/导出/日志。

## Desktop 2.1.0（独立桌面版起点）

- 桌面端与 Chrome 扩展彻底拆分，成为独立维护的 Windows x64 原生桌面软件。
- 桌面评分引擎内聚到 `desktop/engine/`（14 个自包含模块），不再引用扩展仓库的根 `src/`。
- 移除 Chrome 扩展专用入口（`manifest.json`、扩展 UI、扩展测试与 CRX 打包脚本）。
- 继承既有能力：Windows 原生启动器 `PaperGrader.exe`、托盘驻留、命名管道实例控制、内置官方 Node 运行时便携包、按扫描顺序自然配对（序号 001 起）、人工改分优先（含 0 分）、CSV/XLSX 导出、独立日常逐空批阅与纯矢量套印蒙版。
- 代码架构：8 组精确路由、独立整卷用例、五域共用同一实例锁表的存储层、报表与编码分离；逐空存储/批次/输出分层；模块边界无环测试守护。
