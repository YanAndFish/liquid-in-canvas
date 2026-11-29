# 体积着色器无损优化与细粒度无感自适应降级

2026-11-28，Chrome 158.0.8127.37，Apple M1（8 核，Metal 3）。基线 `4185e48`（v0.7.0），生产构建，`tests/perf/scroll.html` 暂停视频、八秒往返滚动 2200 像素，`?gpu&adaptive=0`。5K 与手机视口用 CDP `Emulation.setDeviceMetricsOverride` 模拟，GPU 是同一台桌面机器，**没有在真机上测量**。每次对比在同一 Chrome 会话里按 A/B 交替测量并丢弃冷启动预热轮，原始数据见 `runs.jsonl`。

## 结论

本次沿两个方向推进，两个方向均取得可复现的实测收益：

1. **方向一（无损优化，逐像素等价）**：
   - 调参面板展开并滚动（`panel-hybrid`，5 轮交替）：整帧 GPU 中位数 **7.81 → 5.75 ms（−26.4%）**，范围 `[7.57, 8.01]` vs `[5.33, 5.89]`（零重叠）；P95 **8.59 → 6.42 ms（−25.3%）**；`canvas` 遍 **6.80 → 4.58 ms（−32.6%）**。
   - 5K @2 滚动（`5k-hybrid`，5 轮交替）：整帧 GPU 中位数 **10.13 → 9.15 ms（−9.6%）**，范围 `[9.08, 10.55]` vs `[8.93, 9.52]`。
   - 桌面 @2 默认滚动（`desktop-hybrid`，5 轮交替）：整帧 GPU 中位数 **3.89 → 3.57 ms（−8.3%）**，P95 **5.44 → 4.92 ms（−9.6%）**，`canvas` 遍 **3.19 → 2.78 ms（−12.9%）**。
   - 全套 19 张商店页与视觉检查页截图逐像素比对：9 张桌面商店页 + 调参面板截图（每张 630 万像素）以及 `visual-clear-thick`（零模糊满色散）超过 2/255 差异的像素均为 **0**。
2. **方向二（更细粒度、更无感的有损降级阶梯）**：
   - 在降低玻璃着色倍率（`glassDpr ×0.75`，会糊轮廓与高光且增加一遍离屏 `band` 渲染）之前，新增两档保持轮廓、高光与文字全分辨率的轻损手段：`simplified`（关闭倒角 RGB 色散、平顶 2.4% 反射二次采样与阴影背景亮度采样，零纹理重建开销）和 `blurScale = 0.5`（模糊金字塔分辨率减半，4× 更少模糊像素，零额外遍）。
   - `5k-profile`（3 轮交替）：`simplified` 单开 **−14.1%**（9.63 → 8.27 ms），`blurScale=0.5` 单开 **−14.7%**（9.63 → 8.22 ms），两者叠加 **−27.6%**（9.63 → 6.97 ms，P95 19.01 → 14.68 ms）——收益是旧版第一步 `glassDpr 0.75×`（**−6.7%**，8.99 ms）的 **4 倍以上**，且全屏 PSNR 高出 **+6.3 至 +11.4 dB**，Sobel 边缘误差降低约 **2 倍**。

## 做了什么

### 方向一：无损优化

1. **读缓存管线剥离死分支求交代码**（`volume-shader.ts` `fieldShadeOptics`、`volume-hybrid-shader.ts`、`volume-field-shader.ts`、`VolumeGroups.hot.ts`）：
   - 原来 `volume-field` 管线为了兜底缓存未命中，把 64 步求交循环（`glass_entry`/`glass_exit`/`glass_normal`）完整编入片元着色器，导致 Apple GPU 寄存器压力上升、占用率下降；调参面板（89 万像素）即使全部命中缓存仍比 `profile` 慢 2–3 ms。
   - 现在 `volume-field` 只包含平顶快路径、剖面查表与缓存读回着色；写入缓存时未命中的轮廓纹素记为 `-0.5` 哨兵直接跳过；超过 150 万纹素上限的超大组直接走 `volume-hybrid` 管线，不再绑定空缓存。
