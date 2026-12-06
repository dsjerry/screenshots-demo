<div align="center">

# Screenshots

**Electron 跨屏截图工具 —— 框选截图 · 随手标注 · 一键贴图 · 滚动长图 · 屏幕录制 · OCR 提字**

[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-0969DA)](https://github.com/dsjerry/screenshots-demo)
[![Electron](https://img.shields.io/badge/Electron-44-47848F)](https://www.electronjs.org/)
[![Build](https://github.com/dsjerry/screenshots-demo/actions/workflows/build.yml/badge.svg)](https://github.com/dsjerry/screenshots-demo/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

</div>

---

托盘常驻，`Ctrl+Shift+A` 全局呼出：多显示器跨屏框选、悬停自动吸附窗口、松手即在原图上标注，然后钉在桌面、滚动拼长图，或一键提取文字 —— 全部离线。

> 📷 截图与 GIF 演示持续补充中（见下方各功能小节）。

## ✨ 功能特性

**截图与选区**

- 🖥️ **跨显示器截屏**：选区可拖过屏幕边界，混合 DPI、负坐标虚拟屏，导出为一张拼接图；桌面边缘碰撞贴边
- 🪟 **窗口智能吸附**：悬停自动高亮窗口，单击整窗选中，按住拖动照常自定义框选；`Tab` 在重叠窗口间轮换
- 🔍 **放大镜取色**：4× 放大 + 坐标 + `HEX` / `RGB`（`Shift` 切换、`C` 复制），选区内依然可用

**标注（十余种工具）**

- 箭头（实心/空心、头粗尾细）、直线、矩形、椭圆、画笔、**荧光笔**（半透明加粗）
- 马赛克（选区 / 涂抹 / **高斯模糊**）、**序号气泡**（点击自动递增）、文字（可二次编辑）
- 色板 / 线宽滑杆 / 字号 / 撤销重做；已画标注可点选移动、拖手柄、改色、删除
- 方向键微调选区（1px，长按加速），左下角常驻快捷键速查面板

**长图、录制与 OCR**

- 📜 **滚动截长图**：手动滚轮或程序自动滚动（三档速度、到底自动停），行指纹探针拼接；选区里的吸底栏 / 悬浮按钮 / 固定侧边栏会被自动摘出去，窗口框架不影响
- 🎬 **屏幕录制**：选区即录制区域，控制条计时、暂停 / 继续、随时停止；录制中可打开「标注」在画面上圈重点；导出 GIF（256 色中位切分量化，静止帧自动合并）、MP4（H.264）或 PNG 帧序列
- 🔤 **OCR 提取文字**：调用系统自带引擎（macOS Vision / Windows WinRT），离线识别中英文，会话内即时出结果

**贴图（Pin）**

- 📌 一键钉在桌面置顶显示；**滚轮缩放**（光标处不动）、`Ctrl/Cmd+滚轮` 调透明度、双击复制
- ✎ **二次标注**：完整工具条浮在贴图上，改完直接导出；`Ctrl/Cmd+T` 点击穿透当桌面便签垫底

**效率与集成**

- 🕘 **截图历史**：最近 20 张自动收录，缩略图列表一键复制 / 贴图 / 保存
- ⚙️ **设置页**：全局快捷键自定义、开机自启、保存目录、默认格式（PNG/JPG）
- 🖱️ 多屏标注实时同步、保存自动复制文件路径、托盘常驻 + 延迟截图

## 💻 平台支持

| 功能                   | Windows | macOS       |
| ---------------------- | ------- | ----------- |
| 跨屏框选 / 标注 / 贴图 | ✅      | ✅          |
| 窗口智能吸附           | ✅      | ✅          |
| 滚动长图（手动滚轮）   | ✅      | ✅          |
| 滚动长图（自动滚动）   | ✅      | ✅ ※        |
| 屏幕录制（GIF / MP4）  | ✅      | ✅          |
| 录制中实时标注         | ✅      | ⚠️ 模态实现 |
| OCR 提取文字           | ✅      | ✅          |

- OCR 两平台都走**系统自带引擎**：Windows 用 WinRT OCR（PowerShell），macOS 用 Vision 文字识别（osascript/JXA）—— 均离线、零体积。macOS 首次调用需加载模型，可能比之后慢（之后约 0.2~0.6s）。
- 自动滚动两平台都支持：Windows 用 Win32 滚轮注入（user32），macOS 用 CGEvent 注入（像素单位，与视口高度直接可比）。※ macOS 需要「辅助功能」权限，缺失时会引导授权并回退手动模式。录制中的实时标注两平台路径不同：Windows 轮询 `GetAsyncKeyState` 支持「边操作边标注」，macOS 无公开的全局按键查询，改为**模态**（开启标注时覆盖层临时收指针，点「完成」恢复穿透）。「⚠️」= 路径已实现、但尚未完整验证。
- macOS 支持较新，遇到问题欢迎提 [Issue](https://github.com/dsjerry/screenshots-demo/issues)。macOS 为纯菜单栏应用：无 Dock 图标、Cmd+Tab 不可见，入口是菜单栏托盘。

## 📦 下载使用

- **Windows**：前往 [Releases](https://github.com/dsjerry/screenshots-demo/releases) 下载免安装压缩包，解压运行 `screenshots.exe` 即可（无需安装 Node.js）。
- **macOS**：前往 [Releases](https://github.com/dsjerry/screenshots-demo/releases) 下载对应架构的 zip（Apple Silicon 选 `darwin-arm64`，Intel 选 `darwin-x64`），解压得到 `Screenshots.app` 拖入「应用程序」即可。安装包未签名公证，首次打开若被 Gatekeeper 拦截（提示「已损坏」），执行 `xattr -cr /Applications/Screenshots.app` 后再打开。首次运行需授权「屏幕录制」权限，勾选后要**完全重启**应用才生效，详见 [macOS 权限指南](docs/macos-permission.md)。

## 🛠️ 从源码运行

```bash
git clone https://github.com/dsjerry/screenshots-demo.git
cd screenshots-demo
npm install

# npm 的 install-scripts 白名单会拦下 get-windows 的安装脚本（下载 N-API
# 预编译二进制），需要批准并补跑一次；下载走 GitHub Releases，网络受限
# 时先挂代理（如 HTTPS_PROXY=http://127.0.0.1:7890）
npm install-scripts approve get-windows
npm rebuild get-windows

npm start
```

> macOS 用户注意：首次运行需授权「屏幕录制」权限，勾选后要**完全重启**应用才生效。
> 授权或排障流程见 [docs/macos-permission.md](docs/macos-permission.md)。

### 常用脚本

| 命令                | 说明                                |
| ------------------- | ----------------------------------- |
| `npm start`         | 开发模式运行（Forge + Vite 热更新） |
| `npm run typecheck` | TypeScript 类型检查                 |
| `npm run lint`      | ESLint                              |
| `npm run package`   | 打包成免安装目录（`out/`）          |
| `npm run make`      | 生成安装包（Windows 走 Squirrel）   |

## 🧭 使用指南

| 操作     | 方式                                                                                                                             |
| -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 触发截图 | 全局快捷键（默认 `Ctrl+Shift+A`，可在设置页改）/ 主窗口按钮 / 托盘右键菜单「截图」                                               |
| 主窗口   | HUD 面板：启动不显示，托盘**左键**贴托盘弹出，点击面板外自动收起；右键菜单「显示主窗口」                                         |
| 框选     | 按住左键拖动（可跨屏），松手出 8 向手柄 + 工具条；单击 = 整屏；`Enter` / 双击 = 复制，`Esc` = 取消                               |
| 窗口捕获 | 悬停窗口 → 蓝框高亮，原地点击 = 整窗选区，按住拖动 = 自定义框选，`Tab` 轮换重叠窗口                                              |
| 标注     | 松手即可画；点选已画标注 → 移动 / 拖手柄 / 改色 / `Delete` 删除；文字点选可二次编辑                                              |
| 快捷键   | 选区阶段：`Ctrl+S` 保存、`Ctrl+Z` / `Ctrl+Shift+Z` 撤销重做、方向键微调（长按加速）、`Esc` 取消                                  |
| 贴图     | 钉住生成置顶贴图；滚轮缩放、`Ctrl/Cmd+滚轮` 透明度、双击复制、`✎` 标注、`Esc` 关闭                                               |
| 长图     | 「长图」按钮（选区在单屏内）→ 选区旁小地图实时显示拼接进度与当前视口 → 手动滚轮 / 自动滚动（两平台均可用）→ `编辑` `复制` `保存` |
| 录制     | 「录制」按钮（选区在单屏内）→ 控制条计时 / `暂停` / `标注` / `停止` → 选格式（GIF / MP4 / PNG 序列）→ `复制` / `保存`            |
| OCR      | 「提取文字」按钮 → 右上角结果面板 → 一键复制                                                                                     |
| 历史     | 托盘「截图历史」→ 缩略图列表 → 复制 / 贴图 / 保存 / 删除                                                                         |

> 更多细节（多屏同步原理、标注引擎、IPC 设计）见 [docs/architecture.md](docs/architecture.md)。

## 🏗️ 技术栈与结构

- **Electron 44 + TypeScript + Vite（Forge 插件）**，UI 无框架、零运行时依赖
- 截图 / 遮罩 / 贴图 / 长图 / OCR 能力抽到独立包 **[electron-snip](https://github.com/dsjerry/electron-snip)**（本仓库以 `github:dsjerry/electron-snip` 依赖，锁到具体 commit）；应用侧只保留 HUD、录制、历史、设置与托盘
- 每块显示器一个遮罩窗口（规避混合 DPI 语义问题），标注引擎（electron-snip/annotations）在遮罩 / 贴图 / 长图 / 录制间复用
- 原生能力：窗口枚举用 [get-windows](https://github.com/sindresorhus/get-windows)、自动滚动注入与录制标注按键读取用 [koffi](https://github.com/koromix/koffi)、OCR 用系统 WinRT / Vision —— 全部 N-API 预编译，无需本地编译环境

```
src/
├── main-process/   # 主进程：截图会话适配（snip.ts）、录制、历史、设置、托盘
├── record/         # 录制控制条 + 标注层 + 标注工具条（同一入口的三个角色）
├── history/        # 截图历史窗口
└── shared/         # 类型与 IPC 通道（截图 / 贴图 / 长图的通道在 electron-snip 侧，`snip:` 前缀）
```

## 📚 相关文档

- [架构与调用逻辑](docs/architecture.md) — 多屏同步原理、标注引擎、IPC 设计
- [用到的 Electron 模块](docs/electron-api.md) — 模块清单、webContents 事件与 Forge 配置
- [macOS 屏幕录制权限指南](docs/macos-permission.md) — dev 授权流程与排障

## 🤝 参与贡献

Issue / PR 均欢迎。提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/) 风格（`feat:` / `fix:` / `chore:` …），改动请确保 `npm run typecheck` 与 `npm run lint` 通过。

## 📄 许可证

[MIT](./LICENSE)

## 🙏 致谢

- [get-windows](https://github.com/sindresorhus/get-windows) — 窗口枚举与元数据
- [koffi](https://github.com/koromix/koffi) — FFI 注入滚轮（自动滚动）
- [lucide](https://lucide.dev/) — 工具条图标
- [Electron](https://www.electronjs.org/) 与 [Electron Forge](https://www.electronforge.io/)
