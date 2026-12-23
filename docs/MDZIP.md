# Flowmd `.mdz`（MDZip）支持设计

- 版本：v0.1（设计评审稿）
- 日期：2026-12-22
- 依据规范：**MDZip (.mdz) File Format Specification v1.2.2**（Status: Final，2026-12-07）
- 关联文档：[DESIGN.md](./DESIGN.md)

> 本文中的 § 编号均指 MDZip 规范章节号。规范原文：https://mdzip.org/spec

---

## 1. 规范关键规则速查

| 主题 | 规范要求（要点） | 出处 |
|---|---|---|
| 容器 | `.mdz` 是标准 ZIP，MIME `application/vnd.mdzip+zip`（别名 `application/vnd.mdzip`）；条目只用 **存储(0)** 或 **DEFLATE(8)**；**不得加密**；无必要不用 ZIP64 | §4、§10 |
| 条目路径 | 相对归档根、正斜杠、无前导 `/`、无空段 / `.` / `..`、无空字节与控制字符、无 `\ : * ? " < > \|`；NFC 规范化后不得重复、不得与目录冲突；不建议仅大小写不同的两条目；非 ASCII 名字须设 UTF-8 标志位（bit 11），读取以中央目录名为准；不得写符号链接/特殊文件 | §4、§5.4 |
| 内容 | 至少一个 `.md`/`.markdown`（ASCII 大小写不敏感），UTF-8；方言不限（推荐 CommonMark 类可移植写法） | §5.1、§7 |
| manifest | 根目录 `manifest.json`，UTF-8 JSON；**消费方不得要求它存在**；**生产方创建/修改时都必须写**，至少含 `spec.version`（SemVer 字符串）与 `entryPoint`，推荐 `title`、`mode`；未知字段必须忽略，且**改写时必须原样保留**（顶层与已识别对象内部都算）；不得写重复成员名，读到时报告并以最后一次出现为准 | §6、§14.1 |
| 入口点发现 | ① manifest 声明了 `entryPoint`：合法且命中则用；不合法报 `ERR_ENTRYPOINT_INVALID`，合法但不存在报 `ERR_ENTRYPOINT_MISSING`，**不得静默回退**（可显式警告后按 ②–④ 恢复）；② 根目录 `index.md`；③ 根目录唯一 `.md`/`.markdown`（排除 support files：`README`/`AGENTS`/`LICENSE`/`CHANGELOG`/`CONTRIBUTING`）；④ 否则**不得任意挑一个**，应让用户选或明确报错 | §5.5 |
| 模式 | `document`（默认）是「一篇逻辑出版物」；`project` 是「多篇可独立寻址的文档集合」，**必须**由 manifest 显式 `"mode": "project"`；未知 mode（含大小写错误的 `"Document"`）→ `ERR_MODE_UNSUPPORTED`，**不得静默当作 document**（可显式让用户选择以 document 继续） | §5.7 |
| 路径匹配 | 查询与条目路径都先 NFC，再逐码点**大小写敏感**比较；仅 `.md`/`.markdown` 与 support 文件名用 ASCII 大小写不敏感；仅大小写不同的「近匹配」只能提示（如 "是指 `index.md` 吗？"），**不得静默采用** | §5.4.1 |
| 链接解析 | 标准 Markdown 链接与内嵌 HTML 的 `href`/`src`：先按第一个 `#` 切出片段（片段内可含 `?`），去掉 `?query`；空则指向本文档；以 `/` 开头或含 `\` 视为未解析；按 `/` 分段并逐段 UTF-8 **百分号解码一次**（解码出 `/ \` 或控制字符则未解析；`%23`/`%3F` 解码后是名字的一部分）；以引用文件所在目录为基准逐段走（`.` 与空段停留，`..` 上移，越过根即出归档）；留在归档内则按 §5.4.1 匹配 | §9.3 |
| 归档外/入归档链接（可选） | 支持与否可选；不支持则一律视为未解析；出归档解析以归档所在目录为父目录；只读、受「信任边界」限制、外部自动加载默认关闭；不得把出归档链接改写为归档内链接（反之亦然） | §9.4–§9.6 |
| 安全 | 拒绝路径越界条目（不得按原名解压、不得静默改名）；不跟随符号链接；不得在重复/冲突条目间做选择（`ERR_DUPLICATE_PATH` / `ERR_PATH_CONFLICT`）；限制条目数/解压总字节/压缩比（`ERR_LIMIT_EXCEEDED`）；**不得执行归档内容中的脚本或程序**；外部链接打开前提示、外部资源可关闭自动加载 | §13 |
| 版本 | `spec.version` 主版本高于消费方支持 → 必须拒绝（`ERR_VERSION_UNSUPPORTED`）；次/修订不同不得拒绝；缺失 `spec.version` 按 1.x 基线处理且不得拒绝，并向用户表明版本元数据不可用 | §11 |
| 换行 | 生产方对**自己创建或修改**的 md 与 manifest 写 LF（MAY 提供保留原换行选项）；不得改动未修改条目的换行；消费方 LF/CRLF 都必须接受 | §12.2、§14.1 |

---

## 2. Flowmd 的支持级别（一致性声明）

| 角色 | 声明 | 说明 |
|---|---|---|
| 消费方（Consumer） | **Conforming consumer（全功能）** | 同时支持 `document` 与 `project` 两种模式；实现 §14.2 全部 14 条中所有 MUST 与关键 SHOULD |
| 生产方（Producer） | **Conforming producer（创建 + 修改）** | 实现 §14.1「创建」17 条与「修改」5 条中所有 MUST 与 SHOULD |
| 目标规范版本 | **1.2.2**（格式与 1.2.0 完全一致） | 读：支持主版本 1，遇到更高主版本拒绝；写：`spec.version` 写官方核心库常量（`mdzip-core 0.1.0` 为 `1.2.0`，与 1.2.2 无格式差异），不手工篡改 |

**明确不支持 / 不做的事（均符合规范）**

| 项 | 处理 | 依据 |
|---|---|---|
| 归档外链接（`../` 指出归档）与链接入归档（`Other.mdz/a.md`） | 首版不支持：一律视为**未解析**，界面显示断链样式与提示；M4 再评估（见 §6.4） | §9.4、§9.5 为可选能力 |
| Wikilink `[[Page]]`、嵌入 `![[x.png]]` | 不解析，按文本原样显示、原样保存 | §9.7 |
| 归档内 CSS（如 `styles/document.css`） | **不自动应用**（规范未定义应用方式；防止不可信样式做界面伪装）；资源面板可查看，用户可显式选择「应用本文档样式」并经净化 | §1、§8 |
| 模板/扩展/配置类条目 | 原样保留并展示在资源面板 | §14.1 修改第 4 条 |
| `AGENTS.md` | 不主动生成（除非用户要求）；归档里已有的原样保留 | §5.8 |

---

## 3. 引擎选型与封装

### 3.1 为什么用官方 Rust 核心

| 候选 | 结论 | 说明 |
|---|---|---|
| **`mdzip-core` 0.1.0（Rust，Apache-2.0）** | **主选** | 2026-10 发布，声明实现规范 1.2.0，并通过规范仓库的共享一致性 fixtures（与 JS/.NET/Python 核心同一套）；运行在 Tauri 后端，靠近文件系统，便于原子写、文件监听与大归档按需读取 |
| `@mdzip/core-js` 1.3.3（TypeScript，Apache-2.0） | 测试对照 + 备选 | 提供 workspace/packager API（`openWorkspace`、`MdzPackagerCore.buildWorkspace`）、`packDirectory`/`extractArchive`、孤立资源分析等；放在 Node 测试脚本里与 Rust 核心交叉校验；若 Rust 核心某能力缺失，可作为降级方案 |
| 自研 ZIP 解析 | 不采用 | 规范细节多（NFC、禁用字符、近匹配、解码一次），自研成本高且易与生态不一致 |

### 3.2 M0 阶段对 `mdzip-core` 的 API 验证清单（spike）

从 docs.rs 文档可见 `mdzip-core` 0.1.0 已提供：`MdzArchive::open / open_path / entry_point / read_text / title / validate / update / resolve_link`，以及 `create`、`create_from_directory`、`parse_manifest`、`validate_manifest`、`validate_entry_set`、`validate_path`、`same_path`、`nfc`、`is_markdown`、`is_support_file`、`manifest_mode`、`serialize_manifest`、`ErrorCode`、`Limits`、`Diagnostic`、`FilesystemHost` 等。以下四点需在 M0 用真实代码逐项确认：

| 编号 | 验证项 | 若不满足的兜底 |
|---|---|---|
| S1 | 能枚举全部条目（路径、大小、压缩方式）并读取**任意条目字节**（资源图片/字体） | 用 `zip` crate 只读补充条目读取，路径仍交由核心做匹配 |
| S2 | `update` 支持「替换 / 新增 / 删除」条目，且未改条目内容字节不变、manifest 未知字段保留 | 用 `zip` crate 做「原样拷贝未改条目」的重打包，manifest 合并自行实现，结果再用核心 `open`/`validate` 回检 |
| S3 | 对畸形归档（非 ZIP、加密、压缩方法非 0/8、越界路径、重复路径、ZIP bomb）返回稳定 `ErrorCode`，`Limits` 可配置 | 在进入核心前增加预检层（读中央目录做路径/方法/加密检查） |
| S4 | `resolve_link` 覆盖 §9.3 全部边界（`%20`、`%2F`、`%252e%252e`、片段含 `?`、尾随 `/`、大小写近匹配、越过根） | 按规范 §9.3 步骤在 Rust 侧自实现解析器，并用规范 fixtures 验证 |

**spike 期间同时验证的 Tauri 项**：`flowmd-asset://` 自定义协议在 Windows WebView2 下的 URL 形式与 CSP 配置；`webview.print()` 打印 PDF 的可用性。

