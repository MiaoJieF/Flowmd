# Flowmd 设计文档



* 版本：v0.1（设计评审稿）

* 日期：2026-12-22

* 状态：M0–M2、M3 前三批（KaTeX / Mermaid / `==高亮==` / `[toc]` / Front matter；浅色 / 深色 / 暖纸 / 跟随系统主题、强调色、设置面板与偏好持久化；焦点模式 / 打字机模式、自动保存与崩溃恢复）、M4.1 导出套件（单文件 HTML、打印 CSS + 系统打印对话框、可选 Pandoc Word / LaTeX）、M4.2 文件夹工作区与外部变更监听、M4.3 `.mdz` 外链均已实现（实现进度、实测记录与当前限制见 [README.md](../README.md)；M4.1 实现补充见本文 §11，M4.2 / M4.3 见本文 §12）；本文档保留为初始设计基线，未随实现细节回改

* 配套文档：[MDZIP.md](./MDZIP.md)（`.mdz` 支持专章）



***

## 1. 项目定位

**一句话定位**：Flowmd 是一款面向 Windows 的本地 Markdown 编辑器，以 Typora 的写作体验为对标基线，并在其之上增加两项能力：



1. **分栏模式**：左侧编辑 Markdown 原文（或实时渲染），右侧实时显示渲染效果；

2. **原生&#x20;**`.mdz`**（MDZip）支持**：把 Markdown 与其图片等资源打包进单个标准 ZIP 文件（仅后缀为 `.mdz`），可以像普通文档一样打开、编辑、保存。

### 1.1 目标用户与场景



* 习惯 Typora「所见即所得 + 纯文本」体验，但需要**对照源码与渲染结果**写长文、做排版校对的人；

* 需要**单文件分发带图文档**（方案、报告、笔记）的人：`.mdz` 把 `.md` 和 `images/` 装进一个文件，发出去不会丢图、断链；

* 已有 `.md` 文档目录，希望平滑过渡，不改变原有文件。

### 1.2 设计原则



| 编号 | 原则               | 含义                                                                 |
| -- | ---------------- | ------------------------------------------------------------------ |
| P1 | **文本是唯一真相源**     | 文档内容只保存一份 Markdown 文本；实时渲染视图、分栏预览、大纲、导出都是这份文本的投影，不维护第二份富文本模型       |
| P2 | **无损往返**         | 打开任何 `.md` / `.mdz` 再保存，未编辑的内容保持原样（字节级）；不认识的语法、文件类型、manifest 字段都保留 |
| P3 | **视图可随时切换**      | 实时渲染 / 源码 / 分栏三种视图共享同一个编辑会话：撤销栈、光标、选区、滚动位置不丢                       |
| P4 | **安全默认**         | 不可信文档里的脚本不执行、外链资源默认不自动加载、归档不落盘解压、路径不越界                             |
| P5 | **分阶段对标 Typora** | 先做到「能日常用」，再逐项补齐 Typora 功能；每阶段有明确出口标准                               |

### 1.3 对标范围说明

「对标 Typora」指**功能与体验对标**，不复用 Typora 的任何代码、主题或美术资源（Typora 为闭源商业软件）。第一方内置主题全部原创，用户可自行导入主题文件。

### 1.4 关键决策速览



| #  | 决策点         | 结论                                                | 核心理由                                                 |
| -- | ----------- | ------------------------------------------------- | ---------------------------------------------------- |
| D1 | 桌面框架        | Tauri 2 + React + TypeScript                      | 安装包小、内存占用低；前端可复用 Web 编辑器生态；Rust 后端可直接使用官方 MDZip 核心库  |
| D2 | 编辑器内核       | CodeMirror 6，三种视图共用                               | 单一文本模型，避免 WYSIWYG 模型的序列化损失，天然满足 P1/P2                |
| D3 | 实时渲染实现      | 基于 CM6 装饰 API 自研 Live Preview                     | 可控、可渐进增强；与源码模式同内核                                    |
| D4 | 预览渲染        | markdown-it + 插件 + DOMPurify                      | 预览与 HTML/PDF 导出共用同一条 HTML 管线，所见即所得                   |
| D5 | 分栏同步滚动      | 以「源码行号 → 预览块」映射做双向同步                              | 比按滚动比例同步更准，段落再长也不错位                                  |
| D6 | `.mdz` 读写引擎 | Tauri 后端使用官方 Rust 核心 `mdzip-core`，封装为 `MdzEngine` | 官方核心通过共享一致性 fixtures；封装后可替换、可 mock                   |
| D7 | 文件抽象        | `DocumentProvider`（LocalFile / MdzArchive）        | 让 `.md` 与 `.mdz` 在编辑器层面体验一致                          |
| D8 | 归档内资源加载     | Tauri 自定义协议 `flowmd-asset://` 按需取字节               | 不落盘解压，不暴露真实路径，缓存可控                                   |
| D9 | 交付节奏        | M0–M5 六个里程碑                                       | 先可用（M1）→ 再补齐 `.mdz`（M2）→ 对标 Typora 功能（M3–M4）→ 发布（M5） |



***

## 2. 技术选型与环境准备

### 2.1 技术栈总览



| 层           | 选型                                                                                | 说明                                    |
| ----------- | --------------------------------------------------------------------------------- | ------------------------------------- |
| 桌面壳         | **Tauri 2**（截至 2026-12 最新为 2.13）                                                  | Windows 上使用系统 WebView2 渲染界面，Rust 承载后端 |
| 前端框架        | React 19 + TypeScript + Vite                                                      | 组件化 UI，类型可自动生成                        |
| 编辑器         | **CodeMirror 6**（`@codemirror/lang-markdown`、`@lezer/markdown`）                   | 增量解析、虚拟滚动、装饰 API 成熟                   |
| Markdown 渲染 | **markdown-it 14** + 插件                                                           | 同步、快、插件生态全，token 自带源码行号 `map`         |
| 数学公式        | KaTeX                                                                             | 同步渲染、快，比 MathJax 更适合实时预览              |
| 图表          | Mermaid（按需异步加载）                                                                   | 流程图 / 时序图 / 甘特图等                      |
| 代码高亮        | 预览与导出用 Shiki；编辑器内用 Lezer `highlightStyle`                                         | 两边共享主题配色变量                            |
| HTML 净化     | DOMPurify                                                                         | 文档内嵌 HTML 的安全兜底                       |
| 前端状态        | Zustand                                                                           | 轻量，适合标签页 / 设置 / 会话状态                  |
| `.mdz` 核心   | Rust `mdzip-core`**&#x20;0.1.0**（Apache-2.0，实现规范 1.2.0，通过共享 fixtures）             | 官方实现；`@mdzip/core-js` 1.3.3 用于测试交叉校验  |
| 后端其他 crate  | `serde` / `serde_json`（`preserve_order`）、`encoding_rs`、`notify`、`zip`、`thiserror` | 序列化、编码探测、文件监听、补充 ZIP 能力、错误建模          |
| Tauri 插件    | `dialog`、`single-instance`、`window-state`、`opener`、`store`、`updater`（后期）          |                                       |
| 打包          | tauri-bundler：NSIS（exe）+ WiX（msi）                                                 | 同时注册 `.md` / `.mdz` 文件关联              |
| 测试          | Vitest、cargo test、tauri-driver + WebdriverIO、MDZip 共享 fixtures                    | 见 §8.4                                |

> 版本号在 M0 锁定时以 
>
> `Cargo.lock`
>
>  / 
>
> `pnpm-lock.yaml`
>
>  为准；表中大版本线是设计基线。

### 2.2 本机环境现状与需要你安装的东西

**已具备**（2026-12-22 实测）：Node v22.23.2、npm 10.9.8、Python 3.13.16、Git 2.56.1；`E:\Py_project\Flowmd` 目前为空目录。

**M0 开始前需要安装**：



| 项目                                       | 用途                                                   | 安装方式（管理员 PowerShell）                                                                      |
| ---------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Rust 工具链（rustup，选 MSVC 工具链）              | 编译 Tauri 后端与 `mdzip-core`；Tauri 2.13 要求 Rust ≥ 1.92  | `winget install --id Rustlang.Rustup`，装完执行 `rustup default stable-x86_64-pc-windows-msvc` |
| Visual Studio 2022 生成工具，勾选「使用 C++ 的桌面开发」 | 提供链接器 `link.exe` 与 Windows SDK，Tauri 在 Windows 上编译必需 | `winget install Microsoft.VisualStudio.2022.BuildTools`，在安装器里勾选「使用 C++ 的桌面开发」             |
| WebView2 Runtime                         | 界面渲染运行时（Win11 一般已内置）                                 | 先检查是否已存在；缺失时安装 Microsoft Edge WebView2 Evergreen 安装包                                      |
| pnpm（可选，推荐）                              | 前端依赖安装更快、磁盘占用更小                                      | `corepack enable pnpm`                                                                    |

> 注意：Rust 的 MSVC 工具链依赖 VS 生成工具；两者需一起装好。
>
> `target`
>
>  目录与 Build Tools 合计会占用数 GB 磁盘，建议项目放在非 OneDrive 同步目录（当前 
>
> `E:\Py_project\Flowmd`
>
>  合适）。

### 2.3 备选方案与取舍



| 备选                                | 放弃原因                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| Electron + CodeMirror/ProseMirror | 与 Typora 同体系、生态最全，但安装包 80–150MB、内存高；已确认选 Tauri                                                   |
| ProseMirror / Milkdown 做所见即所得     | 富文本模型回写 Markdown 会丢失非常规语法与格式（破坏 P2 无损往返），且与「源码 / 分栏共享同一文档」冲突                                     |
| Vditor（现成的 ir /wysiwyg/sv 三模式编辑器） | 三种模式开箱即用，但内核是 Lute（WASM），深度定制实时渲染、与 `.mdz` 虚拟文件系统集成受限于其扩展点；作为**备选**：若 M1 进度风险大，可先用 Vditor 验证产品形态 |
| 直接使用 `@mdzip/core-js` 在前端读写归档     | 需要整个归档字节跨 IPC、内存占用高、文件监听与原子写不如后端；但其 `openWorkspace` / `buildWorkspace` API 适合测试对照                |



***

## 3. 总体架构

### 3.1 分层图