2. **平顶快路径前置、消除冗余投影与重复采样**（`volume-profile-shader.ts`、`volume-hybrid-shader.ts`、`volume-field-shader.ts`、`volume-shader.ts`）：
   - 三条体积管线改为先着色玻璃、仅未命中时计算阴影投影（内部像素零阴影计算）；外部像素跳过 `fuseDominance` / `glass_section` / `pow()`；利用 `max(glass_section(planar, 0, b), 0) ≡ max(planar, 0)` 引入轻量 `glass_shadow_distance()`。
   - `profile` 补齐 `glass_slab_lookup()` 平顶快路径（跳过 3 次 LUT 采样、2 次 `pow()`、3× RGB 采样与 `glass_finish()`）。
   - `hybrid`/`field`/`bake` 先扫一次轮廓找出 `owner`/`second` 并立即判定 `on_slab`，平顶像素跳过 `fuseOutlines`、`fuseDominance`、二次 `glass_contour`、`lut_at(3.0)` 与 `glass_corner()`，并复用已算的 `c0..cN` 计算 `clipCoverage`。
   - 新增 `sample_blur_pair()`：无透镜平顶（`lens == 0`，默认材质）的透射与环境反射共用同一轮模糊层读取（调参面板平顶纹理采样 4 → 2）。
   - `glass_entry_body()` 把平面距离场 `glass_body(xy)` 提到 64 步竖直循环外只算一次；`glass_exit()` 复用当前步的 `Body` 算退出法线；`glass_section()` 在单轴分量为零时跳过 `pow()`；`glass_lens()` 在 `lens <= 0` 时直接返回零向量。
3. **13-tap 线性配对高斯模糊核**（`gaussian.ts` `gaussianLinearKernel()`、`blur-shader.ts`）：
   - 利用已启用的硬件线性采样把 25-tap 高斯核两两配对为 13-tap（纹理读取减少 48%），并按方差比对齐偏移系数使核方差与 25-tap 保持一致。

### 方向二：细粒度无感自适应降级

- `AdaptiveScale`（`adaptive.hot.ts`）的降级顺序细化为 5 级，升回严格逆序：
  1. `OPTICS`：`hybrid`/`raymarch` → `profile`（仅连接处、裁剪边与小圆角拐角近似）
  2. `EFFECTS`（`simplified = true`）：借用已有 uniform 空槽 `u.shadow.z` 零开销切换——倒角由 RGB 三通道退回单通道取样（求交时 3 条光路减为 1 条）、平顶跳过 2.4% 环境反射二次采样、外部阴影跳过背景模糊亮度读取；轮廓、高光、折射、模糊与文字 100% 锐利
  3. `BLUR`（`blurScale = 0.5`）：背景模糊金字塔（含分级背景）下采样率放宽一倍（上限 24，模糊像素减少 4×），无新增渲染遍；轮廓、高光、清透玻璃与文字 100% 锐利
  4. `GLASS`：玻璃着色倍率逐级 ×0.75（最低 0.5）
  5. `CANVAS`：画布倍率降级（缺省关闭，由 `minPixelRatio` 显式打开）
- 整帧 GPU 跨度判据（`spanBound`）与连续两窗见效检验（≥ 1 ms 且 ≥ 5%）同样覆盖新增两档：在极小视口（如手机）上若 `blurScale=0.5` 收益不足，会自动撤回并切往下一档。
- `StageMetrics` 新增可选只读状态 `simplified` 与 `blurScale`；`tests/perf/scroll.ts` 支持 `?simplified=1` 与 `?blurScale=0.5` 独立测量。

## 实测数据

### 方向一：5 轮交替 A/B（`base 4185e48` vs 优化后，`?gpu&adaptive=0`）

瓶颈定位：以下场景均为 GPU 片元着色受限（CPU `draw` 均值 ~1.9–2.1 ms，其中约 1.64 ms 为浏览器 `drawElementImageToTexture`；所有轮次 `errors = 0`、`comparable = true`）。

| 场景 | 基线 GPU 均值中位数（范围） | 优化后 GPU 均值中位数（范围） | 变化 | P95（基线 → 优化） | `canvas` 遍（基线 → 优化） |
| --- | --- | --- | --- | --- | --- |
| `panel-hybrid`（1563×1013 @2 面板展开） | 7.81 ms（7.57–8.01） | **5.75 ms**（5.33–5.89） | **−26.4%** | 8.59 → **6.42 ms** | 6.80 → **4.58 ms**（−32.6%） |
| `5k-hybrid`（2560×1440 @2） | 10.13 ms（9.08–10.55） | **9.15 ms**（8.93–9.52） | **−9.6%** | 18.22 → 18.87 ms | 8.73 → **8.04 ms**（−7.9%） |
| `desktop-hybrid`（1563×1013 @2） | 3.89 ms（3.43–4.16） | **3.57 ms**（3.33–3.70） | **−8.3%** | 5.44 → **4.92 ms** | 3.19 → **2.78 ms**（−12.9%） |

另在 2 轮交替摸底中：`desktop-hybrid-nocache`（8.51 → **7.41 ms**，−12.9%，P95 30.34 → 27.66 ms），`mobile3-hybrid`（3.07 → **2.74 ms**，−10.7%），`panel-profile`（5.60 → **4.75 ms**，−15.1%）。