### 3.3 后端封装：`MdzEngine` trait

```rust
pub trait MdzEngine: Send + Sync {
    fn open(&self, bytes: &[u8], limits: &Limits) -> Result<OpenOutcome, MdzError>;
    fn read_entry(&self, archive: &OpenArchive, path: &str) -> Result<Vec<u8>, MdzError>;
    fn resolve_link(&self, archive: &OpenArchive, source: &str, dest: &str) -> LinkResolution;
    fn write(&self, session: &MdzSession, changes: &ChangeSet) -> Result<Vec<u8>, MdzError>; // 创建或修改，返回新归档字节
    fn validate(&self, bytes: &[u8]) -> Vec<Diagnostic>;
}
```

上层（`mdz/session.rs`、Tauri 命令、自定义协议）只依赖 trait；单元测试可 mock，M0 若需替换实现不影响上层。

---

## 4. 打开流程（消费方）

对应规范 §16.2 检查单，按序执行；任何一步失败都按 §4.3 的错误表处理，**绝不静默回退或任选**。

1. **读取文件字节**（先看文件大小，超过保护上限直接 `ERR_LIMIT_EXCEEDED`，默认上限：归档 512MB、解压总量 1GB、条目 10000 个、单条目压缩比 200:1，可配置）；
2. **以中央目录打开 ZIP**：拒绝加密条目（`ERR_ZIP_ENCRYPTED`）、拒绝 0/8 以外压缩方法（`ERR_ZIP_INVALID`）；
3. **枚举并校验条目路径**（§5.4）：前导 `/`、空段、`.`/`..`、控制字符/保留字符、NFC 重复（`ERR_DUPLICATE_PATH`）、文件与目录同名（`ERR_PATH_CONFLICT`）→ `ERR_PATH_INVALID` 等；符号链接或非常规文件条目不跟随、列入诊断；
4. **解析 manifest**（若存在，§6.4）：非 UTF-8 / 非 JSON / 顶层非对象 → `ERR_MANIFEST_INVALID`；关键字段（`spec`、`spec.version`、`mode`、`entryPoint`）类型或值非法 → 对应错误码；描述性字段非法 → 忽略并记 warning；未知字段保留；重复成员名 → 记 warning 并按最后一次出现解析；`spec.version` 主版本 > 1 → `ERR_VERSION_UNSUPPORTED`（必须拒绝，不提供继续）；主版本 < 1 → warning；缺失 `spec.version` → 正常继续，界面标注「版本元数据不可用」；
5. **检查 `mode`**：缺省按 `document`；`document`、`project` 均支持；其他值（含大小写错误）→ `ERR_MODE_UNSUPPORTED`，可让用户**显式**选择「按 document 模式继续」或取消；
6. **校验 `cover`**：非法或文件不存在 → 忽略 + warning，不阻止打开；
7. **入口点发现**（§5.5）：按 manifest `entryPoint` → `index.md` → 根目录唯一 Markdown（排除 5 个 support 文件名，ASCII 大小写不敏感）→ 都不行则 `ERR_ENTRYPOINT_UNRESOLVED`，弹出候选 Markdown 列表让用户选择；
8. **读取入口 Markdown**：UTF-8 解码（失败：`ERR_CONTENT_ENCODING`，给出错误与取消，不做静默猜测）；接受 LF/CRLF；
9. **构建 `MdzWorkspace` DTO 返回前端**（见 §5）；
10. **解析链接**：`document` 模式下入口文档中指向归档内其他 `.md` 的链接是普通链接，点击时在 Flowmd 内打开对应条目；`project` 模式下每个 `.md` 都是可独立打开的文档，侧边栏显示归档目录树。

