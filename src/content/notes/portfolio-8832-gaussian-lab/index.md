---
title: "作品集 Demo：浏览器端 3DGS 四模式渲染与 FP16 精度实验室（8832）"
date: 2026-12-16
summary: "固定同一份 58.22 MB 城市道路 3DGS 压缩模型（950,059 高斯）与离轴标定相机，通过双同源 iframe 隔离 Three.js r180/r186，实机对比 Spark WebGL2 (f16/f32) 与 Radix WebGPU (EWA/RayGS)，一锤定音定位千米级大坐标 2.00 m 量化断崖。"
tags: ["作品集", "Demo", "3DGS", "WebGPU", "数值精度"]
color: "moss"
pinned: true
---

> 👉 **推荐打开全宽交互展示页**（含 5 个视频章节一键跳转、核心指标卡片与高清实机画廊）：[**8832 Gaussian Lab 作品集展示页 →**](/notes/demo/8832-gaussian-lab/)  
> 👉 **阅读完整源码与图形学推导**：[**实习专栏 · 8832 全流程技术报告 →**](/notes/internship-8832/)

<video controls playsinline preload="metadata" poster="/notes/internship/8832-gaussian-lab/11_8832_four_modes_render.png" style="width:100%;border-radius:12px;margin:1rem 0;background:#0e1318;">
  <source src="/notes/internship/8832-gaussian-lab/demo_8832_gaussian_lab.mp4" type="video/mp4" />
</video>

## 一分钟看懂这个项目

在 8 km 车载单目前视 3DGS 街景项目上线后，浏览器里的近处沥青路面严重糊化、黄色减速带出现每隔一两米一道的条带撕裂，观感明显弱于离线 CUDA 渲染图。**究竟是模型没训好，还是浏览器渲染器毁掉了精度？**

我们搭建了 **端口 8832（Gaussian Lab）** 这套完全只读、严格控制变量的渲染实验室，做了三件关键工程落地：

- **双同源 `iframe` Import Map 彻底隔离两代渲染栈**：宿主单次流式下载唯一一份 `58.22 MB` 的 `g1_00/scene.compressed.ply`（`950,059` 高斯，SH3），经 `postMessage` 同步给 **Three.js `r180` + Spark（WebGL2）** 与 **Three.js `r186` + Radix（WebGPU）** 两个同源沙箱，统一 `960×540` 离轴标定投影（消除 `11.6–14.4 px` 主点偏心错位）与 `blur=0.3` 低通滤波，切换引擎视角零漂移。
- **数学+全量实测锁定 IEEE-754 `float16` 2.00 m 量化断崖**：解码全量 `3,712` 个 SuperSplat chunk 证实磁盘本身保留着 **`2.39–3.56 mm`** 精度；但因模型按全局 ENU（`N ≈ -2866 m`）导出，Spark 默认 `packedSplats` 直接 `toHalf()` 强转 `float16`（仅 10 位尾数），ULP 步长暴跌至 **`0.50 m × 2.00 m`**，把 2–4 cm 的路面高斯撕成 2 米周期条纹！切到 `extSplats`（`float32`）后 ULP 骤降至 **`0.244 mm`（精细 8,192 倍）**，路面标线瞬间恢复连贯，同时顺带揪出了线上 8827 主站的同源精度隐患。
- **WebGPU Radix `EWA` vs `RayGS` 显存内 32 位基数排序实测**：在 HTTPS 安全上下文中解锁硬件 WebGPU，实测显存内 `WgpuCompact + WgpuRadixSort`（零 CPU 回读）与同 `iframe` 热切换三维精确光线-椭球求交 **`RayGS`**，在前景大掠射角减速标线上消除了 EWA 仿射拉伸并稳定 60 FPS（常规浏览 P95 `16.8 ms`）。

![端口 8832 Gaussian Lab 四模式 3DGS 受控渲染与精度诊断六阶段架构图](/notes/internship/8832-gaussian-lab/fig01_8832_pipeline_overview.jpg)

![端口 8832 四模式实拍对比与前景标线局部放大（Spark f16 vs f32 vs Radix EWA vs RayGS）](/notes/internship/8832-gaussian-lab/11_8832_four_modes_render.png)