```
┌────────────────────────── WebView2（React + TS 前端） ──────────────────────────┐
│  界面层  标题栏/标签页 · 侧边栏（文件树/大纲/资源）· 状态栏 · 设置 · 对话框        │
│  视图层  EditorView（CM6：实时渲染 / 源码）  │  PreviewView（分栏右侧 HTML 预览）  │
│  领域层  DocumentStore（标签页、会话） · DocumentProvider（Local / Mdz）         │
│  渲染层  markdown 管线：markdown-it 插件 → 锚点/KaTeX/Mermaid → DOMPurify        │
└──────────────▲─────────────────────────────────────────────┬──────────────────┘
      Tauri IPC（invoke 命令 / event 事件）           flowmd-asset:// 自定义协议
┌──────────────┴─────────────────────────────────────────────▼──────────────────┐
│                          Rust 后端（src-tauri）                                  │
│  commands/fs.rs   commands/mdz.rs   mdz/session.rs   protocol.rs   watcher.rs  │
│  mdzip-core（官方 MDZip 核心） · zip · notify · encoding_rs · serde_json         │
└────────────────────────────────────────────────────────────────────────────────┘
                   本地文件系统：*.md / *.markdown / *.mdz / 文件夹
```

**数据流（一次编辑，以分栏模式为例）**：



1. 用户在左侧 CM6 输入 → CM6 内部事务更新文本（不经过 React 重渲染）；

2. 变更防抖（约 100ms）后，从编辑器状态取全文交给渲染管线；

3. 渲染管线解析相对链接（本地文件直接拼 `asset` URL；`.mdz` 先批量调用后端解析）→ markdown-it 生成带 `data-src-line` 的 HTML → 净化 → 更新右侧预览 Shadow DOM；

4. 保存时：从编辑器取全文 → 交给 `DocumentProvider.writeText` → 本地文件走原子写；`.mdz` 走后端归档会话更新；

5. 后端不直接改界面；需要通知前端的事件（外部文件变化、归档被外部修改）用 Tauri event 推送。

### 3.2 前端目录规划



```
src/
├─ app/            应用外壳：入口、主题、快捷键注册、设置初始化
├─ components/     TitleBar、TabBar、Sidebar、Outline、AssetPanel、StatusBar、Dialog、Settings
├─ editor/         CM6 装配、livePreview/（装饰插件）、split/（分栏 + 同步滚动）、commands/
├─ render/         markdown-it 实例与插件、锚点、katex、mermaid、sanitize、renderMarkdown()
├─ document/       DocumentProvider 接口、LocalFileProvider、MdzProvider、DocumentStore
├─ mdz/            归档会话前端模型、错误码与文案、链接解析调用封装
├─ themes/         主题 CSS 变量与内置主题
├─ i18n/           zh-CN（默认）/ en
└─ styles/         基础样式、布局、打印样式
```

### 3.3 Rust 后端模块与命令



| 模块                | 职责                                                     | 主要命令（IPC）                                                                                                                                         |
| ----------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commands/fs.rs`  | 本地文本读写、目录列举、文件元信息                                      | `fs_read_text`（返回文本 / 编码 / 换行 / BOM）、`fs_write_text_atomic`、`fs_stat`、`fs_list_dir`                                                               |
| `commands/mdz.rs` | `.mdz` 打开、读取条目、解析链接、保存、创建                              | `mdz_open`、`mdz_read_entry_meta`、`mdz_resolve_links`、`mdz_save`、`mdz_create`、`mdz_pack_markdown`、`mdz_add_asset`、`mdz_remove_entries`、`mdz_close` |
| `mdz/session.rs`  | 归档会话表：`archive_id → Mutex<MdzSession>`，保存原始字节、脏集合、基线指纹 | 被上面命令内部调用                                                                                                                                         |
| `protocol.rs`     | 自定义 URI 协议 `flowmd-asset://`，只服务已登记会话的条目               | —                                                                                                                                                 |
| `watcher.rs`      | `notify` 监听已打开文件 / 文件夹，去抖后发 `fs:changed` 事件            | 事件 `fs:changed`                                                                                                                                   |
| `mod engine`      | `MdzEngine` trait 与 `mdzip-core` 适配                    | —                                                                                                                                                 |

**统一错误模型**：所有命令返回 `Result<T, AppError>`，`AppError { code, message, detail? }`。文件类错误用 `EWRITE_FAILED` 等自有码；`.mdz` 类错误码直接沿用 MDZip 规范 §16.5 的 `ERR_*`（如 `ERR_ENTRYPOINT_MISSING`），前端按码给文案与可选项（见 MDZIP.md §4.3）。

**IPC 类型**：Rust 侧用 `specta`/`tauri-specta` 生成 `src/bindings.ts`，避免前后端字段漂移。

### 3.4 权限与安全边界



* 不启用 `tauri-plugin-fs` 的全局文件系统权限；前端只能通过命令层操作**用户已授权**的路径（打开的文件、其所在目录、打开的文件夹、已登记的归档会话）；

* CSP 严格：禁止远程脚本，`img-src` 仅允许 `'self'`、`flowmd-asset:`、受控的本地资源协议、`data:`、`blob:`；外部图片 URL 仅在用户显式允许后放行；

* `flowmd-asset://` 只接受 `archiveId` + 归档内条目路径，不接触宿主机路径，杜绝路径穿越。



***

## 4. 文档模型与统一文件抽象

### 4.1 文档标识



```
type DocUri =
  | { kind: 'local'; path: string }                       // 例：E:/notes/a.md
  | { kind: 'mdz'; archive: string; entry: string };      // 例：E:/notes/doc.mdz!index.md

// 展示/日志用字符串形式：
//   local: file:///E:/notes/a.md
//   mdz:   mdz:///E:/notes/doc.mdz!/index.md
```

`.mdz` 内文档的标识遵循规范 §9.5 的建议：**归档宿主路径 + 条目路径**，便于将来做链接图 / 反向链接时保持全局唯一。

### 4.2 DocumentProvider 接口



```
interface DocumentProvider {
  readonly kind: 'local' | 'mdz';
  readText(uri: DocUri): Promise<{ text: string; encoding: string; eol: 'lf' | 'crlf' | 'mixed' }>;
  writeText(uri: DocUri, text: string, opts: { eol?: 'preserve' | 'lf' }): Promise<WriteResult>;
  resolveAsset(uri: DocUri, dest: string, use: 'image' | 'link'): Promise<AssetResolution>;
  stat(uri: DocUri): Promise<{ size: number; mtimeMs: number; fingerprint: string }>;
  listDocuments?(container: DocUri): Promise<DocSummary[]>;   // mdz project 模式 / 文件夹
  close?(uri: DocUri): Promise<void>;
}
```

两种实现共用同一套编辑器、渲染管线和标签页逻辑，差异只体现在「读、写、资源解析、容器列举」四个动作上。

### 4.3 本地 `.md` 读写



| 项      | 设计                                                                                               |
| ------ | ------------------------------------------------------------------------------------------------ |
| 编码     | 默认 UTF-8（识别 BOM）。遇到非法 UTF-8 时用 `encoding_rs` 检测，提示「该文件可能是 GB18030/GBK 编码」，用户确认后按该编码读取，并在保存时沿用原编码 |
| 换行     | 检测 LF / CRLF / 混合；保存时默认**保持原样**（用户显式改换行设置除外）                                                     |
| 原子写    | 写同目录临时文件 → `fsync` → 原子替换目标文件（Windows 用替换语义的重命名）；失败时清理临时文件，内存中的脏状态保留                             |
| 外部修改冲突 | 打开 / 保存时比对 `mtime + size + 内容哈希`；若磁盘文件已被其他程序修改且当前有未保存修改，弹出三选一：保留我的修改并覆盖 / 加载磁盘版本 / 另存为           |
| 图片等资源  | `.md` 中的相对路径相对于文件所在目录解析；本地图片通过受控资源协议加载（仅限已打开文件所在目录及其子目录），不存在的路径按断链样式显示，不替换目标                     |

### 4.4 标签页与会话



```
interface TabState {
  id: string;
  uri: DocUri;
  viewMode: 'live' | 'source' | 'split';   // 可覆盖全局默认
  dirty: boolean;
  cursor: { line: number; col: number };
  scroll: { editorTop: number; previewTop: number };
  recover?: { snapshotId: string; at: number }; // 崩溃恢复信息
}
```



* 标签页可拖拽排序、中键关闭、`Ctrl+Tab` 切换；关闭脏标签前确认；

* 启动时恢复上次会话（标签页、光标、滚动）；会话文件与设置存 `%APPDATA%\Flowmd\`；

* **崩溃恢复**：编辑停顿约 2 秒或每 10 秒写一次恢复快照到 `%LOCALAPPDATA%\Flowmd\recovery\`（只存文本与元信息，不存归档副本；`.mdz` 摘要在下次启动时提醒恢复）；正常保存后删除对应快照。恢复快照永远不写进用户文档或归档内。



***

## 5. 编辑器内核设计（三种视图）

### 5.1 为什么三模式共用 CodeMirror 6



| 方案                   | 无损往返              | 三模式共享撤销栈 / 选区          | 实时渲染可控性 | 结论     |
| -------------------- | ----------------- | ---------------------- | ------- | ------ |
| CM6 自研 Live Preview  | ✅ 文本即源码           | ✅ 同一 `EditorState` 换扩展 | ✅ 完全可控  | **采用** |
| ProseMirror/Milkdown | ❌ 需 schema 往返，易丢格 | 需双模型同步                 | ✅       | 不采用    |
| 双引擎（WYSIWYG + 源码分开）  | 依赖 WYSIWYG 序列化    | ❌ 切换时状态重置              | 中       | 不采用    |

三种视图定义：



| 视图           | 左侧                            | 右侧         | 说明              |
| ------------ | ----------------------------- | ---------- | --------------- |
| **实时渲染**（默认） | 编辑器：块级元素已渲染样式，标记按光标邻近显隐       | —          | 对标 Typora 默认体验  |
| **源码**       | 编辑器：等宽字体 + Markdown 语法高亮 + 行号 | —          | 对标 Typora 源代码模式 |
| **分栏**（新增）   | 编辑器：默认源码高亮，可在设置中改为实时渲染样式      | 实时 HTML 预览 | Flowmd 增强       |

切换视图 = 在同一 `EditorView` 上 reconfigure 扩展 + 开关预览面板，**文档文本、撤销历史、光标选区、滚动锚点全部保留**。

### 5.2 实时渲染模式（Live Preview）实现要点

基于 CM6 的 `ViewPlugin` + `Decoration`（`replace`/`mark`/`widget`），只处理可视区域：

**块级**



| 语法               | 渲染方式                                                                    |
| ---------------- | ----------------------------------------------------------------------- |
| 标题 `#`\~`######` | 按级别缩放字号 / 字重，隐藏 `#` 标记（光标进入该行显示）                                        |
| 引用块              | 左侧竖线 + 缩进样式                                                             |
| 无序 / 有序 / 任务列表   | 渲染项目符号 / 编号 / 可点击复选框；保持源码缩进编辑                                           |
| 围栏代码块            | 圆角背景 + 语言标签 + Lezer 语法高亮（不与预览的 Shiki 强求逐色一致，共享主题变量）                     |
| 水平线 `---`        | 渲染为 `<hr>` widget                                                       |
| 图片 `![alt](src)` | 直接渲染图片 widget（带 alt 提示、加载失败占位、宽度约束）；`.mdz` 内图片走归档解析                     |
| 表格               | **光标不在表格内**：渲染为只读 HTML 表格 widget；**光标进入**：退回等宽源码编辑，并在上方浮出表格工具条（增删行列、对齐） |
| 数学块 `$$...$$`    | KaTeX 渲染 widget，光标进入显示源码                                                |
| Mermaid 代码块      | 异步渲染为 SVG widget（带「渲染中 / 语法错误」占位）；光标进入显示源码                              |
| HTML 块           | 经 DOMPurify 净化后渲染预览；光标进入显示源码                                            |
| 脚注定义、引用定义        | 折叠为淡色小字或隐藏                                                              |