### 4.1 `MdzWorkspace` 数据契约（前端）

```ts
interface MdzWorkspace {
  archiveId: string;                 // 后端会话句柄（非路径，随会话销毁）
  hostPath: string;                  // 归档在磁盘上的真实路径（用于标题栏、最近文件、外部冲突检测）
  title: string;                     // manifest.title → 派生（入口文件名 → 首个标题）
  titleSource: 'manifest' | 'filename' | 'heading';
  mode: 'document' | 'project';
  entryPoint: string;                // 解析后的入口条目路径
  specVersion: string | null;        // manifest 的 spec.version；null 表示版本元数据不可用
  manifestRaw: Record<string, unknown> | null;   // 原始 JSON，未知字段在内
  entries: MdzEntry[];               // 全部条目
  documents: string[];               // 所有 .md/.markdown 条目
  diagnostics: Diagnostic[];         // { level: 'error'|'warning'|'info', code, message, path? }
  conformance: 'conforming' | 'recovered' | 'nonconforming';
  recovery?: { reason: string; chosenEntryPoint?: string; note: string };
  archiveVersion: number;            // 每次保存 +1，用于资源 URL 的 ?v= 缓存键
}

interface MdzEntry {
  path: string; size: number; compressedSize: number; method: 0 | 8;
  kind: 'markdown' | 'image' | 'style' | 'font' | 'data' | 'other';
  previewable: boolean;              // 内置预览器支持的类型
  referenced: boolean | null;        // 是否被某个 Markdown 引用（懒计算）
}
```

### 4.2 打开成功后的「状态」展示

- 正常：状态栏显示 `mdz · document · index.md`；
- 经用户显式恢复（entryPoint 缺失/非法、manifest 失效、未知 mode 覆盖等）：状态栏常驻橙色徽标「非一致性状态（已恢复打开）」，悬停显示原因；**此时归档可能不符合规范，保存行为见 §7.5**；
- 存在 warning（描述性字段非法、大小写近匹配、主版本较低、版本元数据缺失）：状态栏「诊断 (n)」入口，点开看列表。

### 4.3 错误码与恢复体验（消费方）

规范建议的错误类别（§16.5）与 Flowmd 的行为一一对应：

| 错误码 | 触发条件 | Flowmd 行为 | 用户可选动作 | 恢复打开后的状态 |
|---|---|---|---|---|
| `ERR_ZIP_INVALID` | 不是有效 ZIP，或压缩方法非 0/8 | 报错并停止 | 仅关闭 | — |
| `ERR_ZIP_ENCRYPTED` | 归档或条目加密 | 报错并停止 | 仅关闭 | — |
| `ERR_PATH_INVALID` | 条目路径违反 §5.4（越界、控制字符、保留字符等） | 报错并停止；**不按原名读取/解压、不静默改名** | 「跳过违规条目，只读查看其余内容」（显式恢复）或关闭 | `nonconforming`；只读模式下禁用保存；若要保存需用户同意修复（见 §7.5） |
| `ERR_DUPLICATE_PATH` / `ERR_PATH_CONFLICT` | NFC 后重复路径 / 文件与目录同名 | 报错并停止；**不在重复项中做选择** | 仅关闭（可显示冲突路径清单） | — |
| `ERR_LIMIT_EXCEEDED` | 超出条目数/总大小/压缩比/单条目上限 | 报错并停止 | 仅关闭 | — |
| `ERR_VERSION_UNSUPPORTED` | `spec.version` 主版本 > 1 | 报错并停止（**必须拒绝**） | 仅关闭 | — |
| `ERR_MANIFEST_INVALID` | manifest 不可读，或关键字段类型/值非法 | 报错；**不得静默忽略** | 「忽略清单，按无 manifest 继续」（显式，显示警告）或关闭 | `recovered` |
| `ERR_ENTRYPOINT_INVALID` | `entryPoint` 不是合法入口路径 | 报错；**不得静默回退到规则 ②–④** | 「改用入口点发现规则 ②–④ 恢复」（显式，显示原值）或关闭 | `recovered`；保存前提示将修复 manifest |
| `ERR_ENTRYPOINT_MISSING` | `entryPoint` 合法但无匹配条目 | 同上；若存在仅大小写不同的近匹配，对话框点名提示「是指 `index.md` 吗？」（不自动采用） | 同 `ERR_ENTRYPOINT_INVALID` | `recovered` |
| `ERR_ENTRYPOINT_UNRESOLVED` | 无 manifest 入口且规则 ②–④ 无法唯一确定 | 报错并弹出**候选 Markdown 列表**（多选一） | 选择某个文档打开 / 关闭 | 用户选定即 `recovered`（视为显式选择） |
| `ERR_MODE_UNSUPPORTED` | `mode` 不识别（含大小写错误） | 报错；**不得静默按 document 处理** | 「按 document 模式继续」（显式覆盖）或关闭 | `recovered`（覆盖仅本次会话，不改写 manifest） |
| `ERR_CONTENT_ENCODING`（Flowmd 自定义） | 入口 Markdown 不是合法 UTF-8 | 报错 | 仅关闭 | — |

**诊断提示（非阻断 warning）**：`cover` 无效/缺失、描述性字段类型错误、manifest 重复成员名、`spec.version` 主版本较低、`spec.version` 缺失、仅大小写不同的链接近匹配、链接指向归档外（未解析）、条目仅大小写不同（Windows 解压冲突风险）。

---

## 5. 展示与资源加载

### 5.1 链接解析调用

- 权威解析由后端 `mdz_resolve_links(archiveId, sourceEntry, dests[])` 批量完成（一次渲染一次 IPC），严格走规范 §9.3（或 `mdzip-core` 的 `resolve_link`，以 spike 结论为准）；
- 返回类型：

