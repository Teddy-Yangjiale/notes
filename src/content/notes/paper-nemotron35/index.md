---
title: "Nemotron 3.5 Super 与 Lightning 精读：一个模型怎样兼顾百万上下文和交互速度？"
date: 2026-12-08
summary: "沿蒸馏、长上下文恢复、多教师后训练与部署评测，区分知识迁移、能力遗忘、量化精度及多用户吞吐。"
series: papers
paperTrack: reports
paperSource: "https://research.nvidia.com/labs/nemotron/files/NVIDIA-Nemotron-3.5-Super-and-Lightning-Technical-Report.pdf"
paperPublished: 2026-10-27
order: 253
shortTitle: "Nemotron 3.5 Super 与 Lightning 精读"
tags: ["论文精读", "基座模型"]
---

NVIDIA，*Nemotron 3.5 Super and Lightning: Open, Efficient Mixture-of-Experts Hybrid Mamba-Transformer Models for Agentic AI*。项目发布页日期为 2026 年 10 月 14 日；本文采用首页署期 10 月 27 日的 79 页官方报告，以下页码均指该 PDF。[技术报告](https://research.nvidia.com/labs/nemotron/files/NVIDIA-Nemotron-3.5-Super-and-Lightning-Technical-Report.pdf) · [团队发布页](https://research.nvidia.com/labs/nemotron/Nemotron-3.5-Super-and-Lightning/)

## 模型能读长文，能否同时服务很多人？

同一台 GPU 让一个用户快速得到下一词，和让许多用户总共得到尽量多的词，是两项不同的任务。一次模型改版还可能让答题质量提高却使答案变得更长。理解这份报告要先区分模型本身、为长序列设计的计算与缓存、以及部署时给每个请求的延迟要求。Super 为 120B 总参数、每 token 约 12B 激活，面向多模态等场景；Lightning 为 30B 总参数、约 3B 激活，是较小的文本模型。共有的是混合 Mamba–Transformer 骨干与稀疏专家，后续训练路径并不完全相同。

![图1，Super 与其他模型按任务分组的结果](./images/fig-1.png)

**图 1｜第 2 页。** 先挑同一个任务内的柱，再看模型配置，而不要把坐标不同的子任务混成通用质量分。数学、图像理解、代码与多步工具任务都可能需要不同的生成与评估条件。图给的是整套系统的表现。要追原因，需翻回各训练阶段是否有改动前后的对照。[原文](https://research.nvidia.com/labs/nemotron/files/NVIDIA-Nemotron-3.5-Super-and-Lightning-Technical-Report.pdf#page=2)

## 同样都在做下一词预测，学生从教师身上学什么？

只给训练文本时，模型知道真实出现了哪个 token。蒸馏再让学生接触一个更大模型对许多可能续写的偏好，能提供关于近似答案的额外信息。Super 和 Lightning 先做 100B-token 的多 token 预测预热，再分别接受更大一级 Nemotron 模型的 1T-token 蒸馏。多 token 预测让同一前缀能够提出后续若干 token 的候选；推理时仍须由目标模型验证，候选被接受的长度才会转成省下的串行步骤。它与蒸馏解决不同问题，前者减少生成步骤，后者改善学生的概率分布。

Super 再做印度语言的继续预训练、百万上下文训练，并以 256K 长度做针对软件工程的中期训练。一个很有教育意义的结果是，在较短上下文上把专门数据学好，会削弱早已训练过的长距离能力。团队追加 9B token 的百万长度恢复训练后，RULER-1M 从 33.5 回到 81.0。把“支持一百万”当作配置表上的一行，会漏掉模型是否还会利用那段历史这个问题。[训练阶段与结果](https://research.nvidia.com/labs/nemotron/Nemotron-3.5-Super-and-Lightning/)

![图3，印度语言相关任务与语言质量的对照](./images/fig-3.png)

**图 3｜第 8 页。** 团队用多种印度语言数据继续训练，在若干验证任务上评估。图里两代模型的比较提供整体背景，邻近的表 2 则对比继续训练前后检查点，后者更贴近单阶段贡献的问题。五项报告指标都上升，最大增益 9.82 个百分点，应理解为最高的一项，不能写成所有语言平均增加这么多。[语言训练表与图](https://research.nvidia.com/labs/nemotron/files/NVIDIA-Nemotron-3.5-Super-and-Lightning-Technical-Report.pdf#page=8)

## 多模态学生怎样汇集多个教师？

![图4，Super 的多教师后训练与能力整合](./images/fig-4.png)

**图 4｜第 13 页。** 找到共享学生与各条专门教师支路。团队用监督微调教模型符合任务要求的输出，用可验证奖励处理有可自动检查答案的问题，再结合偏好和专门教师。多教师在线策略蒸馏让学生先产生自己会遇到的轨迹，在这些状态上接受教师提供的训练信号。只模仿教师总能走对的轨迹，学生一旦走偏就可能不知道如何返回；在自己实际会到达的状态上学习，有机会缩小这个差距。整合多种训练信号也会引入能力间权衡，表格按任务分开的意义正在这里。[后训练数据与流程](https://research.nvidia.com/labs/nemotron/files/NVIDIA-Nemotron-3.5-Super-and-Lightning-Technical-Report.pdf#page=13)

最后读数字的单位。报告给出 NVFP4 相对于 BF16 在 36 项基准上的中位准确度恢复率为 99.62%。若某一项原成绩为 80，恢复率 99% 对应约 79.2，和只答对 99% 的题并不等价；中位数还可能遮住跌得较多的个别任务。部署实验在特定 20 轮交互负载、单 GB200 上，总吞吐最高达每 GPU 每秒 4,856 个输出 token，同时实现每用户每秒至少 50 个 token。前者累加并行请求，后者约束单用户体验。不能把 4,856 当作一位用户的输出速度。报告附录把量化恢复按不同已服务长度再分组，适合排查平均值掩盖的长文问题。[部署结果](https://research.nvidia.com/labs/nemotron/Nemotron-3.5-Super-and-Lightning/) · [按上下文分组评估](https://research.nvidia.com/labs/nemotron/files/NVIDIA-Nemotron-3.5-Super-and-Lightning-Technical-Report.pdf#page=72)

## 可选探索 · 只有一项吞吐改善时，受益的是谁？

在相同输入分布与硬件上逐渐提高并发，分别测单用户逐词速度、首词等待、总输出吞吐与长文正确率。再对同一批请求切换 BF16 与低精度权重。先画满足单用户延迟约束的区域，在区域内部比较吞吐，才能回答新格式是否适合自己的服务场景。