**行内**：`**粗体**`、`*斜体*`、`~~删除线~~`、`` `代码` ``、`==高亮==` 使用样式标记并在光标移开后隐藏标记符；链接 `[文字](url)` 只显示文字（光标进入显示完整语法，`Ctrl+Click` 打开）；行内数学 `$...$` 用 KaTeX；行内图片、脚注引用直接渲染。

**关键工程细节**



1. **光标揭示原文**：选区与语法节点范围相交时移除隐藏装饰；

2. **中文输入法（IME）保护**：`view.composing` 为真或 `compositionstart` 后暂停重建装饰与 widget，`compositionend` 后再刷新，避免候选窗被重排打断（用微软拼音 + 搜狗做人工回归）；

3. **复制**：选中内容复制时同时写入 `text/plain`（Markdown 源码）与 `text/html`（渲染结果），粘贴进 Word / 邮件仍保留格式；

4. **粘贴**：剪贴板含图片 → 插入图片（本地 `.md` 存到同目录 / 用户设定目录，`.mdz` 新增条目，见 MDZIP.md §8）；含富文本 HTML → 用 turndown 转 Markdown；纯文本含 URL 选中文字时生成链接；

5. **列表续行**：回车自动续列表、`Tab/Shift+Tab` 缩进 / 反缩进、任务列表回车自动加 `- [ ] `；

6. **性能**：装饰只在文档变化或视口变化时重建；widget 按 `(源文本, 主题, 资源版本)` 缓存；Mermaid 渲染防抖且可取消。

### 5.3 源码模式

CM6 + `markdown()` 语言 + 语法高亮 + 行号 + 代码折叠（按标题 / 代码块折叠，可后置）。无装饰性替换，作为一切复杂语法的「逃生通道」。

### 5.4 分栏模式

**布局**：左侧编辑器、右侧预览、中间可拖动分隔条（默认 1:1，记住每标签比例）；窗口宽度小于约 960px 时可自动收起预览（可设置）。预览面板使用 Shadow DOM 承载，隔离编辑器样式与主题样式（不用 iframe，便于主文档统一做事件代理、滚动同步与打印）。

**右侧渲染管线**（与导出共用）：



```
源文本
  → markdown-it 解析（html: true，保留 token.map 行号范围）
  → 链接/图片解析（本地 或 归档解析器，改写 src/href、打上解析状态）
  → 插件结果（锚点 id、KaTeX HTML、Mermaid 占位、代码高亮）
  → DOMPurify 净化（去 script/iframe/on*/javascript: 等）
  → 注入预览容器：顶层块元素写 data-src-line / data-src-line-end
  → 后处理：Mermaid 渲染为 SVG、图片加载失败占位、断链样式
```

**渲染时机**：输入防抖 100ms（尾触发）+ 失焦 / 保存时立即；若上次渲染超过 300ms 在状态栏显示「渲染中…」。

**双向同步滚动算法**



1. 渲染时为每个顶层块记录 `[srcStart, srcEnd]`（来自 token.map）；

2. **编辑器 → 预览**（`requestAnimationFrame` 节流）：取编辑器视口顶部对应的源码行 `L = view.lineBlockAtHeight(scrollTop).from + 1`；在预览块索引中二分查找满足 `srcStart ≤ L` 的最后一个块 `B`；按块内比例 `frac = (L - B.start) / max(1, B.end - B.start)` 计算目标 `preview.scrollTop = B.offsetTop + frac * B.height - 顶部留白`；

3. **预览 → 编辑器**（反向）：取预览视口顶部所在块 `B` 及块内比例，折算源行 `L`，把编辑器滚动到该行顶部（不抢焦点）；

4. **防回环**：维护 `syncSource: 'editor' | 'preview'` 锁，由用户实际操作的一侧写入，另一侧程序化滚动产生的事件在锁窗口内忽略，停止 80ms 后解锁；

5. **找不到行号映射的块**（如部分 HTML 块）：退化为按滚动比例换算；

6. **重渲染后的位置锚定**：重新渲染前记录预览顶部对应的源行，渲染后滚回该行对应块，避免打字时预览跳动。

**点击联动**：单击预览中的块 → 编辑器滚动到对应源行并把光标放到行首（可在设置关闭）；编辑器光标移动 → 预览中对应块短暂高亮。

**大文档降级策略**



| 规模                 | 策略                                                                        |
| ------------------ | ------------------------------------------------------------------------- |
| < 300KB 且 < 8000 行 | 全量重渲染（常规路径）                                                               |
| 300KB–2MB          | 增量模式：仅重新解析并替换与变更行范围相交的顶层块，其余块保留 DOM                                       |
| > 2MB              | 提示「文档较大，分栏预览可能卡顿」，建议切到实时渲染或源码；预览只渲染视口前后缓冲块（`content-visibility: auto` 兜底） |

### 5.5 渲染管线与插件清单



| 能力                  | 插件 / 实现                                                                            |
| ------------------- | ---------------------------------------------------------------------------------- |
| GFM 表格、删除线、自动链接     | markdown-it 内置（`linkify`）                                                          |
| 任务列表                | `markdown-it-task-lists`                                                           |
| 脚注                  | `markdown-it-footnote`                                                             |
| 数学                  | `@iktakahiro/markdown-it-katex`（或等价实现），交给 KaTeX                                    |
| 标题锚点                | `markdown-it-anchor` + github-slugger 风格（保留中文，空格转 `-`，英文小写）—— 这也是 `.mdz` 片段链接的锚点规则 |
| `[toc]` 目录          | `markdown-it-table-of-contents`                                                    |
| Front matter        | `markdown-it-front-matter`：解析但不渲染为正文，可选显示为顶部元信息卡片                                  |
| 标记高亮 `==`、上下标、缩写、容器 | 对应 markdown-it 插件（按需启用）                                                            |
| Emoji               | `markdown-it-emoji`（可选）                                                            |
| 代码高亮                | 自定义 `highlight` 回调调用 Shiki（预览异步预取主题；导出同步）                                          |
| 链接 / 图片改写           | 自研规则：遍历 inline token 的 `image`/`link_open`，调用资源解析                                  |

**统一入口**：



```
renderMarkdown(text: string, ctx: RenderContext): {
  html: string;                 // 已净化、带 data-src-line
  headings: Heading[];          // 大纲数据
  links: ResolvedLink[];        // 供点击代理与导出重写
  images: ResolvedImage[];
}
```

预览、实时渲染中的块级 widget（表格、数学、Mermaid）、大纲、导出全部复用该入口，保证「编辑器里看到什么，导出就是什么」。

### 5.6 快捷键设计（默认，可在设置中修改）



| 快捷键                                                        | 功能                               |
| ---------------------------------------------------------- | -------------------------------- |
| `Ctrl+/`                                                   | 实时渲染 ↔ 源码 切换（沿用 Typora 的源代码模式键位） |
| `Ctrl+\`                                                   | 开启 / 关闭分栏预览                      |
| `Ctrl+N` / `Ctrl+O` / `Ctrl+S` / `Ctrl+Shift+S` / `Ctrl+W` | 新建 / 打开 / 保存 / 另存为 / 关闭标签        |
| `Ctrl+Tab` / `Ctrl+Shift+Tab`                              | 切换标签                             |
| `Ctrl+B` / `Ctrl+I` / `Ctrl+K`                             | 粗体 / 斜体 / 链接                     |
| `Ctrl+F` / `Ctrl+H`                                        | 查找 / 替换（编辑器内 CM6 搜索；焦点在预览时只搜索预览） |
| `Ctrl+Shift+K` / `Ctrl+Shift+M`                            | 插入代码块 / 数学块                      |
| `Ctrl+T`                                                   | 插入表格（打开表格工具条）                    |
| `Ctrl+Z` / `Ctrl+Y`                                        | 撤销 / 重做（三视图共享历史）                 |



***

## 6. `.mdz` 支持设计（摘要）

完整规范映射、打开 / 保存算法、错误码与测试计划见 [MDZIP.md](./MDZIP.md)，这里只列结论：



1. `.mdz` 是标准 ZIP 改后缀（MIME `application/vnd.mdzip+zip`，不加密），内含 UTF-8 Markdown 与资源，`manifest.json` 记录 `spec.version` 与 `entryPoint`；

2. Flowmd 同时做 **一致性生产方**（创建与修改，始终写 manifest）与 **全功能消费方**（同时支持 `document` 与 `project` 两种模式），目标规范版本 **1.2.2**；

3. 打开时**不落盘解压**：入口点按规范 §5.5 算法发现，资源按 §9.3 规则解析后经 `flowmd-asset://` 读取；入口歧义、入口缺失、未知模式等**绝不静默回退**，一律给出明确错误与显式恢复选项；

4. 保存时**未修改的条目字节级保留**，manifest 未知字段全部保留，仅对修改过的 Markdown 与 manifest 写 LF；