```ts
type LinkResolution =
  | { kind: 'fragment' }                                   // 仅片段，指向本文档
  | { kind: 'internal'; path: string; fragment?: string }  // 归档内条目，已按 §5.4.1 匹配成功
  | { kind: 'external'; url: string }                      // 带 scheme 的外部 URL（http/https/mailto…）
  | { kind: 'unresolved'; reason: string; nearMatch?: string }  // 未解析；若仅大小写不同给出近匹配
  | { kind: 'outside' }                                    // 越过归档根（首版按未解析处理）
  | { kind: 'into-archive' };                              // 指向另一个 .mdz（首版按未解析处理）
```

### 5.2 在渲染管线中的映射

| 解析结果 | 图片 / 自动加载资源 | 链接 / 导航 |
|---|---|---|
| `internal` 且为 Markdown | 不适用 | 点击 → 在 Flowmd 内打开 `mdz://host!path`（默认新标签，可设）；`fragment` 按锚点滚动 |
| `internal` 且为资源 | `src` 改写为 `flowmd-asset://localhost/<archiveId>/<encodedPath>?v=<archiveVersion>` | 点击 → 归档内资源预览（图片/文本）或「另存为…」 |
| `external` | **默认不加载**（占位框显示「外部图片已拦截」，点击可临时加载）；非 `https:` 一律不自动加载 | 点击 → 确认框显示完整 URL → 用系统浏览器打开（`opener` 插件并校验 scheme 白名单） |
| `unresolved` | 断链占位样式 | 断链样式 + tooltip 显示原因；有 `nearMatch` 时提示「是否想引用 `index.md`？」（**不自动替换**，可一键改正并写回源码——这是用户显式操作） |
| `outside` / `into-archive` | 按 `unresolved` 处理（首版） | 同 `unresolved`，提示「首版不支持归档外链接」 |

> 说明：外部资源拦截默认值来自规范 §9.2/§13.2 的 SHOULD；确认框来自 §13.2「SHOULD warn before opening external URLs」。

### 5.3 自定义协议 `flowmd-asset://`

- 在 Tauri 注册 `register_uri_scheme_protocol("flowmd-asset", handler)`（Windows/WebView2 下实际 URL 形如 `http://flowmd-asset.localhost/<archiveId>/<path>`，以 M0 验证为准；CSP 的 `img-src` / `font-src` / `style-src` 同步放行）；
- handler 逻辑：
  1. 取 `archiveId`，在会话表查找，找不到返回 404；
  2. 对 `path` 逐段百分号解码一次（与 §9.3 一致），按 NFC + 大小写敏感查条目表，不触碰宿主机文件系统；
  3. 按扩展名白名单设置 `Content-Type`（png/jpg/jpeg/gif/webp/svg/avif/bmp/ico/woff/woff2/ttf/otf/css/mp4/webm 等；未知类型 `application/octet-stream` 且仅允许下载不内联渲染）；
  4. 响应头加 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`；
  5. `ETag` 取 `archiveVersion + 条目内容哈希`，`?v=` 变化即失效；内存字节缓存用 LRU（默认 64MB）。
- SVG 作为图片加载时禁用脚本（在 `<img>` 中本就不执行脚本；不要把它注入 `<object>`/`<iframe>`）。

### 5.4 归档外/入归档链接（M4 评估项）

若 M4 开启规范 §9.4/§9.5 的可选能力，须满足 §9.6：

- **信任边界** = 用户打开的本文件夹工作区，或单独打开归档时取其**所在目录**（不含子目录？——取「归档所在目录及其子树」并在设置中可收紧为「仅该目录」）；
- 出归档链接与入归档链接一律**只读**，不触发解压、写入或修改任何归档；
- 自动加载（图片/样式/嵌入）跨出归档**默认关闭**，只能由用户在设置中针对信任边界内开启，边界外永不自动加载；
- 导航前若目标在信任边界外，先弹确认框显示目标绝对路径；
- 不支持时按 unresolved 处理，不得把 `../` 夹在归档根上再在归档内解析。

---

## 6. 编辑模型与保存（生产方）

### 6.1 会话内存模型（Rust）

```rust
pub struct MdzSession {
    pub archive_id: String,
    pub host_path: PathBuf,
    pub open: OpenOutcome,                    // 原始校验结论、入口点、模式、诊断
    pub fingerprint: String,                  // 打开/上次保存时的文件哈希 + mtime，用于冲突检测
    pub manifest: Option<serde_json::Value>,  // preserve_order 的原始 JSON；None = 原归档无 manifest
    pub entries: IndexMap<String, EntrySlot>, // 保留原始顺序
    pub entry_point: String,
    pub mode: Mode,
    pub dirty_docs: BTreeSet<String>,         // 文本被编辑过的 Markdown 条目
    pub added: BTreeSet<String>,              // 新增条目（如插入的图片）
    pub removed: BTreeSet<String>,            // 用户显式删除的条目
    pub conformance: Conformance,             // conforming / recovered / nonconforming
}

pub enum EntrySlot {
    Original { bytes: Arc<Vec<u8>>, method: u8, meta: EntryInfo }, // 未修改：字节原样保留
    Text { text: String, eol: Eol },                               // 已修改的 Markdown（内存文本）
    New { bytes: Vec<u8>, kind: EntryKind },                       // 新增资源
}
```

要点：

- **未修改条目永远保留原始字节**（`Original`），写回时原样拷贝，只有压缩方式与时间戳允许变化（§14.1 修改第 4 条）；
- manifest 以原始 JSON `Value` 持有，所有修改都是对受控字段的**定点覆盖**，未知字段（含已识别对象内部，如 `producer` 里的扩展字段）原封不动（§6.3）；值的语义相等即可，缩进与键顺序允许变化。

### 6.2 保存算法（修改已有归档，Ctrl+S）

```
1. 前置检查：会话是否只读（nonconforming 恢复打开）→ 按 §6.5 处理
2. 汇总变更集：dirty_docs（从编辑器取最新文本）、added、removed、entry_point 是否被显式更改
3. 校验变更后的条目集合：
   a. 新增/改名路径：validate_path（无前导 /、无 . / .. / 空段、无控制或保留字符、不以空格或点结尾、
      非 Windows 保留设备名 CON/PRN/AUX/NUL/COM1-9/LPT1-9）；新路径做 NFC
   b. validate_entry_set：NFC 后无重复、文件不与目录同名；仅大小写不同的两条目 → 警告并阻止（Windows 无法区分）
   c. 只允许 0/8 压缩；不加密；不写符号链接/目录条目
4. 组装 manifest：
   a. 原无 manifest → 新建（§6.3），entryPoint 取打开时解析出的入口（§14.1 修改第 2 条）
   b. 有 manifest → 仅更新受影响字段：modified（对象形式）、entryPoint（仅当入口点被有意更改）、
      producer.application（改为 Flowmd）、title（若为空且用户已设）
   c. 绝不删除未知字段；不写重复成员名
