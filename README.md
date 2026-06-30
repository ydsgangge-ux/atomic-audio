# Atomic Audio

> 系统音频驱动的 3D 可视化桌面应用 · 可嵌入 Windows 动态壁纸

![Atomic Audio 截图](docs/screenshots/preview.png)

把 Windows 系统声音（音乐、游戏、视频）实时转换成会起伏、发光、扩散波纹的立体柱状地形。10 万根柱子在 GPU 上并行计算，低音像振膜般整体脉动，高音化作随机尖刺，鼓点激起水波，高频引来流星。

## 下载即用

### 方式一：下载安装包（推荐，无需 Node.js）

1. 前往 [Releases 页面](../../releases)
2. 下载 `AtomicAudio-x.x.x-Setup.exe`
3. 双击安装，桌面会出现 "Atomic Audio" 快捷方式
4. 运行后右键窗口选择音频源即可

### 方式二：便携版（免安装）

1. 在 Releases 下载 `AtomicAudio-x.x.x-portable.zip`
2. 解压到任意目录
3. 运行 `Atomic Audio.exe`

### 方式三：源码运行（开发者）

```powershell
# 需要 Node.js 18+ 和 Git
git clone <仓库地址>
cd atomic-audio
npm install            # 安装依赖（首次较慢）
npm run dev:electron   # 启动开发模式
```

打包成 exe：
```powershell
npm run build:electron     # 生成 NSIS 安装包到 release/
npm run build:electron:dir # 仅打包目录（不生成安装器，更快）
```

## 快速上手

### 1. 选择音频源

启动后**右键窗口** → 选择音频源：
- **Demo**：内置演示节拍，无需音乐即可看效果
- **系统音频**：捕获 Windows 喇叭输出（音乐/游戏/视频皆可）
- **麦克风**：捕获麦克风输入

### 2. 切换主题

底部色块切换 6 套配色：霓虹紫 / 深夜 / 音域回响 / 余烬 / 极地 / 青翠。

### 3. 调参

右键 → "调参面板"，20+ 项实时可调：
- **音频响应**：灵敏度、低音强度、高频强度
- **光波**：开关、数量、颜色、灵敏度、间隔
- **流星**：开关、概率
- **外观**：发光强度、空闲起伏、自转速度
- **相机**：视角距离、水平角度、垂直仰角
- **画质**：低 / 中 / 高 / 极致（切换后自动重载）

### 4. 应用为动态壁纸

右键窗口 → "应用为动态壁纸"：
- 窗口嵌入 Windows 桌面壁纸层（WorkerW），图标仍可在上层点击
- 所有 UI 自动隐藏，纯可视化铺满桌面
- **关闭方式**：系统托盘右键 → "退出动态壁纸" 或 "退出"，或直接关闭窗口

## 功能特性

| 模块 | 说明 |
|------|------|
| **系统音频捕获** | Electron loopback 抓取 Windows 喇叭输出，无需虚拟声卡 |
| **10 万柱子地形** | InstancedMesh + 圆盘布局，GPU uniform 驱动，极致档 360×360 |
| **8 频段映射** | subBass 中心隆起 / bass 块状 / highMid 散射尖刺 / air 颗粒感 |
| **瞬态检测** | 鼓点触发中心水波，高频触发外围水波 + 流星 |
| **光波系统** | GLSL 程序化涟漪扩散，数量/颜色/灵敏度全可调，可完全关闭 |
| **流星粒子** | 高频驱动，带拖尾发光纹理 |
| **原子吐息** | 高潮检测，爆发性白色光柱 + 多重涟漪 |
| **后处理** | Bloom 光晕 + 色差 + 颗粒（极致档开启） |
| **画质分档** | 低/中/高/极致，自动调整网格密度/像素比/Bloom/FFT |
| **6 套主题** | 运行时切换，含光波强调色独立配置 |
| **动态壁纸** | PowerShell + user32.dll 嵌入 WorkerW，支持托盘退出 |
| **系统托盘** | 主题切换 / 原子吐息 / 模式切换 / 退出 |

## 技术栈

- **Electron 42** — 桌面壳 + 系统音频捕获 + 壁纸嵌入
- **Three.js 0.184** — WebGL 渲染 + InstancedMesh + ShaderMaterial
- **TypeScript 5.8** — 类型安全
- **Vite 6** — 开发服务器与构建
- **electron-builder** — Windows NSIS 安装包打包

## 项目结构

```
atomic-audio/
├── src/
│   ├── main.ts                  # 入口：渲染循环 + UI 绑定 + 音频处理
│   └── scene/
│       ├── terrain.ts           # 地形 ShaderMaterial + 涟漪系统
│       ├── audio.ts             # 8 频段采样 + 瞬态检测
│       ├── sceneSetup.ts        # 相机控制
│       ├── postFX.ts            # Bloom/色差/颗粒后处理
│       ├── particles.ts         # 流星粒子
│       ├── atomicBreath.ts      # 原子吐息特效
│       ├── themes.ts            # 6 套主题配色
│       └── config.ts            # 画质分档 + 全局参数
├── desktop/
│   ├── main.cjs                 # Electron 主进程 + 托盘 + IPC
│   ├── preload.cjs              # 上下文隔离桥接
│   └── wallpaper.cjs            # Windows WorkerW 壁纸嵌入
├── scripts/
│   └── dev-electron.mjs         # 开发模式启动脚本
├── index.html                   # UI 界面
├── package.json
├── tsconfig.json
└── vite.config.ts
```

## 开发指南

### 常用命令

```powershell
npm run dev:electron      # 开发模式（Vite + Electron）
npm run lint              # TypeScript 类型检查
npm run build             # 构建前端到 dist/
npm run build:electron    # 打包 Windows 安装包到 release/
```

### 端口占用处理

如果启动报 `Port 5173 is already in use`：
```powershell
# 查找并杀掉占用 5173 的进程
Get-NetTCPConnection -LocalPort 5173 | Select-Object -ExpandProperty OwningProcess | ForEach-Object { Stop-Process -Id $_ -Force }
```

### 自定义图标

打包时如需自定义应用图标，将 `256x256` 的 `icon.ico` 放到 `build/` 目录，并在 `package.json` 的 `build.win` 中添加 `"icon": "build/icon.ico"`。

## 系统要求

- **操作系统**：Windows 10 / 11（壁纸嵌入功能依赖 Windows API）
- **GPU**：支持 WebGL 2.0（极致档推荐独立显卡）
- **运行时**：安装版无需 Node.js；源码运行需 Node.js 18+
- **内存**：4 GB+（极致档 10 万柱子建议 8 GB+）

## 许可证

MIT License — 详见 [LICENSE](./LICENSE)。