5. 安全上拒绝越界 / 重复 / 冲突路径、不跟随符号链接、限制解压规模、不执行文档内脚本、归档内 CSS 不自动应用、外部资源默认不自动加载。



***

## 7. 界面与交互设计

### 7.1 主窗口布局



```
┌ ● Flowmd │ [方案.md ●] [报告.mdz] [+] ───────────────── [实时│源码│分栏] [⚙] [—][□][×] ┐
├────────────┬──────────────────────────────────┬─────────────────────────────────────┤
│ 侧边栏      │  编辑区                           │  预览区（分栏模式时出现）             │
│ ▸ 文件树    │  （实时渲染 或 源码）              │  （渲染结果，Shadow DOM）             │
│ ▸ 大纲      │                                  │                                     │
│ ▸ 资源(仅mdz)│                                 │                                     │
├────────────┴──────────────────────────────────┴─────────────────────────────────────┤
│ Ln 12, Col 3 │ UTF-8 · LF │ 1,204 字 │ [mdz · document · 入口 index.md] │ 已保存      │
└──────────────────────────────────────────────────────────────────────────────────────┘
```



* 标题栏自绘（Tauri 无边框窗口），集成标签页和窗口按钮；

* 三种视图切换按钮放在标题栏右侧（分段控件），状态在设置里记住每个文档的覆盖值；

* `.mdz` 文档在标签标题前显示归档图标；`project` 模式下侧边栏默认展开归档目录树；`document` 模式侧边栏显示「文档内 Markdown 文件列表」；

* **资源面板**：列出归档全部条目（路径、大小、类型、是否被引用）；无法预览的类型标注「原样保留」；提供「插入图片」「另存资源到磁盘」「清理未引用资源（显式确认）」。

### 7.2 关键交互



| 场景                   | 交互                                                           |
| -------------------- | ------------------------------------------------------------ |
| 打开 `.mdz` 出现可恢复错误    | 对话框显示错误码、原因、可选动作（见 MDZIP.md §4.3）；恢复打开后状态栏常驻「已恢复打开・非一致性状态」徽标 |
| 真正的 `.mdz` 内容含多个候选入口 | 弹出 Markdown 文件选择列表（不自动任选）                                    |
| 点击预览中的归档内链接          | 归档内 Markdown 链接：当前标签打开或新标签打开（设置项，默认新标签）；资源链接：交给系统默认程序或内置预览   |
| 点击外部链接               | 默认弹确认框显示完整 URL；设置项「不再询问」                                     |
| 另存为 `.mdz`           | 菜单「文件 → 打包为 .mdz…」：扫描当前 Markdown 引用的本地资源，预览将打入的文件清单，确认后生成    |
| 从文件夹新建 `.mdz`        | 菜单「文件 → 从文件夹创建 .mdz…」：选择文件夹与模式（document /project），预览清单后创建    |

### 7.3 设置项清单（按分组）



| 分组       | 设置项                                                                                                  |
| -------- | ---------------------------------------------------------------------------------------------------- |
| 编辑器      | 默认视图（实时渲染 / 源码 / 分栏）；分栏左侧是否用实时渲染样式；字号、行高、字体、最大宽度；显示行号；自动换行；缩进宽度；自动保存间隔                               |
| Markdown | GFM 开关、数学、Mermaid、脚注、`[toc]`、Emoji、智能标点；表格工具条开关                                                      |
| 预览       | 预览主题；同步滚动开关；预览点击跳转源码开关；外部图片加载（默认关）；外部链接点击确认（默认开）                                                     |
| `.mdz`   | 创建时写入 README.md（默认开）；修改 Markdown 时保留原换行符（默认关，即写 LF）；新建归档的资源目录名（默认 `images/`）；入口文件命名策略（默认 `index.md`） |
| 文件与恢复    | 启动恢复上次会话；恢复快照开关；文件编码回退（默认询问）                                                                         |
| 外观与语言    | 界面主题（跟随系统 / 浅色 / 深色）、界面语言（简体中文 / English）                                                            |
| 高级       | 打开配置文件目录、清除缓存、导出 / 导入设置                                                                              |

### 7.4 主题系统



* 所有颜色 / 字体 / 间距以 CSS 变量（design token）定义：`--fm-bg`, `--fm-fg`, `--fm-accent`, `--fm-code-bg`, `--fm-quote-border`, `--fm-font-prose`, `--fm-font-mono`, `--fm-content-width` 等；

* 编辑器（CM6 主题）、预览 Shadow DOM、导出 HTML / 打印样式共用同一套 token；

* 内置 4 套原创主题（浅色 2 + 深色 2）；用户主题放在 `%APPDATA%\Flowmd\themes\<name>\theme.css`，在设置中切换；

* 导出 HTML 时把当前主题 CSS 内联进文件，保证离线打开外观一致。



***

## 8. 功能对标矩阵、里程碑与测试

### 8.1 Typora 功能对标矩阵



| 能力                                            | 阶段      | 说明                                              |
| --------------------------------------------- | ------- | ----------------------------------------------- |
| 打开 / 新建 / 保存 `.md`、编码与换行保留、原子写                | M1      | 基础                                              |
| 实时渲染（标题 / 强调 / 列表 / 引用 / 代码块 / 链接 / 图片 / 分隔线） | M1      | CM6 Live Preview 第一批                            |
| 源码模式 + 语法高亮                                   | M1      |                                                 |
| **分栏模式 + 同步滚动 + 点击联动**                        | M1      | Flowmd 增强                                       |
| 多标签页、最近文件、会话恢复                                | M1      |                                                 |
| 文件关联（双击 `.md` 打开）、单实例                         | M1      | NSIS/WiX `fileAssociations` + `single-instance` |
| 查找替换                                          | M1（编辑器） | 预览内查找 M3                                        |
| `.mdz`**&#x20;打开 / 校验 / 恢复 / 保存 / 创建**        | M2      | 见 MDZIP.md                                      |
| `.mdz` project 模式目录树、归档内链接跳转、资源面板             | M2      |                                                 |
| 表格（所见即所得 ↔ 源码切换 + 工具条）                        | M3      | 对标 Typora 表格编辑                                  |
| 数学公式（KaTeX）、Mermaid                           | M3      |                                                 |
| 任务列表、脚注、Front matter、`[toc]`、删除线、高亮           | M3      |                                                 |
| 图片粘贴 / 拖拽 / 缩放、富文本粘贴转 Markdown、复制为富文本         | M3      | `.mdz` 内粘贴图片入归档                                 |
| 大纲侧边栏、字数统计                                    | M3      |                                                 |
| 焦点模式、打字机模式                                    | M3      |                                                 |
| 主题切换、自定义主题、设置面板、中英文界面                         | M3      |                                                 |
| 自动保存、崩溃恢复                                     | M3      |                                                 |
| 导出 HTML（单文件内联资源）、PDF（打印）                      | M4      | `.mdz` 导出时资源转 data URI                          |
| 导出 Word/LaTeX 等（调用 Pandoc，可选依赖）               | M4      | 检测本机 Pandoc，缺失时提示安装                             |
| 文件夹工作区 + 文件树 + 外部变更监听                         | M4      |                                                 |
| `.mdz` 外链（`../` 出归档、链接入归档，可选能力）               | M4      | 受信任边界限制，见 MDZIP.md §6.4                         |
| 安装包（NSIS/MSI）、自动更新、便携版                        | M5      |                                                 |
| 拼写检查、字数目标、命令面板等衍生功能                           | 之后按需    | 非对标必需                                           |

### 8.2 里程碑（单人全职粗估，仅供排期参考）



| 里程碑                            | 内容                                                                                                                                     | 出口标准（验收）                                               | 估时      |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------- |
| **M0 环境与验证**                   | 装 Rust/Build Tools；`pnpm create tauri-app` 起空壳；跑通 WebView2 自定义协议；对 `mdzip-core` 做 API 验证（spike 清单见 MDZIP.md §3.2）；跑通 MDZip 共享 fixtures | 空壳窗口可启动；spike 结论落档；fixtures 在 Rust 测试中可执行              | 0.5–1 周 |
| **M1 编辑器核心 + 分栏**              | `.md` 读写、CM6 三视图、同步滚动、标签页、会话、文件关联                                                                                                      | 能打开 1MB 的 `.md` 流畅编辑；分栏同步滚动无明显错位；关闭重开恢复现场；双击 `.md` 可打开 | 2–3 周   |
| **M2&#x20;**`.mdz`**&#x20;支持** | 打开 / 校验 / 恢复、project 模式、资源协议、保存语义、创建 / 打包、资源面板                                                                                         | MDZIP.md §11 的 fixtures、往返、场景矩阵全部通过；手工用第三方工具验证互操作      | 2 周     |
| **M3 Typora 功能补齐**             | 表格、KaTeX、Mermaid、任务列表 / 脚注 / Front matter、图片粘贴、大纲、焦点 / 打字机、主题、设置、自动保存 / 恢复、i18n                                                        | 8.1 表中 M3 各项可用；IME 人工回归通过                              | 3–4 周   |
| **M4 导出与工作区**                  | HTML/PDF 导出、Pandoc 可选、文件夹工作区 + 监听、`.mdz` 外链                                                                                            | 导出 HTML 离线查看与预览一致；`.md` 目录可当工作区使用                      | 2–3 周   |
| **M5 打包发布**                    | 安装包、文件关联、自动更新、性能与稳定性打磨                                                                                                                 | 干净 Windows 11 机器安装即用；冷启动与常见操作达到 §8.3 指标                | 1–2 周   |

合计约 **11–15 周**（不含需求大改）。每个里程碑结束做一次可运行演示，确认后再进入下一阶段。

### 8.3 性能与体验指标（目标值）



| 指标                       | 目标                        |
| ------------------------ | ------------------------- |
| 冷启动到可交互                  | ≤ 1.5s                    |
| 打开 1MB `.md`             | ≤ 1s                      |
| 实时渲染键入延迟                 | 常规文档无可感知卡顿（输入事件处理 ≤ 16ms） |
| 分栏预览更新（100KB 文档）         | ≤ 100ms                   |
| 打开 20MB / 50 个条目的 `.mdz` | ≤ 2s（不解压全部资源，按需读取）        |
| 安装包体积                    | ≤ 15MB（不含可选组件）            |
| 空闲内存                     | 单文档 ≤ 150MB               |

### 8.4 测试与质量策略



