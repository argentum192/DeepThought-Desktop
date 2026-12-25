# Deep Thought Desktop 架构简览

本目录为**纯 Windows 桌面阅卷软件**的独立源码库（不再包含或依赖 Chrome 扩展）。

- **运行时**：`PaperGrader.exe`（Win32 x64 GUI、/MT 静态 CRT）+ 包内官方 `runtime\node.exe` 启动 `desktop/server.mjs`，固定绑定 `http://127.0.0.1:4318`，托盘驻留并通过本地命名管道控制退出。
- **入口**：`desktop/server.mjs` 只负责组装与启动（8 个路由注册函数位于 `desktop/lib/http/routes/`，IO/静态/路由底座位于 `desktop/lib/http/`）。
- **评分引擎**：`desktop/engine/`（14 个自包含模块：模型适配层 `adapters/models/`、`domain/` 任务规范与得分点对照、`policy/routing.js` 分流策略、`persistence/env.js`、`task-packs/chemistry-18-4/`），由 `desktop/lib/grading-service.mjs`、`daily-grade.mjs`、`side-classifier.mjs`、`rubric-generator.mjs`、`store/` 等直接引用，与浏览器扩展完全分离。
- **整卷用例**：`desktop/lib/grade-paper.mjs` + `paper-result.mjs` 负责结果完整性校验、汇总与独立落盘。
- **存储**：`desktop/lib/store.mjs` 每实例一套锁表组装五个领域存储模块，`json-file.mjs` 原子替换 + `.bak` 恢复，五个 JSON 位于程序目录 `desktop/data/`。
- **导出**：`score-export.mjs` 仅做兼容转发，纯报表计算与 CSV/XLSX 编码在 `desktop/lib/export/`。
- **前端与逐空**：`desktop/public/` 原生浏览器 ES 模块，无外部框架；`app.js` 为纯组装根；逐空存储/批次/输出分层在 `desktop/public/daily/` 与 `desktop/public/print-mask.js`。

完整接口、持久化、打包与测试说明见 `desktop/DEVELOPMENT.md`。
