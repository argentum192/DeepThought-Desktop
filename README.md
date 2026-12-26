<p align="center">
  <img src="desktop/public/favicon.svg" width="72" height="72" alt="">
</p>

<h1 align="center">Deep Thought Desktop</h1>

<p align="center">
  <strong>面向教师的纸质试卷批阅工具</strong><br>
  AI 按评分细则给出建议分，你对照原卷核分。批完可以导出全班成绩，也可以把批注印回纸卷。
</p>

<p align="center">
  <a href="https://github.com/argentum192/DeepThought-Desktop/releases/download/v2.2.1/PaperGrader-win-x64-2.2.1.zip"><strong>下载 Windows x64 便携版 · v2.2.1</strong></a>
  · <a href="https://github.com/argentum192/DeepThought-Desktop/releases/latest">最新发布</a>
  · <a href="docs/guide.md">使用指南</a>
  · <a href="desktop/windows/UPGRADE.md">升级与备份</a>
  · <a href="CHANGELOG.md">更新日志</a>
</p>

![阅卷台筛选扣分和待核题。左侧是试卷队列，中间显示卷面得分，右侧对照 AI 原判和教师改分。](docs/images/grading-review.png)

*图中使用合成数学卷和模拟评分。第 2 题只写出了一个根，教师将 AI 建议的 3 分改为 2 分，整卷得分随之变为 8/9。*

## 先选一种批阅方式

| 你想做什么 | 打开 | 可以得到 |
| --- | --- | --- |
| 批一叠同版试卷，核对扣分题，统计全班成绩 | **阅卷台** | 卷面逐题标分、CSV 成绩表、含「成绩汇总」和「逐页明细」的 Excel 工作簿 |
| 按空给分，把对错符号印在学生原来的作答旁 | **逐空批阅** | 逐空成绩 CSV、只含批注的套印 PDF |

两种方式共用扫描目录和模型配置，**成绩分开保存**。需要原卷套印时，请从「逐空批阅」开始。

## 第一次使用

1. **解压并启动。** 将便携包完整解压到可写目录，双击 `PaperGrader.exe`。无需安装 Node.js，阅卷窗口会自动打开。[下载 SHA-256 校验文件](https://github.com/argentum192/DeepThought-Desktop/releases/download/v2.2.1/SHA256SUMS.txt) · [校验方法](docs/guide.md#启动与校验)
2. **先看示例。** 在「阅卷台」点「加载示例卷」，即可查看内置的合成化学卷。这一步可以离线完成，无需密钥。
3. **连接模型。** 打开「设置 → 模型连接」，选择 Google AI Studio、DeepSeek 或自定义 OpenAI 兼容接口，填写密钥并选择支持读图的模型。点「测试模型连接」，通过后点「保存模型配置」。
4. **试批一题。** 回到「阅卷台」，点「开始阅卷」或按空格键。对照卷面和右侧打分单，试着修改分数，再点「恢复 AI 分」查看原判。

> [!IMPORTANT]
> 阅卷服务在本机运行。使用在线模型时，电脑会将相关试卷图片、题干和评分要求直接发给你选择的服务商，可能产生费用。请先确认学校的数据使用要求，并遮去不需要的姓名、学号等信息。连接测试只使用程序生成的小图。

## 批完一个班

### 整卷阅卷与成绩统计

1. 点「选择扫描文件夹」，打开扫描仪保存 JPG、PNG 或 WebP 图片的目录。单面作业选「单面·全是正面」。双面卷按相邻两张配对，请先核对[扫描顺序](docs/guide.md#扫描与配对)，再选择正面先扫或背面先扫。
2. 同版试卷可在「试卷模板」框选一次题目，填好分值和评分细则，保存后重复使用。临时批一份卷，也可以选「AI 自动切题（无需模板）」。
3. 批阅后，在右侧点「扣分/待核」，对照原图逐题确认。点「复核详解」会保留人工分，包括 **0 分**。要改回模型分，点「恢复 AI 分」。
4. 点「成绩导出」查看汇总。**班级统计只计算已完成的试卷**。全部待核的卷子总分留空，已确认的零分计入统计。

### 逐空批阅与原卷套印

在「逐空批阅」中选择文件夹，打开「评分表」，按 `空号 | 满分 | 答案与判分要求` 每空写一行。下面的例子把数值和单位分成两空计分。

```text
1(1) | 2 | 25
1(2) | 1 | mL
```

先点「批阅本页」，核对分数和落笔位置，再点「连续批阅未评页」。批完打开「套印」，点「下载本页校准蒙版」。用同尺寸白纸按 **100% 实际大小** 打印，与原卷叠放检查位置，再放入原卷批量打印。详见[双面进纸与校准](docs/guide.md#原卷套印)。

## 数据与升级

关闭窗口后服务仍在托盘运行。升级前请从托盘选择「退出服务」，把新版解压到新目录，按[升级与回退说明](desktop/windows/UPGRADE.md)迁移数据。

- **整卷成绩、模板和设置**保存在程序目录下的 `desktop\data\`。其中 `config.json` 含明文 API 密钥，请妥善保管备份。
- **逐空成绩、人工校正和套印偏移**保存在浏览器的 IndexedDB。换电脑前请另行[备份浏览器数据](docs/guide.md#数据与迁移)，仅复制程序目录会遗漏这些记录。

## 开发与许可

在 Windows x64 上安装原生 Node.js 22 或更高版本后，从仓库根目录运行以下命令。应用没有第三方 npm 运行时依赖。

```powershell
npm test          # 运行单元与集成测试
npm run desktop   # 启动阅卷台，访问 http://127.0.0.1:4318
```

[架构概览](ARCHITECTURE.md) · [开发与测试](desktop/DEVELOPMENT.md) · [构建便携包](desktop/windows/README.md) · [故障排查](docs/guide.md#故障排查)

本项目采用 [Apache 2.0-NC](LICENSE) 源码可见许可，未经 OSI 认证。NC 指 **No Claude**，具体限制见许可证第 10 节。