| 层次      | 工具                             | 覆盖内容                                                         |
| ------- | ------------------------------ | ------------------------------------------------------------ |
| 前端单元    | Vitest                         | 渲染管线（golden HTML 快照）、锚点、同步滚动行号映射纯函数、链接改写                     |
| Rust 单元 | `cargo test`                   | 本地文件原子写 / 编码探测、归档会话（增删改、字节保留、manifest 合并）、链接解析边界用例           |
| 一致性     | MDZip 共享 fixtures（固定到规范发布 tag） | 消费方错误 / 警告码、往返属性（打开→无修改保存→重开，条目集合 / 字节 / 入口点 /manifest 语义不变） |
| 交叉校验    | `@mdzip/core-js`（Node 脚本）      | 同一归档在 Rust 核心与 JS 核心的结论一致                                    |
| 端到端     | tauri-driver + WebdriverIO     | 打开 / 编辑 / 切换视图 / 保存 `.md` 与 `.mdz`、恢复对话框、文件关联参数              |
| 人工回归    | 清单                             | 微软拼音 / 搜狗输入法、高分屏缩放、深浅主题、大文档、损坏归档样例                           |



***

## 9. 风险与对策



| #   | 风险                                                                | 影响             | 对策                                                                                                                      |
| --- | ----------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| R1  | `mdzip-core` Rust 版仅 0.1.0、发布时间短（2026-10），API 可能不覆盖「逐条目读取 / 增量更新」 | M2 返工          | M0 先做 spike（MDZIP.md §3.2）；以 `MdzEngine` trait 隔离；缺失能力用 `zip` crate 补齐；用共享 fixtures + JS 核心交叉校验；`@mdzip/core-js` 作为备选后端 |
| R2  | 所见即所得表格编辑复杂（对标 Typora 的难点）                                        | M3 延期          | 采用「光标外渲染、光标内源码 + 工具条」的稳妥方案；表格单独排期，不阻塞 M1/M2                                                                             |
| R3  | Live Preview 装饰与中文输入法打架                                           | 中文用户核心体验受损     | 组合输入期间冻结装饰重建；输入法专项回归清单；必要时把光标所在段落整体回退为源码显示                                                                              |
| R4  | 同步滚动抖动、错位                                                         | 分栏模式卖点受损       | 行号映射 + 防回环锁 + 重渲染后位置锚定；无行号块退化为比例；写纯函数单测覆盖边界                                                                             |
| R5  | 大文档渲染卡顿                                                           | 可用性            | 见 §5.4 三级降级；`content-visibility: auto`；性能预算纳入 CI 基准                                                                     |
| R6  | 归档保存破坏无损语义（丢未知字段、改未改条目）                                           | 违反 P2 与规范 MUST | 会话层原样保留条目字节；manifest 用保序 `Value` 深度合并；往返属性测试覆盖「连续保存两次」（规范 §16.4 提醒：一次保存正常可能掩盖第二次丢数据）                                    |
| R7  | MDZip 规范仍在演进（1.2.2 刚发布）                                           | 兼容性问题          | 严格按 1.x 版本协商：主版本高拒绝、次 / 修订忽略未知；spec.version 跟随即核心常量；不手改 manifest 结构                                                     |
| R8  | WebView2 打印 / 另存 PDF 的定制能力有限                                      | M4 导出          | 先用 `webview.print()` + 打印 CSS；需要静默批量导出时评估 WebView2 `PrintToPdf` 接口（M0/M4 验证）                                            |
| R9  | 自定义协议在 Windows 上的 URL 形态与 CSP 细节                                  | 资源加载失败         | M0 空壳阶段验证 `flowmd-asset://` 在 WebView2 下的实际 URL 形式与 CSP 配置                                                              |
| R10 | 范围膨胀（对标 Typora 功能很多）                                              | 迟迟不可用          | 严格按里程碑推进；M1 结束即具备日常写作能力；衍生功能不进主线                                                                                        |
| R11 | 与 Typora 的边界（商标 / 资源）                                             | 法律风险           | 不复制 Typora 代码、主题、图标；README 与关于页明确「与 Typora 无关联」                                                                         |



***

## 10. 待确认事项（不阻塞 M0）

以下是我按合理默认做的假设，如有不同意见请指出：



1. **产品标识**：应用名 `Flowmd`，Windows 应用标识 `com.flowmd.app`，配置目录 `%APPDATA%\Flowmd\`；

2. **界面语言**：默认简体中文，预留英文；

3. **文件夹工作区**排在 M4（M1–M3 单文件 + 标签页即可日常使用）；

4. `.mdz`**&#x20;外链能力**（规范 §9.4/§9.5，可选）首版按「未解析」处理，M4 再评估开启；

5. **是否开源 / 许可证**：影响 README、关于页与第三方依赖声明（所用核心库均为 Apache-2.0，可闭源分发）；

6. **是否需要便携版**（zip 免安装）与自动更新：M5 再定。



***

## 11. M4.1 导出套件（实现记录）

> 本节为 M4.1 实现后的补充记录，用于说明与初始设计基线的差异，不改变 §1–§10 的里程碑与范围基线。

**范围**：单文件自包含 HTML 导出、打印 / PDF（用户确认采用「打印 CSS + 系统打印对话框」方案）、可选 Pandoc 导出 Word (`.docx`) / LaTeX (`.tex`)。文件夹工作区、外部变更监听与 `.mdz` 外链留待后续（M4.2+）。

**关键决策**：

- **同一条渲染管线**：把 App 原有的渲染上下文构建抽到 `src/lib/renderCtx.ts`，预览与导出共用 `renderMarkdown` + DOMPurify；导出前为图片与链接附加 `data-flowmd-*` 提示属性（`markdown.ts`），DOMPurify 放行这些 `data-*` 属性但不放开 `style`，导出结束统一清理。
- **独立水合**：`rich.ts` 新增 `hydrateRichForExport(root, isDark)`，复用 KaTeX 同步渲染与 Mermaid API（临时节点 id `flowmd-export-mermaid-N`），不读写预览缓存，也不依赖预览 DOM；Mermaid 主题跟随当前浅色 / 深色外观。
- **资源与链接**：Rust `export_ops.rs` 提供纯 Rust Base64（不新增 crate）、MIME 探测（≤64MB 普通文件）、`fs_read_base64`；`mdz_ops.rs` 新增 `mdz_read_base64(archive_id, entry)` 复用归档会话读取归档图片。前端 `export.ts` 按当前文档来源选择解析器，图片一律转 `data:` URI；外部链接加 `target="_blank" rel="noopener noreferrer"`；本地 `.md` 链接经 `exportPath.ts::relativeFileHref` 按导出位置改写为相对路径（同盘相对、异盘回退 `file:///`）；`.mdz` 归档内链与坏链去 `href` 并加提示样式。
- **单文件 HTML**：`buildExportHtml` 收集 `document.styleSheets` 全部 CSS（`@font-face` 仅保留 woff2，相对字体 URL 解析后转 Blob → data URI），拼接独立导出页样式（`EXPORT_STANDALONE_CSS`）与当前主题 / 强调色 / 排版变量，输出完全静态、无 JS 的 `<!doctype html>` 文档。有 warning 时通过确认弹窗列出摘要。
- **打印 / PDF**：不做应用内 PDF 生成，走 WebView2 系统打印预览 / 打印对话框。每次打印前用 `buildPrintFragment` 生成已内联资源与已水合的片段，写入屏幕隐藏的 `#flowmd-print-root`；`@media print` 隐藏 `#root` 只显示打印根，固定 A4（16mm / 14mm 边距）、正文 11pt / 1.75 行高，并给标题、代码块、引用、表格、Front matter、公式、图表、图片设置 `break-*` 保护。打印根在预览期间保持挂载（WebView2 会在预览生成时提前触发 `afterprint`，清理会导致预览空白），每次打印前重建；`window.print()` 前等待图片 `decode()` 与两帧 `requestAnimationFrame`。
- **Pandoc（可选）**：`pandoc_status` 检测 `pandoc --version` 并补充探测 Windows 常见安装目录；`pandoc_export` 只接受 `docx` / `tex`，Markdown 走 stdin、`-f markdown -t …`，源目录作为 cwd 与 `--resource-path`，先写同目录临时文件再原子改名，失败返回 `ERR_PANDOC_EXPORT` 与 stderr 摘要。未安装时菜单底部与点击弹窗给出安装指引；首版仅支持本地 `.md`，`.mdz` 标签给出明确不支持说明。

**新增 / 修改文件**：`src-tauri/src/export_ops.rs`（新）、`src-tauri/src/lib.rs`、`src-tauri/src/mdz_ops.rs`、`src/lib/export.ts`（新）、`src/lib/exportPath.ts`（新）、`src/lib/renderCtx.ts`（新）、`src/lib/markdown.ts`、`src/lib/rich.ts`、`src/lib/settings.ts`、`src/lib/api.ts`、`src/App.tsx`、`src/styles.css`、`tests/export.test.mjs`（新）、`package.json`。

**验证**：`pnpm build`；`pnpm test:export` 6 项；`pnpm test:links` 4 项；`pnpm test:rust` 28 项（9 单测含 5 项导出单测 + 19 一致性）。CDP / 实机验证：导出菜单、浅色与深色 HTML 导出及离线打开、`.mdz` 归档图片内联 / 归档内链提示 / `workspace.title` 标题、`Ctrl+Shift+E` 与 `Ctrl+P` 快捷键、Pandoc 未安装提示、真实 WebView2 系统打印预览内容完整、`Page.printToPDF` 1 页 A4 版式。

**已验证的限制**：详见 README「导出套件的边界」。Pandoc 安装后的真实转换路径当前环境未做端到端验证（本机未安装），其余导出路径均已实测。

***

## 12. M4.2 文件夹工作区与外部变更监听 / M4.3 `.mdz` 外链（实现记录）

> 本节为 M4.2 / M4.3 实现后的补充记录，用于说明与初始设计基线的差异；§8.1 表格中「M4」一项至此全部完成。

### 12.1 M4.2 文件夹工作区与外部变更监听

**范围**：只读文件树（`.md` / `.markdown` / `.mdz`）、工作区打开 / 刷新 / 关闭与记忆、已打开本地文件的磁盘外部变更感知（自动重载 / 冲突横幅 / 删除提示 / 保存时冲突三选一）、工作区 `.md` / `.mdz` 结构变化自动刷新文件树。

**关键决策**：

