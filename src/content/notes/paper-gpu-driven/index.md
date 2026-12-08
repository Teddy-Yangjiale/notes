---
title: "GPU-Driven Rendering 精读｜怎样让 GPU 自己决定这帧该画哪些物体？"
date: 2026-12-08
shortTitle: "GPU-Driven Rendering"
summary: "沿两款游戏的 SIGGRAPH 管线跟踪实例、几何簇、间接绘制和二阶段遮挡剔除，读懂 CPU 与 GPU 的两本时间账。"
series: papers
paperTrack: graphics
paperSource: "https://www.advances.realtimerendering.com/s2015/aaltonenhaar_siggraph2015_combined_final_footer_220dpi.pdf"
order: 512
tags: ["论文精读", "图形学", "GPU-Driven Rendering"]
---

Ulrich Haar 与 Sebastian Aaltonen，*GPU-Driven Rendering Pipelines*，SIGGRAPH 2015 Advances in Real-Time Rendering 课程。这是包含 Ubisoft 与 RedLynx 两套实现的 60 页讲稿。[讲稿全文](https://www.advances.realtimerendering.com/s2015/aaltonenhaar_siggraph2015_combined_final_footer_220dpi.pdf)

## 街上有十万个窗框，谁负责决定哪些可见？

传统流程中，CPU 遍历对象，做粗略裁剪，按材质和状态分组，再向 GPU 提交画哪些网格。相似的小对象很多时，即使 GPU 每个很快就画完，CPU 也要逐一建命令。若让 GPU 先判断可见、又把结果读回 CPU 等它发下一批，传输与等待可能吞掉节省的时间。间接绘制让 GPU 把本轮算出的数量、偏移等写到命令缓冲，由绘制阶段直接消费。粒度可以比整个物体更细：一堵长墙只露出一角时，几何簇允许单独淘汰墙的其他局部。

![SIGGRAPH 讲稿第 13 页，从粗视锥裁剪到实例与几何簇剔除和索引压缩](./images/slide-13.png)

**讲稿第 13 页。** 沿颜色区分 CPU 仍负责的场景或批次准备，和 GPU 负责的实例剔除、几何簇展开、剔除及索引压缩。视锥测试回答“会不会落在镜头范围内”；遮挡测试回答“是不是完全藏在更近的物体后面”。可见簇写入连续工作列表，后端便能少处理被淘汰的几何。不同材质状态、索引拓扑、更新频率仍限制哪些对象能放在一个批次里。前半段 AC Unity 的统计就说明，剔除 20%–40% 的三角形时，几何渲染整体收益仍小于 10%；筛选本身也占 GPU 时间。

## 昨天的深度图为什么不能直接作出今天的最终裁决？

镜头一转，昨天躲在柱后面的招牌可能露出来。RedLynx 的两阶段方法先用上一帧的深度金字塔测试，迅速画出第一批显然可见的东西，再把这些真实当前深度缩成新的层次图。随后用新图重新测试第一阶段剔除的候选，把之前误剔的补画。金字塔的意义是让一个较大屏幕包围框可用较粗层级的少量读数测试。测试必须保守，否则新露出的表面会被永久漏画。

![讲稿第 52 页，两阶段遮挡测试及重新测试被剔除列表](./images/slide-52.png)

**讲稿第 52 页。** 上半段的可见对象先进入画面，下半段吃的是之前未通过的对象和簇。若把两段理解成全场景无条件重画两遍，就无法解释它为何有利。还要尊重依赖：第一阶段的深度写完，才能下采样，候选压缩和绘制之间也要让消费者读到正确的计数。

## 两次绘制调用，不等于整帧只做了两件事

第 53–54 页给出 RedLynx 的压力测试，25 万个移动对象、上万网格，在 Xbox One、1080p、DX11 路径用两个 DrawInstancedIndirect 调用，实测这条流程合计约 2.3 毫秒 GPU 与单个 Jaguar CPU 核约 0.2 毫秒。内部依然有筛选、排序、生成深度层级以及 G-buffer 绘制；这也不是前半段 AC Unity 的成绩。可固定对象数改变遮挡率，分别记录 CPU 提交、GPU 剔除与实际绘制时间。若几乎所有几何都可见，剔除阶段可能只增加 GPU 时间，CPU 仍可能受益。区分这两本账，才知道是否适合自己的场景。
