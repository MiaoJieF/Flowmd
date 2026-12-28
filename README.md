# Flowmd

**本地优先的 Windows Markdown 编辑器**：像 Typora 一样边写边看，支持实时预览、源码、分栏与沉浸阅读四种视图，原生支持 MDZip（`.mdz`）归档格式。

![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%7C%2011-0078D4)
![Tauri](https://img.shields.io/badge/Tauri-2.x-24C8DB)
![React](https://img.shields.io/badge/React-19-61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6)
![Rust](https://img.shields.io/badge/Rust-1.92-000000)
![Version](https://img.shields.io/badge/version-0.1.3-7C3AED)

![Flowmd 实时预览界面](docs/screenshots/live-preview-light.png)

## 界面一览

| 分栏模式 · 深色主题 | 沉浸阅读模式 |
| --- | --- |
| ![分栏模式](docs/screenshots/split-dark.png) | ![沉浸阅读](docs/screenshots/reading-light.png) |
| **设置与主题** | **开始写作 · 空状态** |
| ![设置面板](docs/screenshots/settings-light.png) | ![开始写作](docs/screenshots/empty-state.png) |

## 为什么选择 Flowmd

- **本地优先**：文档、图片与配置都留在本机，不需要账号、云服务或服务器。
- **四种写作视图**：实时预览、源码、分栏、沉浸阅读随时切换，每个标签页独立记忆视图与光标。
- **开箱即用的 Markdown**：表格、任务列表、脚注、代码高亮、KaTeX 数学公式、Mermaid 图表、`==高亮==`、`[toc]` 目录与 YAML Front matter。
- **为长文写作设计**：焦点模式、打字机模式、自动保存、崩溃恢复与未保存关闭确认。
- **原生 `.mdz` 归档**：把多篇 Markdown 与图片资源装进一个标准 ZIP 文件，支持在应用内管理归档结构。
- **可带走你的文章**：导出单文件 HTML、系统打印 / PDF，检测到 Pandoc 时还可导出 Word / LaTeX。
- **桌面级体验**：石墨黑 F 图标、自绘无边框标题栏、NSIS 安装包、便携版 zip、文件关联与单实例。

## 功能特性

### 写作与视图

- **实时预览**：光标所在的 Markdown 块显示源码，其余内容即时渲染为富文本（标题、列表、表格、代码块、引用、公式、图表、图片等）。普通正文按 `Enter` 自动分段（源码写入空行），`Shift+Enter` 在段内插入 `<br/>` 换行；列表、引用、代码块、表格、公式与源码模式保持标准 Markdown 行为。
- **源码模式**：带行号的纯 Markdown 编辑器，语法高亮与当前行高亮。
- **分栏模式**：左侧编辑、右侧预览，双向同步滚动；中间分隔条可拖动（25%–75%），双击恢复 50 / 50；点击预览可定位到对应源码行。
- **沉浸阅读模式**：隐藏工具栏、标签栏、侧栏与状态栏，只保留标题栏和正文；标题栏右侧固定「退出阅读 Esc」按钮，鼠标移到窗口顶部可滑出工具栏与标签栏，`Esc` 返回进入前的视图。
- **焦点模式（F8）**：淡化当前段落 / 代码块以外的内容，专注于正在写的那一段。
- **打字机模式（F9）**：光标所在行始终保持在编辑区垂直中央。

### 主题与排版

- 浅色、深色、暖纸三套主题，以及跟随系统的自动切换。
- 石墨黑、海洋蓝、紫罗兰、松石绿、落日橙、玫瑰红六种强调色。
- 字号 12–22px、编辑器字体、正文字体、内容宽度、源码行号等均可调整，偏好自动保存。
- 代码块高亮、表格斑马纹、公式、Mermaid 图表、弹窗、滚动条全部随主题换色。

### 写作安全

- 停止输入约 1.5 秒后自动保存已命名的 `.md` 文档，状态栏显示「已自动保存」；可在设置中关闭。
- 未保存修改约 0.5 秒写入本地恢复草稿；异常退出后再次启动会询问是否恢复，支持恢复全部 / 丢弃全部 / 稍后处理。
- 关闭标签或退出窗口时拦截未保存文档，提供「不保存 / 取消 / 保存」选择，多个文档按归档聚合保存。
- 外部修改检测：磁盘文件被其它程序修改时自动重载干净标签；有未保存修改时提示加载磁盘版本、保留我的修改或另存为。

### 文件、归档与工作区

- 打开 / 保存 `.md`、`.markdown`，兼容 UTF-8、UTF-8 BOM 与 GB18030，保留 LF / CRLF 换行。
- **MDZip（`.mdz`）**：标准 ZIP 容器 + `manifest.json` 清单；支持打开、编辑、保存、另存为、打包为 `.mdz`，以及归档内新建 / 删除 / 重命名 / 移动文档、设置入口文档、添加图片或文件、导出资源。
- **图片粘贴与资源文件夹**：在未保存文档、已保存 `.md` 与可编辑 `.mdz` 中均可直接粘贴剪贴板图片；本地文档首次保存时自动迁移到同名 `<文档名>.assets/` 并改写引用。删除本地 `.md` 时，仅在同名 `.assets/` 未被其它 Markdown 引用时询问是否一并移入回收站，默认只删除文档。
- **文件夹工作区**：侧栏文件树递归展示 `.md` / `.markdown` / `.mdz`，支持折叠、刷新、切换目录，并监听外部增删改。
- **`.mdz` 外链**：归档内指向外部工作区、宿主文件或其他归档的链接会经过信任边界校验，跨目录 / 跨归档内容以只读标签打开。
- **单实例与文件关联**：重复启动聚焦已有窗口并转发文件参数；支持 `.md` / `.mdz` 关联打开，可一次传入多个文件。

### 导出与更新

- 导出单文件 HTML：内联样式、字体、图片、公式与 Mermaid 图表，离线可打开。
- 打印 / 导出 PDF：适配 A4 的打印样式，隐藏应用界面只输出正文。
- 可选 Pandoc 导出 Word（`.docx`）/ LaTeX（`.tex`），未安装时给出安装指引。
- 内置自动更新检查（`tauri-plugin-updater` + minisign 签名校验）；默认从 GitHub Release 的 `latest.json` 检查更新，也可用环境变量 `FLOWMD_UPDATE_ENDPOINT` 指定 HTTPS 更新清单。

## 快速开始

### 使用发布包

在 GitHub 的 **Releases** 页面下载：

- `Flowmd_0.1.3_x64-setup.exe`：NSIS 安装包，按当前用户安装到 `%LOCALAPPDATA%\Flowmd`，提供卸载器与 `.md` / `.mdz` 文件关联。
- `Flowmd_0.1.3_x64_portable.zip`：便携版，解压后运行 `Flowmd.exe` 即可；数据（恢复草稿与 WebView2 用户数据）保存在解压目录的 `FlowmdData/`。
- `latest.json` 与 `Flowmd_0.1.3_x64-setup.exe.sig`：自动更新清单与签名文件，需与安装包、便携版一起上传到 GitHub Release（更新源为 `releases/latest/download/latest.json`）。

> 当前安装包未使用 Windows 代码签名证书签名，首次运行可能出现 SmartScreen 提示；Win11 首次关联文件时可能需要在系统弹窗中确认「选取应用」。

### 从源码运行

环境要求：Windows 10 / 11、WebView2 Runtime（Win11 自带）、Node.js 20+、pnpm、Rust 1.92+ 及 MSVC C++ 构建工具。

```powershell
pnpm install
pnpm tauri dev
```

构建安装包与便携版：

```powershell
pnpm tauri build
.\scripts\package-portable.ps1 -Version "0.1.3"
```

前端类型检查与构建：

```powershell
pnpm build
```

### 测试

```powershell
pnpm test:rust    # Rust 单元测试 + MDZip 一致性测试（36 项）
pnpm test:links   # 链接解析测试（6 项）
pnpm test:export  # 导出模块测试（6 项）
```

## 快捷键

| 操作 | 快捷键 |
| --- | --- |
| 新建 / 打开 / 保存 | `Ctrl+N` / `Ctrl+O` / `Ctrl+S` |
| 另存为 | `Ctrl+Shift+S` |
| 关闭当前标签 | `Ctrl+W` |
| 切换实时预览 / 源码 | `Ctrl+/` |
| 实时预览正文分段 / 段内换行 | `Enter` / `Shift+Enter` |
| 切换分栏 | `Ctrl+\` |
| 进入阅读模式 / 退出阅读 | `Ctrl+4` / `Esc` |
| 切换标签页 | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| 焦点模式 / 打字机模式 | `F8` / `F9` |
| 打开设置 | `Ctrl+,` |
| 导出菜单 / 打印 | `Ctrl+Shift+E` / `Ctrl+P` |

## MDZip（`.mdz`）支持

`.mdz` 是一个普通的 ZIP 归档（遵循 MDZip 标准），内部包含 Markdown 文档、图片等资源与 `manifest.json` 清单。Flowmd 把 `.mdz` 当作可编辑的项目来处理：

- 工具栏「新建归档」创建 `project` 模式归档与 `index.md` 入口文档；
- 侧栏「大纲 / 文件 / 资源」分别展示标题结构、文档目录树与资源缩略图；
- 支持在归档内新建、删除、重命名、移动文档，设置入口文档，添加图片或文件，以及导出单个资源；
- 普通 `.md` 可通过「打包为 `.mdz`」连同引用的本地图片一起归档；
- 跨归档与宿主文件的链接经过信任边界确认，外部内容以只读方式打开。

实现细节与规范映射见 [docs/MDZIP.md](docs/MDZIP.md)。

## 项目结构

```text
Flowmd/
├─ src/                       React 19 + TypeScript 前端
│  ├─ App.tsx                 主应用：标签页、视图、导出、弹窗、自动保存
│  ├─ components/             TitleBar / EditorPane / Preview / SettingsDialog 等
│  ├─ lib/                    编辑器、渲染、设置、导出、mdz 链接与 API 封装
│  └─ styles.css              主题变量与整体样式
├─ src-tauri/                 Tauri 2 + Rust 后端
│  ├─ src/                    文件、草稿、归档、导出、工作区、更新等命令
│  ├─ capabilities/           Tauri 权限配置
│  ├─ icons/                  石墨黑 F 全尺寸应用图标
│  └─ tauri.conf.json         窗口、打包、文件关联与更新配置
├─ tests/                     Node 单元测试（链接解析、导出）
├─ docs/                      设计文档、MDZip 说明与界面截图
├─ scripts/package-portable.ps1  便携版打包脚本
├─ assets/icon.png            应用图标源图
├─ .gitignore
└─ README.md
```

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/DESIGN.md](docs/DESIGN.md) | 总体设计：架构、文档模型、编辑器内核、界面、里程碑与实现记录 |
| [docs/MDZIP.md](docs/MDZIP.md) | MDZip 规范要点、打开 / 保存流程、错误码、资源解析与安全边界 |

## 已知限制

- 当前版本为 `0.1.3`，仅提供 Windows（x64）构建。
- 安装包未做 Windows 代码签名，SmartScreen 可能提示未知发布者。
- 自动更新默认未配置更新源（`endpoints: []`）；便携版不支持自更新，需要手动替换 zip。
- Pandoc 不随应用捆绑，Word / LaTeX 导出需要本机已安装 Pandoc。
- 自动保存针对已命名的本地 `.md` 文档；`.mdz` 归档内文档与未命名文档只写恢复草稿，仍需手动保存（`Ctrl+S`）。