- **未引入 `notify` crate，采用轮询监听**：`src-tauri/src/workspace_ops.rs` 新增 `fs_list_workspace(folder) -> WorkspaceInfo { path, name, markdownCount, mdzCount, entries: Vec<WorkspaceEntry { path, rel, name, kind: "dir" | "markdown" | "mdz" }> }` 与 `fs_watch_set(app, files, folder)`。`fs_list_workspace` 递归收集包含 `.md` / `.markdown` / `.mdz` 的目录与文件（目录先序、剪掉空目录；跳过点目录、`node_modules` / `target` / `dist` / `.git` / `.svn` / `.hg` / `.obsidian` / `.trash` / `$RECYCLE.BIN` / `System Volume Information`、符号链接；深度 ≤ 14、条目上限 20000）。`WatchState { stop: Mutex<Option<Arc<AtomicBool>>> }` 保存单个轮询线程；`fs_watch_set` 每次先停旧线程，再以约 700ms 间隔比对打开文件的 `(size, modifiedMs)` 指纹与工作区 `.md` / `.mdz` 结构集合，变化时发出 `fs:changed` 事件 `{ files, workspaceChanged }`。选择轮询是为了保持依赖精简、行为可预测且便于单测（树签名纯函数）；代价是亚秒级延迟。
- **前端状态**：`Prefs.workspaceFolder` 持久化到 `flowmd.prefs.v1`，启动时静默调用 `fs_list_workspace` 恢复，路径失效则清空。`folderWs: WorkspaceInfo | null` 驱动侧栏；无 `.mdz` 标签时侧栏只提供「大纲 / 文件」两页签（有归档标签时仍为归档的三页签）；无文件夹时为「大纲」单面板，并在头部提供「文件夹」入口；空状态也提供「打开文件夹」。
- **外部变更处理（`handleExternalFileChange`）**：仅匹配普通本地、非只读标签。磁盘不存在 → `externalChange.kind = 'deleted'`；磁盘内容与 `savedText` 相同 → 清除冲突；标签干净（`!dirty`）且内容不同 → 自动 `applyDiskToTab` 重载并 Toast「已重新加载外部修改」；标签有未保存修改且磁盘内容既不同于 `savedText` 也不同于当前文本 → `externalChange.kind = 'modified'` 并保留 `diskText / eol / encoding / size / modifiedMs`，Toast「检测到外部修改」。横幅按钮：加载磁盘版本（`reloadTabFromDisk` → `applyDiskToTab`，取消待写草稿与自动保存并整篇替换编辑器）、保留我的修改（`keepLocalVersion`，把外部版本记为新的 `savedText` 基线，下次保存直接覆盖）、另存为…（`saveTab(tab, true)`）。
- **保存路径防覆盖**：手动保存 `saveTab` 在写盘前读取当前磁盘内容，若与 `latest.savedText` 不同且与当前文本不同，用 `askChoice` 弹「保留我的修改并覆盖 / 加载磁盘版本 / 另存为…」；自动保存 `autoSaveTab` 写前 `fs_stat` 比对 `diskStamp`，文件消失或内容冲突则设置 `externalChange` 并暂停自动保存；保存成功后刷新 `diskStamp` 并清除 `externalChange`。`persistDraft` / `autoSaveTab` 跳过只读标签；自动保存调度对只读标签清空计时器、对存在 `externalChange` 的标签不排程。
- **互锁**：`externalCheckingRef` 防止同标签并发检查；`fs:changed` 的工作区刷新 150ms 防抖，避免批量写入时文件树抖动。

**新增 / 修改文件**：`src-tauri/src/workspace_ops.rs`（新）、`src-tauri/src/fs_ops.rs`（`fs_open_with_system`）、`src-tauri/src/lib.rs`、`src/lib/api.ts`（`WorkspaceEntry` / `WorkspaceInfo` / `FsChangedPayload` / `ResolvedHostLink` 及命令封装）、`src/lib/editor.ts`（`readOnlyCompartment` 与 `applyEditorModes` 重配）、`src/components/EditorPane.tsx`（`readOnly` 与外部文本替换同步）、`src/components/Icon.tsx`（`refresh`）、`src/components/ArchivePanels.tsx`（`FolderTreePanel`）、`src/App.tsx`、`src/styles.css`。

### 12.2 M4.3 `.mdz` 外链

**范围**：归档内通过 `../` 离开归档根的链接（host 域）与指向其他 `.mdz` 的链接（archive 域）；受信任边界限制；所有外链只读打开；跨出归档的图片 / 样式默认不自动加载；导出与打印时降级。

**关键决策**：

- **解析规则（MDZIP.md §5.4 / §9.6）**：前端 `src/lib/mdzLinks.ts::resolveMdzDest(sourceEntry, dest, index, archivePath)` 在爬出归档根后，以归档所在目录为起点继续解析剩余段：普通文件返回 `outside { path, fragment }`，路径中出现 `.mdz` 段则转 `into-archive { archive, entry, fragment }`（归档内路径中的 `..` 按归档内规则处理；嵌套 `.mdz` 拒绝；尾斜杠指向目录拒绝）。无 `archivePath` 时保持 `{ kind: 'outside' }` 以兼容旧测试。`tests/mdzLinks.test.mjs` 扩至 6 项。
- **权威解析与信任边界**：渲染侧将 `outside` / `into-archive` 的链接分别标记为 `data-flowmd-kind="mdz-host"` / `"mdz-archive"`（`markdown.ts`），图片越界显示占位「跨出归档的图片默认不自动加载」（`renderCtx.ts`）。点击时不直接信任前端词法路径，而是调用 Rust `mdz_resolve_host_link(archive_path, source_entry, dest, workspace_root, confirmed_outside)`：使用 `mdzip-core::resolve_link` + `FilesystemHost`，以磁盘根（如 `E:/`）为 root，`HostOptions { outside_links: true, links_into_archives: true, trust_root, load_outside_resources: false }`；信任边界 = 当前文件夹工作区（若归档在其子树内），否则归档所在目录及其子树；未确认时若 `resolve_link` 返回 `Denied`，则返回 `kind: "confirm"`，并用纯词法 `lexical_outside_target`（不探测文件系统）给出目标绝对路径；`confirmed_outside=true` 时以 `trust_root = Some("")` 重新解析并返回真实目标。嵌入资源全程 `load_outside_resources: false`，因此不自动加载跨界图片。
- **只读打开**：前端 `openMdzExternalLink` 处理确认弹窗（显示目标绝对路径）与分派：`host` 且 `.md`/`.markdown` → `openPath(target, { readOnly: true })` 并按 `#fragment` 滚动；`host` 其他文件 → 确认后 `fs_open_with_system`；`archive` → 通过 `mdz_open_linked(archive, entry | None)` 建立只读归档会话（`MdzSession.read_only = true`），按指定条目或目标归档入口文档打开，复用已打开的只读同归档同条目标签，支持 `#fragment`；`internal` → 走原有归档内打开；`url` → 确认后用系统浏览器打开。`mdz_ops.rs`：`register_session(..., read_only)` 不再移除同路径旧会话（避免只读外链打开挤掉正常打开的归档会话），`mdz_save` / `mdz_save_as` 与 `commit_mutation`（新建 / 删除 / 重命名 / 设入口 / 加文件等所有归档变更）对只读会话返回 `ERR_READONLY`。
- **只读 UI**：`Tab.readOnly` 透传到标签「只读」徽章、编辑器区顶部只读横幅、状态栏只读芯片与只读保存状态、`EditorPane readOnly`（`EditorState.readOnly` + `EditorView.editable`）、工具栏保存 / 另存为 / 打包禁用；归档「文件 / 资源」页签在 `workspace.readOnly` 时隐藏新建 / 重命名 / 设入口 / 删除 / 添加文件入口，改为只读提示（资源仍可导出）；只读标签不写草稿、不自动保存、不加入外部监听。导出（`export.ts`）对跨归档图片显示占位提示，对 `mdz-host` / `mdz-archive` 外链移除 `href` 并加 `export-unresolved-link` 样式。

**新增 / 修改文件**：`src-tauri/src/workspace_ops.rs`（`resolve_host_link_inner` / `mdz_resolve_host_link` / `lexical_outside_target` 及 6 项单元测试）、`src-tauri/src/mdz_ops.rs`（`read_only` 会话、`mdz_open_linked`、`ERR_READONLY` 守卫）、`src/lib/mdzLinks.ts`、`src/lib/markdown.ts`、`src/lib/renderCtx.ts`、`src/lib/export.ts`、`src/components/ArchivePanels.tsx`、`src/components/EditorPane.tsx`、`src/App.tsx`、`src/styles.css`、`tests/mdzLinks.test.mjs`（新增 2 项）。

### 12.3 验证记录（M4.2 / M4.3）

- **自动化**：`pnpm build` 通过；`pnpm test:links` 6/6；`pnpm test:export` 6/6；`pnpm test:rust` 34/34（15 单测含 6 项 `workspace_ops`：工作区列举、树签名、信任边界内 host 链接、边界外 confirm → resolve、percent-encoded / 非法路径、词法越界目标；+ 19 项一致性）。
- **CDP 实机**（测试夹具 `flowmd-test/ws`：`guide/{readme.md, notes.md, sub/child.md, a.mdz, other.mdz}`、`assets/pic.png`、工作区外 `escape.md`）：
  - 文件夹工作区：文件树显示 `ws · 6 项`、目录可折叠、`MDZ` 徽章、点击 `.mdz` 打开归档；外部新建 `guide/new-doc.md` 后约 3s 内自动刷新为 7 项。
  - 外部变更：干净 `readme.md` 被外部改写 → 编辑器自动载入新内容并提示「已重新加载外部修改：readme.md」；编辑中外部改写 → 顶部橙色横幅（加载磁盘版本 / 保留我的修改 / 另存为…）并提示「检测到外部修改：readme.md」；「加载磁盘版本」后横幅消失、编辑器替换为磁盘内容；「保留我的修改」后状态为未保存、手动保存后磁盘写入本地版本；外部删除文件 → 横幅「磁盘文件已在外部被移动或删除」（另存为… / 稍后处理）且文件树移除该文件；保存前冲突 → 弹窗「保留我的修改并覆盖 / 加载磁盘版本 / 另存为… / 取消」，选择覆盖后磁盘写入当前编辑器内容、横幅消失。
  - `.mdz` 外链：`a.mdz` 实时预览 / 分栏预览中链接种类分别为 `internal-md` / `mdz-host` / `mdz-archive` / `external`，跨归档图片显示占位「跨出归档的图片」；点击「打开工作区笔记」→ 打开只读本地标签 `notes.md`（标签「只读」、顶部只读横幅、状态栏「只读」芯片与只读保存状态、保存 / 另存为 / 打包禁用、`contenteditable=false`）；从 `a.mdz` 点击「只读打开另一个归档」→ 只读归档标签 `other.mdz`（只读归档横幅、侧栏只读提示、无新建 / 重命名 / 删除入口）；点击「另一个归档的指定锚点」复用已打开的只读 `other.mdz` 标签且不新增标签；点击「打开工作区外的文件」→ 确认弹窗（显示 `C:/Users/13989/AppData/Local/Temp/flowmd-test/escape.md` 绝对路径），确认后打开只读 `escape.md`；归档内「归档内第二篇」仍以普通标签打开同归档内文档；关闭文件夹工作区恢复为「大纲」单面板并显示「文件夹」入口。