5. 规范化换行：对 dirty_docs 与 manifest 默认写 LF（设置项「保留原换行符」时，dirty 文档保持其原 EOL —— 规范 §12.2 允许的 MAY）；其他条目不动
6. 调 MdzEngine.write（基于原归档做更新，或全量重打包），得到新字节
7. 写出前自检：把新字节交给 MdzEngine.open + validate 跑一遍——
   - 入口点必须仍解析到同一文件（除非本次就是「更改入口点」操作）
   - 无新增 error
   自检不过 → 中止保存，展示诊断，不写磁盘
8. 原子写：同目录临时文件 fsync → 原子替换原文件；失败保留内存脏状态并报错
9. 刷新会话：更新原始字节/指纹/archiveVersion+1；清空 dirty 集合；发事件让前端刷新资源 URL
```

**连续保存的往返保证**（规范 §16.4 提醒「一次保存正常可能掩盖第二次丢数据」）：测试必须覆盖「打开 → 保存 → 重开 → 再保存 → 重开」，逐步比对全部条目字节与 manifest 语义。

### 6.3 Flowmd 写出的 manifest

```json
{
  "spec": { "name": "mdzip-spec", "version": "1.2.0" },
  "producer": {
    "application": { "name": "Flowmd", "version": "1.0.0", "url": "https://example.com/flowmd" },
    "core": { "name": "mdzip-core", "version": "0.1.0", "url": "https://mdzip.org" }
  },
  "title": "项目周报",
  "mode": "document",
  "entryPoint": "index.md",
  "created": { "when": "2026-12-22T03:00:00Z" },
  "modified": { "when": "2026-12-22T03:15:00Z" }
}
```

| 字段 | Flowmd 写法 |
|---|---|
| `spec.name` | 固定 `"mdzip-spec"` |
| `spec.version` | 取所用核心库的规范常量（`mdzip-core 0.1.0` → `"1.2.0"`；该版本与 1.2.2 格式一致），不写不存在的版本号 |
| `producer.application` | `{ name: "Flowmd", version: <应用版本>, url }`（§14.1 创建第 15、17 条） |
| `producer.core` | `{ name: "mdzip-core", version: "0.1.0", url }`（第 16 条） |
| `title` | 优先用户设置；否则首个一级标题；否则文件名去后缀；保证非空字符串 |
| `mode` | 显式写 `"document"` 或 `"project"`（修改归档时保持原值，除非用户显式切换） |
| `entryPoint` | 相对归档根、正斜杠的 `.md` 路径；新建时优先根目录 `index.md`（§14.1 创建第 6 条） |
| `created` / `modified` | 对象形式 `{ "when": <RFC 3339 UTC>, "by"?: {...} }`（§6.1 推荐）；已有的旧式字符串形式在**不修改该字段时原样保留**；读取时两种形式都接受 |
| `author` / `language` / `description` / `license` / `keywords` / `cover` | 仅用户显式填写时写；不改动已有值 |
| 未知字段 | 一律保留（顶层与对象内部递归保留） |

### 6.4 创建新的 `.mdz`

**入口（三个）**

| 入口 | 产物 | 要点 |
|---|---|---|
| 新建并保存为 `.mdz` | 单文档归档 | 内容作为根目录 `index.md`，`mode: "document"` |
| 文件 → 打包为 `.mdz…`（从当前打开的 `.md`） | 单文档归档 + 资源 | 扫描当前文档的图片/链接引用，收集**位于所选根目录内**且存在的本地文件，保持相对路径与原始大小写写入归档；不收集根目录外的文件、不收集未被引用的文件；保存前展示「将打入的文件清单」供确认 |
| 文件 → 从文件夹创建 `.mdz…` | 多文档归档 | 选择根文件夹；扫描 md 与引用资源；让用户选模式：一个整体出版物（`document`）还是多篇独立文档（`project`，manifest 必写 `"mode": "project"`） |

**执行步骤（规范 §16.1 清单）**

1. 收集源 Markdown 与引用资源，生成暂存树（内存中）；
2. Markdown 与 manifest 统一转 UTF-8；新建/纳入的 Markdown 与 manifest 写 LF（来源文件的 CRLF 转换掉；资源文件字节不动）；
3. 校验全部路径（§5.4）；源文件名**不改大小写**（§14.1 创建第 13 条）；Windows 不可移植名（保留设备名、结尾空格/点）给出提示并建议改名（用户确认）；
4. 写 `manifest.json`：`spec.version`、`entryPoint`（必需），`title`、`mode` 推荐必写；`entryPoint` 优先 `index.md`（根目录允许时）；`created`/`modified` 对象形式；
5. 可选写入根目录 `README.md`（默认开启，模板取自规范仓库 `examples/templates/README.sample.md`，说明归档是什么、入口在哪、如何用普通解压工具打开、规范地址）；用户可关；
6. 列出指向归档外的链接（如 `../foo.md`、绝对路径、带 scheme 的除外）作为信息提示告知用户「以下链接不会随归档携带」，**不擅自改写**（§9.6、§16.1 第 7 条）；
7. 生成未加密 ZIP（存储或 DEFLATE），扩展名 `.mdz`，原子写盘；
8. 若来源是 `.md`，原文件保持不变（打包是「另存」语义）。

### 6.5 修改既有归档时的规范对照（§14.1 修改 1–5）

| # | 规范要求 | Flowmd 实现 | 验证方式 |
|---|---|---|---|
| 1 | MUST NOT 改变入口点解析结果或使其不可解析（除非本次修改目的就是改入口点） | 保存前自检断言入口点仍解析到同一条目；删除/重命名入口文档时走独立「更改入口点」流程：先选新入口 → 写 `manifest.entryPoint` → 再执行删除/改名；重命名被其他文档引用的 md 时提示并可选更新引用 | 单测：删入口被拦截；改入口后重开指向新文件 |
| 2 | 原归档无 manifest 时，SHOULD 补写（含 `spec.version` 与修改前解析出的 `entryPoint`） | 首次保存在原无 manifest 的归档上时补写 manifest，并 toast 提示「已补充 manifest.json」 | 单测：手打包归档保存后含 manifest 且入口不变 |
| 3 | MUST 保留 manifest 未知字段 | `serde_json::Value`（`preserve_order`）持有，仅定点改受控字段；含嵌套未知字段 | 单测：含未知字段（顶层、`producer` 内、`author` 内）的 manifest 保存后语义不变 |
| 4 | MUST 原样保留不打算改的条目（路径与内容字节级，含不认识的文件、`AGENTS.md`、未知类型、陌生目录） | `EntrySlot::Original` 原样拷贝字节；仅压缩方式/时间戳可变 | 往返测试：全部未改条目 SHA-256 相等 |
| 5 | 对无法显示的内容 SHOULD 保留并向用户表明其存在 | 资源面板列出全部条目，非预览类型标注「原样保留」；不提供隐式删除 | 手工测试 |

**非一致性归档（`recovered` / `nonconforming`）再次保存**：

- 规范要求：修改不得引入或保留违反 §4、§5.4、§6 的状态；若原归档已有违规（如未知压缩方法、经显式恢复打开的非法路径），要么经用户同意修复（例如用 DEFLATE 重新压缩、为缺失的 `entryPoint` 补写 manifest），要么明确告知「保存后的归档仍不符合规范」；**不得**通过丢弃或改名条目来静默修复；
- Flowmd：保存时弹出「修复并保存 / 按原样保存（仍不符合规范） / 取消」三选一；选修复则列出将执行的修复项（如：补写 manifest、重设 `entryPoint`、重压缩不支持的条目），逐条说明；只读恢复打开（跳过违规条目）的会话默认禁止保存，需要先转为可写修复流程。

### 6.6 冲突、失败与恢复

| 场景 | 行为 |
|---|---|
| 保存前发现磁盘上的 `.mdz` 已被其他程序修改（指纹不符） | 三选一：用当前修改覆盖 / 丢弃内存修改并重载磁盘版本 / 另存为 |
| 保存过程中失败（磁盘满、权限、被占用） | 保留内存脏状态与所有编辑；显示系统错误；临时文件清理；不损坏原文件（原子替换前失败） |
| 应用崩溃时存在未保存修改 | 恢复快照（`%LOCALAPPDATA%\Flowmd\recovery\`）存文档文本与元信息（**不存归档副本**）；下次打开同一归档时提示「有未保存的恢复内容，是否载入」，载入后需用户保存才写回归档 |
| 归档在 Flowmd 打开期间被外部程序改动 | 文件监听事件 → 若当前无未保存修改，提示并重新加载；若有，进入冲突对话框 |
| 只读文件 / 只读介质 | 打开为只读模式，保存时提示另存为 |

---

## 7. 资源管理（归档内的图片与附件）

| 场景 | 设计 |
|---|---|
| 粘贴/拖入图片（`.mdz` 文档） | 读取剪贴板图片字节 → 生成条目路径 `images/<yyyyMMdd-HHmmss>-<slug>.<ext>`（全小写、ASCII 安全字符、NFC、避免保留名；重名追加序号）→ 存入 `added` → 在 Markdown 插入 `![alt](images/xxx.png)`（路径含空格或特殊字符时按需百分号编码）→ 保存时写入归档；支持 png/jpeg/gif/webp/svg/avif |
| 拖入任意文件（PDF、zip 等） | 作为附件条目存入 `attachments/`，插入链接 `[文件名](attachments/文件名.pdf)`；路径含空格时百分号编码 |
| 重命名/移动归档内条目 | 提供显式操作并扫描其他 Markdown 引用，列出需同步修改的链接让用户确认；入口文档的改名按 §6.5 第 1 条流程 |
| 删除条目 | 仅用户显式操作；删除资源前若仍被引用则警告并列出引用位置；不允许删除入口文档（除非走更改入口点流程）；不允许删除 `manifest.json` |
| 清理未引用资源 | 显式菜单命令「清理未引用资源…」：扫描所有 `.md` 的标准链接/图片/HTML `src`/`href`（及清单 `cover`），列出候选（路径、大小），用户勾选确认后移入 `removed`；**绝不自动清理** |
| 未识别/不可预览的条目 | 原样保留；资源面板可见；可另存到磁盘 |
| 归档自带的 CSS | 不自动应用；可显式「应用本文档样式」——先净化：移除 `@import`、外部 `url()`、`expression()`、`behavior`、`-moz-binding`、`position: fixed`、`z-index` 极端值等可能影响程序界面的规则，仅作用于预览 Shadow DOM 内部 |
| 归档内 HTML 的 `src`/`href` | 与 Markdown 链接走同一解析器（§9.3 明确覆盖内嵌 HTML），不因语法不同而绕过 |

---

## 8. 安全设计（规范 §13 对照）

| 规范要求 | Flowmd 落实 |
|---|---|
| §13.1 拒绝会落到归档根之外的条目路径；不得按原名解压，不得静默改名 | 不解压到磁盘；入口校验阶段直接拒绝 `ERR_PATH_INVALID`；资源协议按条目表精确匹配，不接触宿主机路径 |
| §13.1 限制条目数、解压总字节、压缩比 | `Limits` 默认值见 §4 第 1 步；超限 `ERR_LIMIT_EXCEEDED`；解压时按条目声明大小做流式上限校验 |
| §13.1 不跟随符号链接/硬链接/特殊文件 | 检查外部属性中的 Unix 文件类型位与 DOS 属性；发现即列入诊断并跳过，不作为链接解析目标 |
| §13.1 不在重复或冲突条目间做选择 | 报 `ERR_DUPLICATE_PATH` / `ERR_PATH_CONFLICT` 并停止；若用户显式跳过违规条目只读打开，冲突条目全部不显示 |
| §13.1 Windows 大小写/规范化冲突 | 若归档存在仅大小写不同的条目：给 warning；资源面板原样展示；写入新条目时阻止再制造此类冲突 |
| §13.2 不得执行归档内容中的脚本或程序 | 预览 HTML 经 DOMPurify 净化（去 `<script>`、`<iframe>`、`<object>`、`<embed>`、`on*` 属性、`javascript:`/`vbscript:`/`data:text/html` URL）；不执行归档内 JS/CSS 中的行为；CSP 禁止内联脚本 |
| §13.2 外部 URL 打开前提示 | 确认框显示完整 URL；仅放行 `https:`、`http:`、`mailto:`（`http:` 额外提示不安全） |
| §13.2 允许用户关闭外部资源自动加载 | 默认关闭；设置项「加载外部图片」开启后仅放行 `https:`；每文档可临时放行单个 URL |
| §13.2 对超大 Markdown/元数据设置解析限制 | manifest 上限 1MB、单 Markdown 条目上限 32MB（超出提示并拒绝编辑，仅预览截断）；Mermaid/KaTeX 渲染超时保护 |
| §13.3 不包含凭据与无关文件 | 「打包为 .mdz」只收集被引用的、位于所选根目录内的文件；预览清单让用户确认 |
| 自定义协议 | 仅服务已登记 `archiveId`；`nosniff` + `default-src 'none'`；扩展名白名单决定 `Content-Type`；不反射查询参数到响应头 |

---

## 9. 错误码一览（含 Flowmd 自定义）

规范建议码：`ERR_ZIP_INVALID`、`ERR_ZIP_ENCRYPTED`、`ERR_PATH_INVALID`、`ERR_MANIFEST_INVALID`、`ERR_ENTRYPOINT_UNRESOLVED`、`ERR_ENTRYPOINT_INVALID`、`ERR_ENTRYPOINT_MISSING`、`ERR_VERSION_UNSUPPORTED`、`ERR_PATH_CONFLICT`、`ERR_DUPLICATE_PATH`、`ERR_MODE_UNSUPPORTED`、`ERR_LIMIT_EXCEEDED`（行为见 §4.3）。

Flowmd 自定义补充码：

| 码 | 含义 | 处理 |
|---|---|---|
| `ERR_CONTENT_ENCODING` | 入口 Markdown 非 UTF-8 | 报错停止 |
| `ERR_SAVE_CONFLICT` | 保存前发现磁盘文件已被外部修改 | 冲突对话框 |
| `ERR_SAVE_IO` | 原子写失败（磁盘满/权限/占用） | 保留脏状态，提示错误 |
| `ERR_SAVE_SELFCHECK` | 写出前自检失败（入口点不再可解析等） | 中止保存，展示诊断 |
| `ERR_ARCHIVE_TOO_LARGE` | 归档文件超过保护上限 | 报错停止 |

文案原则：错误信息 = **发生了什么**（一句话）+ **为什么**（原因/涉及的条目路径）+ **可以怎么做**（按钮），不把底层异常原文直接抛给用户；诊断列表保留原始细节供排查。

---

## 10. 测试计划

### 10.1 共享一致性 fixtures（必做）

- 引入规范仓库 `mdzip-project/mdzip-spec` 的 `fixtures/`（固定到发布 tag），Rust 测试遍历每个 fixture 的期望结果（错误码 / 警告 / 入口点 / 标题 / 链接解析）；
- 同一批 fixtures 用 `@mdzip/core-js` 在 Node 脚本里再跑一遍，记录两套实现的结论差异（应为零）。

### 10.2 往返属性测试

对每个可用 fixture 与自造样例执行：`打开 → 不修改保存 → 重开 → 再保存 → 重开`，断言：

1. 条目路径集合一致；2. 未修改条目内容 SHA-256 一致；3. 入口点解析结果一致；4. manifest 中所有原有字段语义相等（含未知字段、`created` 两种形式兼容）；5. 第二次保存与第一次保存结果在条目内容上一致（防「第一次掩盖第二次丢数据」）。

### 10.3 场景矩阵（手工 + 自动化）

| 场景 | 期望 |
|---|---|
| 仅 `index.md` 的手打包归档（无 manifest） | 正常打开；保存后补写 manifest，入口仍为 `index.md` |
| 根目录唯一 `notes.md` + `README.md` + `AGENTS.md`（无 manifest） | 入口为 `notes.md`（support 文件被排除） |
| 根目录只有 `README.md`（无 manifest） | 规则 ③ 后半：唯一根级 Markdown 为 support 文件 → 用它 |
| 根目录多个 md、无 `index.md`、无 manifest | `ERR_ENTRYPOINT_UNRESOLVED` → 弹候选列表 |
| manifest `entryPoint: "Index.md"`，实际为 `index.md` | `ERR_ENTRYPOINT_MISSING` + 近匹配提示 "index.md" |
| manifest `entryPoint: "../x.md"` 或 `"images/"` 或 `".md"` 之外的扩展 | `ERR_ENTRYPOINT_INVALID` |
| manifest `mode: "Document"` | `ERR_MODE_UNSUPPORTED`，可显式覆盖 |
| manifest `spec.version: "2.0.0"` | `ERR_VERSION_UNSUPPORTED`，拒绝打开 |
| manifest 无 `spec.version` | 正常打开，提示版本元数据不可用 |
| 图片链接 `images/My%20Pic.png` | 解码一次匹配到 `images/My Pic.png` |
| 链接 `a%2Fb.md` | 解码出 `/` → 未解析 |
| 链接 `%252e%252e/x.md` | 解码一次为字面量 `%2e%2e/x.md`，不当作 `..` |
| 链接 `page.md#heading?text` | 片段 `heading?text`，目标 `page.md` |
| 链接 `../../../Notes.md`（越过根） | 出归档 → 首版未解析（不夹紧到根内） |
| 子目录 `chapters/intro.md` 中 `../images/logo.png` | 解析为 `images/logo.png`，正常显示 |
| project 模式多文档 | 侧边栏树可打开任意文档；跨文档链接可跳转；入口点正确 |
| 加密 ZIP / 压缩方法 9 / 非 ZIP 文件 | 对应错误码 |
| 路径含 `..`、绝对路径、反斜杠、控制字符 | `ERR_PATH_INVALID`，不读取、不改名 |
| NFC 重复路径（`é` 两种写法）与文件/目录同名 | `ERR_DUPLICATE_PATH` / `ERR_PATH_CONFLICT` |
| 符号链接条目 | 不跟随并诊断 |
| ZIP bomb（高压缩比、超大解压） | `ERR_LIMIT_EXCEEDED` |
| 中文/emoji 文件名与资源 | 正常显示、保存后字节保留、新建资源 NFC |

