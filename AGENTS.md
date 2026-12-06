# 校验

默认跑 `npm run typecheck`（`tsc --noEmit`，覆盖 `src/**` + `forge.config.ts` + `vite.*.config.ts`，约 7s）。
仅当改动完全属于下列白名单时方可跳过；无法判断时一律执行。

## 可跳过校验的情形

纯注释 / 文档 / UI 文案 / CSS / 常量数值，且不新增、不删除、不改任何 `.ts` 签名。

## 必须执行 typecheck 的情形

- 动了 `src/shared/`（`types.ts` / `channels.ts` / `api.ts` / `pin-layout.ts`）
- 动了 `src/global.d.ts`、`forge.config.ts`、`vite.*.config.ts`、`forge.env.d.ts`
- 新增 / 删除 / 重命名文件，或改了函数签名、IPC payload
- 加新的 renderer 入口

## 打包校验的适用时机

只有改动影响「怎么被打包」时才跑 `npm run package`：preload 路径、HTML 入口、资源文件、forge/vite 配置、
新增含原生二进制的运行时依赖。
`npm run make` 不用于日常验证，且**不能与 `npm start` 并发**（dev watcher 会 fs.watch `out/`，Windows 上 EBUSY 直接把 Forge 打崩）。

# 项目速览

Electron + TypeScript + Vite（Forge 插件）的跨屏截图工具，托盘常驻、多窗口架构：
一个 preload + **三个**渲染入口 —— `main`（HUD 控制面板）/ `record`（录制控制条 + 标注层）/
`history`（历史窗口）。截图 / 遮罩 / 贴图 / 长图 / OCR 的实现已抽到独立包
**[electron-snip](https://github.com/dsjerry/electron-snip)**（已发布到 npm，本仓库用 `^0.1.1` 依赖），
应用侧只做适配：把长图 / OCR 注册成它的动作、把导出结果交给宿主策略。
标注引擎（electron-snip/annotations）在遮罩 / 贴图 / 长图 / 录制间复用；
应用自己的类型与 IPC 通道契约集中在 `src/shared/`（截图 / 贴图 / 长图的通道在包侧，`snip:` 前缀）。
深度文档在 `docs/`（`architecture.md` / `electron-api.md` / `macos-permission.md`），改动前先查对应篇目。

## electron-snip 的改动流程

截图 / 长图 / 遮罩 / 贴图的逻辑**不在本仓库**：先在 electron-snip 仓库改 → 提交并推送 →
**发一个新版本到 npm**（`npm publish --access public`）→ 回本仓库把 `package.json` 的
`electron-snip` 版本号往上提 → `npm install` → typecheck / package。

两个坑：

- **版本必须同步**：源码用新 API 而 `node_modules` 里是旧包，运行时会静默坏掉
  （例：宿主传了 `ScrollConfig.onOutlineReady`，旧包不认识 → 遮罩永远不收 → 长图像“用不了”）。
- **包侧的发布有延迟**：npm ≥ 11.6 走 staged publishing，`npm publish` 返回后要等几分钟
  版本才真正上架（期间 `npm view` 只能看到一个 `0.0.0-stage` 占位）。
- **发布前跑 `npm pack --dry-run`** 看产物（只应含 `dist` + README + CHANGELOG + LICENSE ✓）。

长图的拼接 / 探针 / 固定列检测 / 自动滚动节奏都在包侧（`src/scroll/`、`src/renderer/scroll/`）。

# 不变量（违反即出 bug，改动前先读）

- **抓屏时序**：`desktopCapturer` 抓屏必须发生在自家窗口隐藏之后、遮罩窗口显示之前 —— 顺序错了要么把自己截进去、要么抓到半透明残影（macOS 移除窗口还有淡出动画）。遮罩由 electron-snip 创建，包内已保证这个顺序 ✓
- **内容保护**：HUD 面板、点击盾一律 `setContentProtection(true)`，永不进任何截图（含第三方截图工具）；包内的遮罩 / 贴图 / 长图控制条同样已内置 ✓
- **mac 窗口几何**：全屏遮罩必须 `enableLargerThanScreen: true` —— 否则 AppKit 在窗口首次上屏时把它钳进工作区（菜单栏以下），菜单栏区域无法框选（`docs/macos-permission.md` 有 CGWindowList 探针排查法）。
- **mac 权限归属**：dev 模式的屏幕录制权限归属「启动应用的终端」（responsible process），不是 Electron 二进制 —— 排障先看进程树顶端，详见 `docs/macos-permission.md`。
- **玻璃材质互斥**：mac 的 `electron-liquid-glass`（原生 `NSGlassEffectView`）与 `vibrancy` 不能同时启用；`transparent: true` 的窗口 `backgroundColor` 必须全透明、CSS 页面背景必须半透明，否则玻璃不可见。
- **IPC 三处同步**：新增**应用自己的**通道 = `shared/channels.ts` + `preload.ts` + `global.d.ts` 三处一致，改完必跑 typecheck；截图 / 贴图 / 长图的通道由 electron-snip 拥有（`snip:` 前缀），两边同名会撞车 —— 宿主只碰自己的通道
- **主窗口 HUD 语义**：启动不显示；托盘左键开关、点击面板外收起（点击盾实现）、Esc 收起。收起路径全部汇入 `hideMainWindow`，改动收起逻辑时三条都要过一遍。

# 常用脚本

| 命令                                    | 用途                                              |
| --------------------------------------- | ------------------------------------------------- |
| `npm start`                             | 开发模式（Forge + Vite 热更新）                   |
| `npm run typecheck` / `lint` / `format` | 校验三件套                                        |
| `npm run package`                       | 打包免安装目录 `out/`（仅在影响打包时跑）         |
| `npm run make`                          | 安装包（Windows Squirrel；不与 `npm start` 并发） |

# 其他约定

- 提交信息：Conventional Commits 中文风格（`feat:` / `fix:` / `perf:` / `docs:` …），一句话说清「做了什么 + 为什么」。
- 首次 `npm install` 后需批准 get-windows 的安装脚本：`npm install-scripts approve get-windows && npm rebuild get-windows`。
- 平台分支集中在主进程（`process.platform`）；渲染端需要平台时用 `navigator.platform`。