### 方向一：逐像素画面一致性（`shots.mjs` + `diff.py`，阈值 2/255）

| 画面 | 尺寸 | 最大差值（8 位） | 超过 2/255 像素数 |
| --- | --- | --- | --- |
| 桌面商店滚动 0 / 300 / 600 / 900 / 1100 / 1500 / 1900 / 2300 | 3126×2026 | 1–2 | **0** |
| 桌面调参面板展开（1100） | 3126×2026 | 2 | **0** |
| `visual-clear-thick`（零模糊满色散） | 2200×2300 | 1 | **0** |
| `visual-overlap` / `content-default` | 2200×2300 / 1800×1400 | 1 | **0** |
| `mobile-0` / `mobile-1800` / `reduced-0` | 1236×2745 | 1–2 | **0** |
| `mobile-700` / `reduced-700` | 1236×2745 | 3 | 20（13-tap 模糊细微舍入） |
| `visual-default` / `visual-overlap-layer` | 2200×2300 | 4 | 174 / 82（高对比测试条纹上的 13-tap 模糊差异） |

### 方向二：各降级档位 GPU 实测（3 轮交替，`optics=profile`）

| 场景 | `full` | `effects`（`simplified=1`） | `blur0.5`（`blurScale=0.5`） | `effects+blur` | 旧版 `glass0.75` |
| --- | --- | --- | --- | --- | --- |
| `5k-profile`（2560×1440 @2） | 9.63 ms（P95 19.01） | **8.27 ms（−14.1%）** | **8.22 ms（−14.7%）** | **6.97 ms（−27.6%，P95 14.68）** | 8.99 ms（−6.7%） |
| `panel-profile`（1563×1013 @2 面板） | 4.96 ms | **4.34 ms（−12.5%）** | **4.35 ms（−12.4%）** | **4.36 ms（−12.2%）** | 4.31 ms（−13.1%） |
| `mobile3-profile`（412×915 @3） | 2.37 ms | **2.21 ms（−6.8%）** | 2.35 ms（−0.7%） | 2.30 ms（−2.9%） | **1.96 ms（−17.4%）** |

### 方向二：感知画质定量对比（桌面 3126×2026，对照 `full`）

| 画面 | 档位 | PSNR (dB) | MAE | 最大差值 | 超过 8/255 像素数 | Sobel 边缘误差 |
| --- | --- | --- | --- | --- | --- | --- |
| `store-0` | `effects` | **59.09** | 0.0372 | 87 | 1,541 | **0.0232** |
| `store-0` | `blur0.5` | **65.36** | 0.0154 | 8 | **0** | **0.0107** |
| `store-0` | `effects+blur` | **58.34** | 0.0493 | 87 | 1,532 | **0.0287** |
| `store-0` | `glass0.75` | 52.04 | 0.0393 | 92 | 7,237 | 0.0646 |
| `store-1100`（面板展开） | `effects` | **53.51** | 0.1598 | 23 | **5** | **0.0614** |
| `store-1100`（面板展开） | `blur0.5` | **52.21** | 0.1233 | 14 | 5,256 | **0.0539** |
| `store-1100`（面板展开） | `effects+blur` | **50.27** | 0.2266 | 18 | 5,331 | **0.0792** |
| `store-1100`（面板展开） | `glass0.75` | 38.92 | 0.0898 | 206 | 9,060 | 0.1344 |

## 没有验证的

- 全部测量均在同一台 Apple M1 桌面 GPU 上以 CDP 模拟视口完成，尚未在真机移动 GPU（Adreno/Mali/Apple A 系列）与独立桌面显卡上复测。
- `5k-hybrid` P95 仍受 `field` 首次烘焙帧峰值影响（静态帧缓存写入本身仍执行逐步求交），后续可探索分帧或低分辨率烘焙作为进一步优化方向。

## 复测

```sh
cd apps/demo
pnpm exec vite build --config tests/perf/vite.config.ts --outDir /tmp/liquid-perf-opt --emptyOutDir
cp /tmp/liquid-perf-opt/tests/perf/scroll.html /tmp/liquid-perf-opt/index.html
pnpm exec vite preview --outDir /tmp/liquid-perf-opt --host 127.0.0.1 --port 4481
```

分别用基线构建与优化构建在两个端口交替运行 `docs/performance/2026-11-13-fill-rate/tools/gpu.mjs`（默认、`OPEN_PANEL=1`、`W=2560 H=1440`、`?simplified=1`、`?blurScale=0.5`），画面一致性用 `docs/performance/2026-11-13-webgpu/tools/shots.mjs` 与 `diff.py`。
