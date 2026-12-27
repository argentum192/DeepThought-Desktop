# EduOCR 中文笔迹复核组件

感谢智能技术与教育应用教育部工程研究中心的 [BNU-Exam-HTR 项目](https://github.com/BNU-ERC-ITEA/BNU-Exam-HTR) 提供试卷手写文字识别代码和 EduOCR 中文预训练模型。Deep Thought Desktop 在本机使用两种读法辅助教师复核中文填空。权重及第三方代码归各自权利人所有。

- 上游源代码版本为 [145926c1](https://github.com/BNU-ERC-ITEA/BNU-Exam-HTR/tree/145926c1df1845d2dffd2a11d7c0ec3f1433a552)，保留原 [MIT 许可和版权声明](BNU-Exam-HTR/LICENSE)。
- 中文权重来自[上游预训练权重下载说明](https://github.com/BNU-ERC-ITEA/BNU-Exam-HTR#pretrained-weights)中的 `weights/eduocr/zh/best.pth`。本包原样放在 `EduOCR/best.pth`，SHA-256 为 `403e2038e055c9abead0c83b6672420da4cd6c6ff7b23df3beb5c70f54ff9dca`。本项目不对权重另行授予许可。
- 本包仅含中文推理所需文件，未包含训练集、测评集或英文模型。
- Python 许可见 [LICENSE.txt](LICENSE.txt)。随附依赖版本见 [requirements.txt](requirements.txt)，各依赖的许可和声明保留在 `Lib/site-packages` 中。Deep Thought Desktop 的许可适用于本项目自有代码。

## 论文

Runrui Li, Lin Zhu, Hua Huang. [Bridging the Gap in Exam Handwritten Text Recognition: Dataset, Benchmark, and Modeling](https://doi.org/10.1109/TPAMI.2026.3721731). *IEEE Transactions on Pattern Analysis and Machine Intelligence*, 48(11), 15180–15197, 2026.
