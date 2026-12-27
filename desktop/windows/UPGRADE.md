# Windows 原生便携版升级、数据导入与回退说明

本文适用于内置官方 Windows x64 Node.js 的便携包（`PaperGrader.exe` + `runtime\node.exe`）。全程只依赖包内程序与 Windows 自带组件，**不需要也不允许恢复任何 Linux 子系统启动方式**。

从 2.x 升级到 3.0 RC1，请先保存改分并从托盘退出旧服务。两个版本共用本机端口，不能同时运行。建议解压到新目录，留好旧版本和数据备份。标准版和 EduOCR 版使用相同的数据格式。EduOCR 版已带组件，笔迹复核默认关闭，核对提示单独保存在浏览器中。

## 1. 两类必须区分的数据

| 类别 | 存放位置 | 内容 | 是否随便携包 ZIP 搬迁 |
|---|---|---|---|
| 程序旁 JSON 数据（五类 JSON + `.bak`） | 程序所在目录下的 `desktop/data/`（如 `config.json`、`templates.json`、`history.json`、`scan-index.json`、`grade-records.json` 及对应 `.bak`） | 模型配置（含本机保存的密钥）、试卷模板、批改历史、目录索引缓存、整卷评分与人工改分记录 | **可手动备份/导入**，升级与导入工具处理的就是这一类 |
| 浏览器本地数据（IndexedDB 与偏好） | `%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile` 下浏览器数据库（当前库名 `paper-grader-daily`），绑定固定源地址 `http://127.0.0.1:4318` | 日常逐空批阅的已完成页结果、人工改分、落笔位置与正背面打印套印偏移校正 | **不随 ZIP 搬迁**：换浏览器、开隐身窗口、换端口或用随机端口都会换源地址或配置，读不到原数据 |

约定：
- 服务固定 `http://127.0.0.1:4318`（不使用随机端口、不用 `localhost` 替代），浏览器固定 `%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile`，Chrome 优先、Edge 次选、默认浏览器降级。
- 跨电脑迁移逐空数据时，仅拷贝 ZIP 或 `desktop/data` 不够：需先在原机器关闭浏览器与阅卷服务，再备份整个 `%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile` 目录到新机器相同位置（并保留 `4318` 源地址），或先在逐空页面导出 CSV 保存明细。
- 升级工具**只操作程序文件和用户显式指定的 JSON 数据副本目录，绝不写入或清空浏览器 Profile 目录**。

## 2. 默认数据位置与可写性检查

- 无论源码版还是解压版，默认数据目录都以程序文件自身位置解析为 `<程序目录>\desktop\data\`，**与双击时的工作目录无关**（从不相关目录、命令行或快捷方式启动均一致）。
- 发布 ZIP **不包含任何 `desktop/data/` 文件**。首次启动时会自动创建 `desktop\data\`，并通过在其中以独占方式（`'wx'`）创建、写入再删除一个独立临时探测文件来验证可写性，探测结束后不留临时文件。
- 如果程序放在只读目录、无写权限目录（如部分受保护的系统目录）或目录/文件被占用锁定，程序会**明确报错并退出**，提示换到可写目录（如桌面或文档下普通文件夹）并给出具体数据目录路径，**绝不偷偷换到一个空数据目录造成“历史成绩消失”假象**。

## 3. 升级前准备

1. **先退出旧服务**：在托盘图标选择“退出服务”并等待服务退出（确认 `4318` 端口已释放）；若旧版无托盘，先关闭浏览器阅卷窗口并结束对应的旧服务进程。升级脚本要求显式确认 `confirmServiceStopped: true`。
2. **备份数据副本**：把旧目录的 `desktop\data\` 整个文件夹**复制**（不要剪切）到一个用户自己选定的备份位置，例如 `D:\阅卷备份\2026-12-23-data\`。请确认备份副本里包含五类 JSON 及对应 `.bak` 文件。
3. 如需保护逐空浏览器数据，关闭浏览器后可另备份 `%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile`。

## 4. 首选方式：新目录安装 + 复制 `desktop\data`（推荐给大多数用户）

同一台电脑升级最简单、最不容易出错的办法是**不要原地覆盖，而是解压到新目录后复制数据副本**：

1. 按第 3 节退出旧服务（确认 `4318` 已释放），并先把旧目录的 `desktop\data\` 整个文件夹**复制备份**到安全位置。
2. 将新版 ZIP 完整解压到一个**全新目录**（例如 `D:/PaperGrader-3.0.0-rc.1/`，路径可含中文与空格）。刚解压的新目录里**没有** `desktop\data\`。
3. 把旧目录（或第 1 步备份位置）的 `desktop\data\` 文件夹整个**复制**到新目录下的 `desktop\data\`（连同 `.bak` 和 `daily-usage\`）。
4. **同一台电脑**上的逐空批阅 IndexedDB 存在 `%LOCALAPPDATA%\GeminiPaperGraderDesktop\Profile`，源地址仍是 `http://127.0.0.1:4318`，因此**不用搬动 Profile 就会自动沿用**；跨电脑换机才需要按第 1 节备份 Profile 或先导出 CSV。
5. 双击新目录的 `PaperGrader.exe` 启动，核对扫描目录（`folderPath` 仍指向原 Windows 扫描路径）、历史成绩和人工改分（例如人工 0 分仍为 0）。确认无误后再删除旧目录（先确认数据已备份）。

