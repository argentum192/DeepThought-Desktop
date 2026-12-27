# 本地 EduOCR 中文组件

这个目录包含实验性笔迹复核的 CPU 推理入口与 Windows x64 组件构建器。程序根目录下的 `EduOCR/` 是生成物。常规 Windows 包的白名单不包含这个目录。开关和裁框按扫描目录保存，默认关闭。教师操作见[使用指南](../../docs/guide.md#中文填空笔迹复核)。

## 依赖和构建

使用 CPython 3.12 x64 的独立虚拟环境，本机验收使用 3.12.10。安装 [requirements.txt](requirements.txt) 的版本，PyTorch 及 torchvision 使用 CPU 版本。构建器只复制已安装的依赖、Python 运行文件、必要的上游代码和模型文件，不联网安装依赖。构建前自行准备以下文件。

- [BNU-Exam-HTR](https://github.com/BNU-ERC-ITEA/BNU-Exam-HTR) 源码，验证过的提交为 `145926c1df1845d2dffd2a11d7c0ec3f1433a552`。保留上游 LICENSE 和依赖的许可文件。
- 中文 EduOCR 的 best.pth，SHA-256 为 `403e2038e055c9abead0c83b6672420da4cd6c6ff7b23df3beb5c70f54ff9dca`。构建和加载时均核对权重、配置和字符表。使用自己已取得的权重，发布含权重的组件前应另行确认授权。

在项目根目录执行，路径按本机准备情况替换。默认输出到项目根目录的 EduOCR，目标必须不存在。可加 --out 指向新的空闲路径。

```powershell
& .\.venv\Scripts\python.exe -B scripts\eduocr\build.py --repo D:\models\BNU-Exam-HTR --weights D:\models\eduocr\zh\best.pth
& .\EduOCR\python.exe -I -B -X utf8 -u .\EduOCR\worker.py --check
& .\.venv\Scripts\python.exe -B scripts\eduocr\test_locate.py
node --test desktop/tests/ink-review.test.mjs desktop/tests/paper-ink.test.mjs desktop/tests/eduocr-service.test.mjs desktop/tests/scan-batch.test.mjs desktop/tests/review-desk.test.mjs
```

自检在内存里送入一张空白测试图，输出包含 SSM、PPH 和裁框，用于确认两路解码可执行。空白图输出没有识别意义。部署时整体复制 EduOCR 到 PaperGrader.exe 同级，禁止只复制权重。不要在使用中的目录里覆盖组件。先停止服务，备份原目录，再换入新组件并重启。

## 制作 GitHub Release 附件

先用 `npm run desktop:build:win` 生成并验证标准版，保留 `release/last-verified.json`。用同一个 CPU 虚拟环境执行以下命令。需要含上述提交的本地 Git 仓库、原版中文权重和一个尚不存在的输出目录。用 `--release` 可以指定其他标准版构建目录。

```powershell
& .\.venv\Scripts\python.exe -I -B -X utf8 scripts\eduocr\package_release.py --repo D:\models\BNU-Exam-HTR --weights D:\models\eduocr\zh\best.pth --out build\release-assets
```

脚本核对标准版的版本和 SHA-256，从上游固定提交导出推理代码，在临时目录搭建组件，回读压缩包并逐文件校验。输出为标准版 ZIP、文件名以 `-EduOCR.zip` 结尾的含权重版，以及两行 `SHA256SUMS.txt`。两版共享的文件逐字节相同，含权重版的清单额外列出 `EduOCR/` 文件。

发布前分别解压检查，确认标准版无 `EduOCR/`，含权重版能执行上面的 `worker.py --check`。权重、虚拟环境、试卷和成绩均不提交 Git。上游来源及第三方声明见 [NOTICE.md](NOTICE.md)。

## 接口与存储

- `GET /api/daily/eduocr` 只检查组件文件。协议 2 含 `locate.py`，返回 `automatic: true`。协议 1 仅支持逐空批阅保存的自定义框。
- `POST /api/daily/eduocr` 必须明确启用，并携带当前扫描目录、最多五张同面扫描件的文件名、时间戳和大小，单组上限 80 MiB。直接导入图片走 `POST /api/eduocr/import`，浏览器只向本机发送内存中的图像，单组解码前的原始图片合计上限 24 MiB。
- 自动定位用 `areas`，每行是归一化坐标和空序号 `[左, 上, 右, 下, 空数, 索引]`。整卷取原题区域，逐空取整面。空数包括数字、公式等不送识别的空。手工框用 `boxes`，只有四个坐标。两种请求都使用最多 90 对 `targets`，格式为 `[页索引, 区域索引]`，所有索引从零开始。方向由 `rotations` 按页指定。
- 本地服务重新核对当前目录和文件版本。通过子进程标准输入传递一行 JSON 数值头及其后的图像字节，进程不接受文件名、用户路径、判分规则或答案。标准输出只接收一行 JSON，按请求顺序返回两段转写和实际裁框。空闲 60 秒释放，单组超时为 240 秒。关闭开关、换卷或切目录会取消在途复核。
- RGB 图像先按方向转正，超大图按 3000 × 4500 等比例缩小。自动定位先找印刷横线，同版扫描件可交叉校验。按行从左到右排序，横线数与空数不符、重复占用横线或空白时该槽返回 `null`，保留其他槽的次序。根据印刷区匹配同面样卷，估算字迹边界，只裁切原图。模型输入按上游无补白的 32 × 512 变换处理，严格加载 CPU 权重，保留两路解码。两路来自同一模型，不能按两个独立评委计算置信度。
- 整卷只在单页保存成功或并行批次回读成功后启动。逐空与整卷共用本机推理队列。浏览器按已保存评分记录比较文字，提示和已核对标记存入独立的 IndexedDB 数据库 `paper-grader-ink`。按目录、文件版本及面次隔离，整卷再校验方向、配对、题号、题框和原转写，逐空再核对评分表和裁框。没有裁片缓存。评分、导出、用量和套印均沿用原有记录。接口或模型失败时，不回退到云端。