***

## 13. M5 打包发布（实现记录）

> 本节为 M5 完成后的补充记录；至此 §8.2 的 M0–M5 六个里程碑全部完成。

### 13.1 打包、文件关联、单实例与便携版

- **NSIS 安装包**：`src-tauri/tauri.conf.json` 设置 `bundle.targets: ["nsis"]`、`createUpdaterArtifacts: true`、`windows.nsis { installMode: "currentUser", languages: ["SimpChinese", "English"], displayLanguageSelector: false }`。产物 `src-tauri/target/release/bundle/nsis/Flowmd_0.1.0_x64-setup.exe`（4.39 MiB）与配套 `.sig`；按当前用户安装到 `%LOCALAPPDATA%\Flowmd`，卸载器同目录 `uninstall.exe`。
- **文件关联**：`.md` / `.markdown` → `Markdown Document`，`.mdz` → `MDZip Document`；`shell\open\command` 为 `"%LOCALAPPDATA%\Flowmd\flowmd.exe" "%1"`；卸载时移除或恢复原有扩展名默认值；Windows 11 首次双击若未设置 UserChoice 仍会由系统弹出「选取应用」。
- **单实例与启动文件**：`src-tauri/src/shell_ops.rs` 用 `tauri-plugin-single-instance 2.5.5` 保证单实例；`on_second_instance(app, argv, cwd)` 解析第二个实例的 argv（跳过 `argv[0]` 与 `-` 开头参数，按 cwd 解析存在的 `.md` / `.markdown` / `.mdz`），聚焦主窗口、入队 `PendingOpenFiles` 并 `emit("flowmd://open-files")`；前端启动时先读 `startup_files()` 打开命令行传入的多个文件，再注册 `flowmd://open-files` 监听并 drain 队列。`app_info` 返回名称、版本、标识、是否便携、实际数据目录与更新源配置状态。
- **便携版**：`src-tauri/src/portable.rs` 在 Tauri builder 之前调用 `init_portable()`：exe 同级存在 `Flowmd.portable` 标记时设置 `FLOWMD_PORTABLE_DATA=<exe_dir>/FlowmdData` 与 `WEBVIEW2_USER_DATA_FOLDER=<data>/webview2`；`draft_ops::drafts_dir` 优先使用便携目录；`app_info.dataDir` 同步返回便携数据目录。`scripts/package-portable.ps1 -Version 0.1.0` 将 release exe、`Flowmd.portable` 与 `README.txt` 打为 `release/Flowmd_0.1.0_x64_portable.zip`（4.89 MB），解压即用、不写 `%APPDATA%`。

### 13.2 自动更新

- **后端**（`src-tauri/src/update_ops.rs`）：基于 `tauri-plugin-updater 2.14.1` 与 minisign 签名。`update_check`（20s 超时，可由 `FLOWMD_UPDATE_ENDPOINT` 覆盖更新源）返回 `{ version, notes, date, downloadUrl }`；`update_download_and_install` 取出挂起的 `Update`，带逐块进度事件 `flowmd://update-progress`（`downloading` / `verifying` / `installing`）完成下载、验签与 NSIS passive 安装。`map_updater_error` 将签名校验失败、签名版本与清单不一致、非 HTTPS、无适用目标、网络错误映射为中文提示，其余保留原始错误。
- **配置与密钥**：`plugins.updater.pubkey` 写入公钥，`endpoints` 默认为空（未配置时 UI 显示「当前构建未配置更新源」，检查按钮禁用）；生产环境在 `tauri.conf.json` 填入 HTTPS 更新清单地址即可。签名私钥生成并保存在项目外 `E:\Py_project\Flowmd-signing\flowmd.key`，不入库；构建时通过 `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 环境变量提供。
- **前端**（`SettingsDialog.tsx`「关于与更新」区）：展示应用图标、名称、版本、便携版标签、数据目录、更新源状态；状态机 `idle → checking → latest | available → downloading → verifying → installing → error`，展示版本说明、下载进度条与百分比、错误提示与重试入口。新增 `src/lib/api.ts` 封装 `startupFiles` / `takePendingOpenFiles` / `appInfo` / `updateCheck` / `updateDownloadAndInstall`。

### 13.3 性能基线与优化

- **优化**：
  - `src/lib/markdown.ts`：新增 `hasRawHtmlTokens`，仅当 token 流中存在 `html_block` / `html_inline` 时才调用 DOMPurify 深度清洗（100KB 纯 Markdown 文档跳过整棵 DOM 的解析、序列化与再解析）；含任意原始 HTML 的文档仍走严格清洗，实测 `<script>`、`onerror` 被移除、`javascript:` 链接退化为纯文本。
  - `src/components/Preview.tsx`：预览防抖由固定 90ms 改为自适应（≤60K 字符 16ms、≤400K 字符 20ms、更大文档 180ms），打开文档与常规分栏更新的等待显著缩短；`scrollTop <= 0` 时 `topAnchor` 直接返回、跳过重渲染后的 `offsetTop` 强制布局读取。
  - 既有按需读取保持不变：`.mdz` 打开只读取 manifest 与入口文档，不遍历解压全部 50 个条目。
- **实测环境**：Windows 11，最终 NSIS 安装版 `%LOCALAPPDATA%\Flowmd\flowmd.exe`，WebView2，CDP 9222。夹具：`big1mb.md`（1.00 MB）、`big100kb.md`（0.10 MB）、`big20mb.mdz`（19.64 MB，50 个 Markdown 条目，NoCompression 归档）。
- **结果**：

| 指标 | 目标 | 实测 |
|---|---|---|
| 冷启动到可交互 | ≤ 1.5s | 0.80–1.04s（多次 0.81 / 0.89 / 1.04s） |
| 打开 1MB `.md`（第二实例转发，不含冷启动） | ≤ 1s | 110–124ms |
| 键入事件同步处理（1MB 文档） | ≤ 16ms | 0.6–0.9ms |
| 分栏预览更新（100KB 文档） | ≤ 100ms | 53.9–62.8ms（4 次，MutationObserver 端到端） |
| 打开 20MB / 50 条目 `.mdz`（第二实例转发） | ≤ 2s | 82–105ms |
| 安装包体积 | ≤ 15MB | 4.39 MiB（4,602,414 B） |
| 空闲内存（单文档，私有工作集合计） | ≤ 150MB | 106.2MB（主进程 WS 29.5MB；含 WebView2 共享页总 WS 415.5MB） |

### 13.4 验证记录（M5）

- **自动化**：`pnpm build` 通过；`cargo test` 36 项（17 单元 + 19 一致性）全部通过；`pnpm test:links` 6/6；`pnpm test:export` 6/6。
- **安装 / 卸载**：旧构建静默卸载 `/S` 后安装目录、卸载注册表项清除，文件关联恢复原有默认值；最终安装包静默安装耗时约 1.7s，注册表 `.md` / `.markdown` → `Markdown Document`、`.mdz` → `MDZip Document` 且打开命令指向 `%LOCALAPPDATA%\Flowmd\flowmd.exe "%1"`。
- **单实例 / 多文件 / 关联**：第二实例带文件参数启动会立即退出并把文件转发到首实例新标签；一次传多个文件可依次打开；关联命令等价于命令行传参，已由单实例转发验证。Windows 11 无 UserChoice 时双击首次弹出系统「选取应用」属系统限制。
- **便携版**：最终 zip 解压后启动，`FlowmdData/{recovery, webview2}` 自动创建，`app_info` 返回 `portable: true` 且 `dataDir` 指向解压目录下 `FlowmdData`。
- **更新流程（本地 mock 更新源 + `FLOWMD_UPDATE_ENDPOINT`）**：检查更新显示 v0.1.1 与版本说明；篡改 manifest 签名后下载校验失败并提示错误、应用不退出；用 `tauri signer sign --app-version 0.1.1` 重签 mock 安装器后走通下载 → 验签 → 退出 → NSIS passive 安装 → 自动重启。说明：mock 安装器内容仍是 0.1.0，仅验证更新管线与签名校验；真实跨版本升级需发布真正的 0.1.1 构建。
- **安全回归**：含 `<script>`、`<img onerror>`、`[bad](javascript:…)` 的 `rawhtml.md` 在分栏预览中脚本 / 事件属性被清除（`document.title` 未被篡改），危险链接显示为字面文本；普通 Markdown 与原始 HTML 安全标签（如 `<b>`）正常渲染。

**新增 / 修改文件**：`src-tauri/src/portable.rs`（新）、`src-tauri/src/shell_ops.rs`（新）、`src-tauri/src/update_ops.rs`（新）、`src-tauri/src/lib.rs`、`src-tauri/src/draft_ops.rs`、`src-tauri/src/mdz_ops.rs`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`、`src/lib/api.ts`、`src/App.tsx`、`src/components/SettingsDialog.tsx`、`src/components/Preview.tsx`、`src/lib/markdown.ts`、`src/styles.css`、`scripts/package-portable.ps1`（新）、`.gitignore`。

### 13.5 界面收尾：自绘无边框标题栏与紫色应用图标