### 10.4 互操作验证

- Flowmd 生成的 `.mdz` 用：改后缀为 `.zip` 用资源管理器打开、MDZip 官网「Try it in your browser」、MDZip VS Code 扩展（若可安装）、`mdzip-core` 的 `validate` 检查，均无错误；
- 官方示例与第三方 `.mdz` 在 Flowmd 中打开显示正常；
- manifest 通过规范仓库的 `schema/manifest-1.2.0.schema.json` 校验。

### 10.5 出口标准（M2 验收）

1. 共享 fixtures 全部通过（消费方错误/警告码、入口点、链接解析）；
2. 往返属性测试全部通过（含连续两次保存）；
3. §10.3 场景矩阵逐项手工确认；
4. §14.1 创建/修改与 §14.2 消费方的 MUST 项逐条勾选完毕（见 §11）。

---

## 11. 规范清单映射（§14.1 / §14.2）

### 11.1 生产方 · 创建（§14.1 第一组）

| # | 要求（简） | 级别 | Flowmd 落实 |
|---|---|---|---|
| 1 | 合法 ZIP（0/8、不加密、UTF-8 路径标志位） | MUST | 核心库写 ZIP；新增非 ASCII 路径由核心设 bit 11；测试断言 |
| 2 | 根目录含 `manifest.json` | MUST | §6.3；所有创建入口统一走同一 builder |
| 3 | 含 `spec.version` | MUST | §6.3 |
| 4 | 含 `entryPoint` 且指向存在的 Markdown | MUST | §6.3、§6.4 步骤 4；写前自检 |
| 5 | 含 `title`、`mode`；project 必须 `"project"` | SHOULD / MUST | §6.3 始终写两者；project 模式由创建向导显式选择 |
| 6 | 入口优先命名 `index.md` | SHOULD | §6.4 步骤 4 |
| 7 | Markdown/JSON 为 UTF-8 | MUST | §6.4 步骤 2；非法 UTF-8 资源不影响（二进制保留） |
| 8 | 新建/修改的 md 与 manifest 写 LF，不改其他文件换行 | SHOULD / SHOULD NOT | §6.2 步骤 5；资源字节不动 |
| 9 | 正斜杠、无 `..`、无控制/保留字符 | MUST | §6.2 步骤 3a 路径校验 |
| 10–11 | （同上） | MUST | 同上 |
| 12 | 路径 NFC；不写重复/空段/文件目录冲突；不建议仅大小写不同；manifest 不写重复成员 | SHOULD / MUST | §6.2 步骤 3a/3b；manifest 由结构化对象序列化，天然无重复键 |
| 13 | 不改变源自内容文件名的大小写 | MUST | §6.4 步骤 3、打包流程保留原始路径 |
| 14 | 收录文档引用的全部资源 | SHOULD | 打包扫描引用；预览待打包清单 |
| 15–17 | 写 `producer.application` / `producer.core` / 可用时写 URL、作者邮箱 | SHOULD | §6.3 |
| — | 只收录归档会用到的文件（§8.3） | SHOULD NOT 收录未用文件 | 打包仅收集被引用且位于根内的文件；用户手选的除外 |

