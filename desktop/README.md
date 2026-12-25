# Deep Thought Desktop（`desktop/` 目录说明）

本目录是 Windows x64 桌面阅卷软件的运行时代码目录，**不再是独立文档入口**。完整使用、构建、测试与许可说明请阅读：

- 项目总说明与界面预览：[../README.md](../README.md)
- 架构与接口开发文档：[DEVELOPMENT.md](DEVELOPMENT.md)
- 便携版升级、数据导入与回退：[windows/UPGRADE.md](windows/UPGRADE.md)
- 便携包内用户说明模板：[windows/PORTABLE-README.md](windows/PORTABLE-README.md)

## 快速入口

- 源码启动：`npm run desktop`（或根目录 BAT 脚本），固定监听 `http://127.0.0.1:4318`。
- 本地 JSON 数据：运行时自动创建在本目录的 `data/`（`desktop/data/`），包含本机密钥配置、模板与成绩 JSON；**已被 `.gitignore` 排除，发布 ZIP 也不会打包此目录**。
- 逐空批阅数据：保存在 `%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile` 下的浏览器 `IndexedDB`（绑定固定源地址 `http://127.0.0.1:4318`）。
- 构建便携 ZIP：`npm run desktop:build:win`（输出 `PaperGrader.exe` 启动器与内置 `runtime\node.exe` 的完整压缩包；无 MSVC 时可传 `-PrebuiltLauncherExe` 复用已编译的 EXE）。