- **背景**：原生标题栏显示旧的蓝色双栏应用图标，而工具栏左侧又有紫色 F 品牌标识，左上角两个图标上下堆叠且风格不一致。
- **自绘无边框标题栏**：`src-tauri/tauri.conf.json` 主窗口增加 `"decorations": false`；新增 `src/components/TitleBar.tsx`（34px 高）：
  - 左侧展示固定紫色 F 标识 + `Flowmd` 品牌 + 当前文档标题（未保存紫色圆点、只读徽章），通过 `data-tauri-drag-region` 实现拖动与双击最大化/还原（子元素 `pointer-events: none` 让点击落到拖动区域）；
  - 右侧最小化 / 最大化（还原）/ 关闭按钮，监听 `onResized` 并用 `isMaximized()` 同步最大化状态与图标；
  - 关闭按钮调用 `getCurrentWindow().close()`，继续触发 `onCloseRequested` 未保存拦截；
  - `App.tsx` 移除工具栏 `.brand` 与首个分隔条，工具栏直接从「新建」开始；`styles.css` 新增 `.titlebar` / `.window-controls` / `.win-btn` 与固定紫色品牌变量 `--app-brand-a/b`，关闭按钮悬停 `#e81123`；`.app` 加 1px 主题边框；`.about-logo` 改用固定紫色渐变；`src-tauri/capabilities/default.json` 增加 `core:window:allow-minimize`、`allow-toggle-maximize`、`allow-is-maximized`、`allow-start-dragging`。
- **紫色应用图标**：`assets/icon.png` 重绘为 1024×1024 透明底紫色渐变（`#8B5CF6 → #6D28D9`）圆角方块 + 白色几何 F（带轻微高光与字标投影）；执行 `pnpm tauri icon assets/icon.png` 重新生成 `src-tauri/icons/` 全尺寸 PNG / `icon.ico` / `icon.icns` / StoreLogo 等，窗口、任务栏、exe、NSIS 安装包、卸载程序与「关于与更新」统一使用；旧蓝色双栏图标已移除，非 Windows 的 android / ios 生成目录已清理。
- **验证**：dev 构建 CDP 实机验证浅色 / 深色主题标题栏截图；点击最大化按钮后 `isMaximized` 同步为 true、图标切换为「还原」、窗口铺满工作区，再次点击恢复 1280×840；`detail=2` 的 `mousedown` 触发双击最大化/还原；最小化后 Win32 `IsIconic=True`，恢复后界面正常；有未保存修改时点击关闭弹出「退出前保存更改？」，取消后窗口保留，选择「不保存直接退出」后进程退出；最终 release 重新构建并安装验证。

### 13.6 退出确认弹窗改版

- **问题**：退出时若有未保存文档，原「choice」弹窗把三个动作做成通栏竖排（紫色主按钮 + 浅红危险按钮像输入框），「取消」单独一行右对齐，底部大片留白，视觉重心不均衡。
- **改版**：`ModalState` 的 `choice` 增加 `inline` 与 `files` 字段，`askChoice` 支持可选 extra 参数；退出流程传入未保存文档标题列表并启用 `inline`。
  - `.modal.inline-choice`（宽 430px）：保留信息图标 +「退出前保存更改？」标题，正文改为「以下文档有未保存的修改，是否在退出前保存？」，文件名渲染为带文件图标的圆角标签（最多展示 6 个，其余显示「另有 N 个文档」）。
  - 底部改为横向操作栏（上边框分隔）：左侧为轻量红色文字按钮「不保存直接退出」，右侧为「取消」与紫色渐变主按钮「保存全部并退出」；三个按钮统一 34px 高度、不再通栏。
  - 修复默认焦点：`data-primary` 绑定到 `opt.primary` 而非第一个选项，弹窗打开即聚焦主按钮，Enter 保存并退出、Esc 取消；适配浅色 / 深色 / 暖纸主题。
- **同步改造**：标签页文件名旁的关闭叉（`closeTab`）复用同一 `inline` 布局——标题「关闭未保存的文档？」，文件名标签列出当前文档，左侧「不保存并关闭」，右侧「取消」与「保存并关闭」，默认聚焦主按钮。其余多选项弹窗（选择入口文档、恢复草稿、外部修改冲突）继续保持竖排列表，避免长路径/长文本溢出。
- **验证**：CDP 实机触发未保存状态点击窗口关闭与标签关闭，确认弹窗 DOM 具有 `modal inline-choice`、文件标签与三个操作按钮；浅色 / 深色截图通过；Esc 关闭弹窗且窗口保留；点击「不保存直接退出」/「不保存并关闭」正常退出或关闭标签并清理草稿。

### 13.7 沉浸式阅读模式

- **目标**：在「实时预览 / 源码 / 分栏」之外增加第四种视图「阅读」，进入后隐藏编辑相关界面，只保留正文与标题栏，适合长时间阅读与演示。
- **视图与快捷键**：`ViewMode` 扩展为 `'live' | 'source' | 'split' | 'read'`，会话恢复与每标签记忆均支持 `read`；工具栏分段控件新增书本图标「阅读」（`Ctrl+4` 切换）；`actionsRef.toggleRead` 进入时记录 `readReturnModeRef`（进入前的 live/source/split），退出时原路返回；`Esc` 在无弹窗时退出阅读；`Ctrl+/`、`Ctrl+\` 在阅读态下切回编辑视图不会把 `read` 误记为分栏返回模式。
- **沉浸布局**：
  - 自绘标题栏保留，右侧在阅读态固定显示「退出阅读 `Esc`」按钮（`TitleBar` 新增 `reading` / `onExitReading` props）。
  - 工具栏与标签栏包进 `.top-chrome`；阅读态 `.app.reading-mode` 下侧栏、状态栏 `display:none`，`.top-chrome` 绝对定位于标题栏下方并默认 `opacity:0; pointer-events:none`。顶部 6px `.reading-hotzone` 悬停（或 `.top-chrome:hover`）时滑出显示，鼠标移出自动收起；从 hotzone 移入已显示的工具栏时 `:hover` 由 `.top-chrome` 接管，不会闪烁消失。
  - 编辑区保留 `EditorPane` 挂载但 `display:none`，避免卸载导致光标与撤销历史丢失；`panes.read` 渲染 `.pane-reading` 中的 `Preview`，字号 / 正文字体 / 内容宽度继续跟随设置，并增加上下留白（`52px` 顶部、`32vh` 底部）。点击正文不跳转源码行（`handlePreviewJump` 在 `read` 下直接返回）。
- **链接与大纲**：`Preview` 的 `onHeadings` 正常驱动大纲数据；页内 fragment 链接、跨文档锚点跳转与 `jumpToHeading` 均把 `read` 视同 `split` 滚动预览；大纲 fallback 渲染 effect 在 `split` / `read` 下跳过，避免重复渲染。
- **验证**：CDP 实机验证工具栏四段视图无溢出；点击「阅读」后 `.app.reading-mode`、侧栏 / 状态栏隐藏、`.pane-reading` 渲染完整正文、标题栏出现「退出阅读 Esc」；`Ctrl+4` 进入、`Esc` 退出并返回进入前的「分栏」；标题栏按钮退出；鼠标移入顶部 hotzone → 工具栏 / 标签栏滑出且移入 toolbar 后保持显示，移出后收起；浅色 / 深色截图通过，旧编辑器挂载后返回光标与撤销历史保留。

### 13.8 一次性欢迎页

- **目标**：`欢迎.md` 只在首次安装 / 首次运行时出现，避免每次启动都多出一个引导标签页。
- **偏好字段**：`Prefs.welcomeDismissed`（`localStorage` `flowmd.prefs.v1`）默认为 `false`，旧配置缺少该字段时按首次运行处理，再展示一次欢迎页。
- **启动**：`welcomeDismissed === false` 时初始 `tabs` 包含 `t1` 欢迎标签；为 `true` 时初始 `tabs` 为空、`activeId` 为 `null`，直接进入空状态「开始写作」。
- **标记时机**：
  - 关闭欢迎标签（`closeTab` 检测 `id === 't1'`，点击 ×、`Ctrl+W` 或中键关闭），包括编辑后选择保存 / 不保存关闭。
  - 保存欢迎标签为真实文档（`saveTab` 成功后）。
  - 打开、新建自己的文档、新建归档或恢复草稿（`addTab` 添加真实标签时自动过滤未改动的欢迎标签并写入标记）。
  - 带文件 / 归档参数启动（启动文件通过 `addTab` 打开，自动替换欢迎标签并写入标记）。
- **验证**：`pnpm build` 通过；CDP 实机验证无该字段启动显示欢迎页；关闭欢迎标签后重载无欢迎、显示空状态；重置后首次显示欢迎，新建文档后只剩 `未命名.md` 且重载为空状态；带文件参数启动后欢迎页被替换为打开的文件且重载不回归。

**已知限制 / 后续**：

- 自动更新源默认未配置（`endpoints: []`），需在 `tauri.conf.json` 填入 HTTPS 清单地址或构建时用 `FLOWMD_UPDATE_ENDPOINT`；release 构建拒绝 http 更新源。签名私钥仅保存在本机项目外，丢失后无法为后续版本签发可被旧版接受的更新。
- 安装包未做代码签名证书签名（仅 updater minisign 签名），首次运行可能触发 Windows SmartScreen 提示。
- 文件关联首次需用户在系统「选取应用」中确认 Flowmd 为默认程序。
- 便携版数据全部位于解压目录 `FlowmdData`（恢复草稿与 WebView2 用户数据），删除目录即清空；便携版不会写入安装版 `%APPDATA%` 配置。
- 本轮构建环境需手工缓存 NSIS 工具链（`%LOCALAPPDATA%\tauri\NSIS-3.13` 与 `NSIS-plugins\nsis_tauri_utils-0.6.1`）；其他机器直接 `pnpm tauri build` 可能会从 GitHub 下载，网络受限时需按同样方式放置缓存。

***

## 参考资料



* MDZip 规范（1.2.2）：[https://mdzip.org/spec](https://mdzip.org/spec)

* MDZip 官网与格式指南：[https://mdzip.org/](https://mdzip.org/) ，[https://mdzip.org/format.html](https://mdzip.org/format.html)

* `@mdzip/core-js`（npm）：[https://www.npmjs.com/package/@mdzip/core-js](https://www.npmjs.com/package/@mdzip/core-js)

* `mdzip-core`（Rust crate 文档）：[https://docs.rs/mdzip-core/latest/mdzip\_core/](https://docs.rs/mdzip-core/latest/mdzip_core/)

* Tauri 前置要求：[https://v2.tauri.app/zh-cn/start/prerequisites/](https://v2.tauri.app/zh-cn/start/prerequisites/)

* Tauri 2.13 发布说明：[https://tauri.app/blog/tauri-2.13/](https://tauri.app/blog/tauri-2.13/)