### 11.2 生产方 · 修改（§14.1 第二组）

见 §6.5 表格（5 条逐项映射 + 验证方式）。补充：修改写入的归档不得违反 §4 / §5.4 / §6；原已违规的，经用户同意修复或告知仍不合规（§6.5 末尾）。

### 11.3 消费方（§14.2，1–14）

| # | 要求（简） | 级别 | Flowmd 落实 |
|---|---|---|---|
| 1 | 能读 0/8 压缩方法的条目 | MUST | 核心库；S1 验证；测试 |
| 2 | 按 §5.5 发现入口点；manifest 入口非法/缺失时不静默回退，报对应错误，可显式恢复 | MUST / SHOULD / MAY | §4 步骤 7、§4.3 |
| 3 | 无法唯一确定入口时不得任选；给列表或明确报错 | MUST / SHOULD | §4 步骤 7，`ERR_ENTRYPOINT_UNRESOLVED` 候选列表 |
| 4 | 解析并校验 manifest；忽略未知字段；不要求 manifest 存在 | MUST | §4 步骤 4；§6.1 保留原始 JSON |
| 5 | 已识别且受支持的 mode 按规范解释；不支持的 mode 显式警告回退或失败 | MUST | 两模式均支持；§4 步骤 5 |
| 6 | 未知 mode 不得静默按 document；应报 `ERR_MODE_UNSUPPORTED` | MUST / SHOULD | §4 步骤 5、§4.3 |
| 7 | 无 mode 视为 `document` | MUST | 核心 `manifest_mode` |
| 8 | `cover` 无效或缺失时忽略并可警告 | SHOULD / MAY | §4 步骤 6 |
| 9 | 按 §9.3 解析链接（含百分号解码一次）、按 §5.4.1 匹配（NFC + 大小写敏感） | MUST | §5.1，由核心/自实现解析器统一处理，不在 JS 侧用 `new URL()` 代替 |
| 10 | 违规路径条目：不按原名解压、不静默改名、不在重复/冲突项中做选择 | MUST | §4.3、§8 |
| 11 | 外链/入归档链接不支持时视为未解析；支持时遵守 §9.4–§9.6；不得替换成其他目标 | MUST | 首版未解析；M4 按 §5.4 实施 |
| 12 | 接受 LF 与 CRLF | MUST | 读取直接用文本；编辑器不做强制转换 |
| 13 | `spec.version` 主版本高于支持则拒绝 | MUST | `ERR_VERSION_UNSUPPORTED` |
| 14 | `created` / `modified` 两种形式都接受 | MUST | 解析层兼容对象形式与旧式字符串；写回时不改未触碰的字段 |