也可以用包内 `importDataToNewLocation` 函数代替手动复制第 3 步（它只复制五类 JSON 与对应 `.bak`，**不复制 `daily-usage/` 子目录**；若目标数据目录已存在五类 JSON 或 `.bak` 中任何一个文件会直接拒绝覆盖）。在**新版解压后的根目录**用 PowerShell 执行（把最后两个参数换成自己的路径）：

```powershell
.\runtime\node.exe --input-type=module -e "import { resolve } from 'node:path'; import { importDataToNewLocation } from './desktop/lib/data-upgrade.mjs'; const [a, b] = process.argv.slice(1); if (!a || !b) throw new Error('请传入旧数据副本目录和新目录 desktop/data 两个参数'); const r = await importDataToNewLocation({ oldDataDir: resolve(a), newDataDir: resolve(b) }); console.log('已导入文件数：' + r.copied.length);" "D:/阅卷备份/旧数据副本" "D:/PaperGrader-3.0.0-rc.1/desktop/data"
```

## 5. 方式 B（可选）：原目录原地更新（只按清单替换程序文件）

如果你更习惯保留原来的目录路径，可以在新版发布包**解压后的根目录**执行下面命令（把最后的 `"D:/阅卷台原目录"` 参数改成你的实际安装目录；旧服务必须先退出）：

- 只替换包内 `release-manifest.json` 中 `files` 列出的程序文件（EXE、BAT、`LICENSE`、`runtime\node.exe`、`desktop\` 代码等），**禁止镜像删除**（不删目标目录中清单外的文件），**绝不替换 `desktop\data\`**。
- `data-upgrade.mjs` 会拒绝包含 `desktop/data` 或路径越界的清单，写入前预检全部源文件，逐文件用同目录临时文件原子替换。
- 更新完成后把包内的 `release-manifest.json` 一并复制到目标根目录，保证清单记录的是新版本的文件与哈希：

```powershell
.\runtime\node.exe --input-type=module -e "import { readFileSync, copyFileSync } from 'node:fs'; import { resolve } from 'node:path'; import { applyInPlaceProgramUpdate } from './desktop/lib/data-upgrade.mjs'; const target = process.argv[1]; if (!target) throw new Error('请传入目标安装目录作为最后一个参数'); const m = JSON.parse(readFileSync('release-manifest.json', 'utf8')); const dst = resolve(target); const r = await applyInPlaceProgramUpdate({ newProgramDir: process.cwd(), targetInstallDir: dst, manifestPaths: m.files, confirmServiceStopped: true }); copyFileSync('release-manifest.json', resolve(dst, 'release-manifest.json')); console.log('已更新程序文件数：' + r.updated.length);" "D:/阅卷台原目录"
```

执行前请确认当前 PowerShell 工作目录就是**新版解压包的根目录**（该目录下存在 `runtime\node.exe`、`release-manifest.json` 与 `desktop\lib\data-upgrade.mjs`），最后的参数指向旧安装目录。更新后双击旧目录的 `PaperGrader.exe` 启动并核对数据。

## 6. 回退演练与原则

- 回退只恢复**程序文件**备份（保留升级前的旧版程序副本），`desktop\data\` 与浏览器 Profile 保持原样，切勿用旧 `.bak` 覆盖正在使用的新成绩库，除非确认要做数据级恢复且已备份当前库。
- **禁止把 WSL 恢复为回退方案**：代码库和便携包已彻底移除 Linux 启动脚本、WSL 命令与挂载路径转换。即使回退到更早的 `server.mjs`，也必须用 Windows 原生 `PaperGrader.exe` 或合格的 Windows Node 22+ 启动，两个 BAT 始终只走原生路径。
- 若旧配置中残留非 Windows 路径（如早期非原生运行环境留下的挂载路径），界面会提示“重新选择原来的 Windows 扫描文件夹”，不会自动启动外部子系统、猜测新目录或创建空记录。