---

## 12. 与规范的差距与未来跟进

| 项 | 现状 | 跟进条件 |
|---|---|---|
| 规范新版本（1.3+） | 写死支持主版本 1；忽略未知字段保证向前兼容 | 订阅 `mdzip-spec` 的 CHANGELOG；新次版本发布后跑 fixtures 回归 |
| 归档外/入归档链接（§9.4/§9.5） | 首版未解析 | M4 评估；开启前补齐信任边界与只读约束测试 |
| `documents` 数组、阅读进度、书签等未来扩展（§17） | 不使用；阅读进度/最近位置只存本地（`%APPDATA%`），**不写入归档** | 规范正式定义后再评估 |
| Windows 文件关联 | 注册 `.mdz` 与 `.md` 的「打开方式」候选；是否设为默认由用户在系统中选择 | M1/M5 |
| `mdzip-core` Rust 版本升级 | 0.1.0 | 有新版时用 fixtures 回归后升级；`MdzEngine` 隔离变更 |

---

## 参考资料

- MDZip (.mdz) File Format Specification v1.2.2：https://mdzip.org/spec
- MDZip 官网：https://mdzip.org/
- 规范仓库（含 `SPEC.md`、`fixtures/`、`schema/manifest-1.2.0.schema.json`、模板）：https://github.com/mdzip-project/mdzip-spec
- `mdzip-core`（Rust）文档：https://docs.rs/mdzip-core/latest/mdzip_core/
- `mdzip-core`（Rust）仓库：https://github.com/mdzip-project/mdzip-core-rust
- `@mdzip/core-js`（npm）：https://www.npmjs.com/package/@mdzip/core-js