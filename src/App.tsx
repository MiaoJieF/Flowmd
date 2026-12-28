import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import type { EditorView } from '@codemirror/view';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { AssetsPanel, FileTreePanel, FolderTreePanel, fmtBytes } from './components/ArchivePanels';
import { EditorPane } from './components/EditorPane';
import { Icon, type IconName } from './components/Icon';
import { Preview, type PreviewHandle } from './components/Preview';
import { SettingsDialog } from './components/SettingsDialog';
import { TitleBar } from './components/TitleBar';
import {
  draftList,
  draftRemove,
  draftWrite,
  errorInfo,
  fsCheckAssetCleanup,
  fsListWorkspace,
  fsOpenWithSystem,
  fsReadText,
  fsStat,
  fsTrashPath,
  fsWatchSet,
  fsWriteText,
  localAssetWrite,
  mdzAddBinary,
  mdzAddFiles,
  mdzClose,
  mdzCreateDoc,
  mdzDeleteEntry,
  mdzExportEntry,
  mdzNewProject,
  mdzOpen,
  mdzOpenLinked,
  mdzPackMarkdown,
  mdzReadText,
  mdzRenameEntry,
  mdzResolveHostLink,
  mdzSave,
  mdzSaveAs,
  mdzSetEntryPoint,
  openExternalUrl,
  pandocExport,
  pandocStatus,
  pendingAssetCommit,
  pendingAssetDir,
  pendingAssetDiscard,
  pendingAssetGc,
  pendingAssetWrite,
  startupFiles,
  takePendingOpenFiles,
  type AssetCleanupInfo,
  type DraftRecord,
  type FileStamp,
  type FsChangedPayload,
  type MdzWorkspace,
  type PandocStatus,
  type ReadTextResult,
  type ResolvedHostLink,
  type WorkspaceEntry,
  type WorkspaceInfo,
} from './lib/api';
import {
  getEditorText,
  getTopVisibleLine,
  refreshLivePreview,
  revealLineInEditor,
  scrollEditorToLine,
} from './lib/editor';
import { buildExportHtml, buildPrintFragment, type ExportSource } from './lib/export';
import { suggestHtmlFileName } from './lib/exportPath';
import {
  imageExtFromMime,
  imageTokens,
  markdownAssetRef,
  mdzPasteTarget,
  newPendingId,
  pendingAssetRef,
  referencedPendingFiles,
  rewritePendingRefs,
  uniqueMdzPasteEntry,
} from './lib/imagePaste';
import { renderMarkdown, type AssetResolution, type Heading } from './lib/markdown';
import { isMarkdownEntry } from './lib/mdzLinks';
import { baseName, dirName, normPath, stripExt } from './lib/paths';
import { buildRenderContext } from './lib/renderCtx';
import { applyRichTheme } from './lib/rich';
import {
  DEFAULT_SETTINGS,
  applySettings,
  exportAppearance,
  normalizeSettings,
  resolveTheme,
  type Settings,
} from './lib/settings';

interface TabCursor {
  line: number;
  col: number;
}

type ViewMode = 'live' | 'source' | 'split' | 'read';

interface Tab {
  id: string;
  kind: 'local' | 'mdz';
  title: string;
  /** Local: absolute file path (empty until saved). MDZ: host .mdz path. */
  path: string;
  /** MDZ: inner entry path like `index.md`. Empty for local. */
  entry: string;
  text: string;
  savedText: string;
  dirty: boolean;
  cursor: TabCursor;
  eol: 'lf' | 'crlf';
  encoding: string;
  viewMode: ViewMode;
  archiveId?: string;
  workspace?: MdzWorkspace;
  /** Stable key of this document's crash-recovery draft (see draftKeyFor* helpers). */
  draftKey: string;
  /** How the current clean state was written; `auto` shows as「已自动保存」in the status bar. */
  savedVia?: 'auto' | 'manual';
  /** Local file fingerprint after the last read/write, used to detect external edits. */
  diskStamp?: { size: number; modifiedMs: number };
  /** External modification/deletion detected while the tab is open (M4.2). */
  externalChange?: ExternalChange;
  /** Read-only document opened via a `.mdz` external / into-archive link (M4.3). */
  readOnly?: boolean;
  /** Local unsaved tab: id of its temporary pasted-image folder under pending-assets/. */
  pendingId?: string;
  /** Local tab: absolute pending-assets directory used to resolve placeholder image refs. */
  pendingDir?: string;
}

interface ExternalChange {
  kind: 'modified' | 'deleted';
  diskText?: string;
  eol?: 'lf' | 'crlf';
  encoding?: string;
  size?: number;
  modifiedMs?: number;
}

/** Extra optional fields accepted by addTab when restoring drafts / reopening tabs. */
type NewTab = Omit<Tab, 'id' | 'dirty' | 'cursor'> & { dirty?: boolean; cursor?: TabCursor };

/** Recovery draft payload persisted as JSON in the app-data `recovery/` directory. */
interface DraftPayload {
  version: 1;
  kind: 'local' | 'mdz';
  title: string;
  path: string;
  entry: string;
  text: string;
  eol: 'lf' | 'crlf';
  encoding: string;
  viewMode: ViewMode;
  cursor?: TabCursor;
  /** Unsaved local tab: pending-assets id so pasted images survive crash recovery. */
  pendingId?: string;
  updatedAt: number;
}

interface RecoveredDraft {
  key: string;
  data: DraftPayload;
  /** Current on-disk text for named local files (baseline to diff the draft against). */
  diskText?: string;
}

const DRAFT_DEBOUNCE_MS = 500;
const AUTOSAVE_DEBOUNCE_MS = 1500;

interface ChoiceOption {
  label: string;
  value: string;
  primary?: boolean;
  danger?: boolean;
}

type ModalState =
  | {
      kind: 'error';
      title: string;
      message: string;
      code?: string;
    }
  | {
      kind: 'confirm';
      title: string;
      message: string;
      confirmLabel?: string;
      resolve: (ok: boolean) => void;
    }
  | {
      kind: 'choice';
      title: string;
      message: string;
      options: ChoiceOption[];
      cancellable: boolean;
      /** Horizontal footer layout with a left-aligned danger action and a file list. */
      inline?: boolean;
      files?: string[];
      resolve: (value: string | null) => void;
    }
  | {
      kind: 'prompt';
      title: string;
      message: string;
      initialValue: string;
      placeholder?: string;
      confirmLabel?: string;
      /** Returns an error message to show inline, or null when the value is accepted. */
      validate: (value: string) => string | null;
      resolve: (value: string | null) => void;
    }
  | { kind: 'settings' };

interface PromptOptions {
  title: string;
  message: string;
  initialValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  validate?: (value: string) => string | null;
}

/** Append `.md` when the user typed a bare file name; keep any explicit extension. */
function normalizeDocEntry(raw: string): string {
  const t = raw.trim();
  const name = t.slice(t.lastIndexOf('/') + 1);
  return /\.[A-Za-z0-9]+$/.test(name) ? t : `${t}.md`;
}

/** Conflict of an entry path with the archive's current entries (optionally ignoring one entry). */
function conflictError(path: string, ws: MdzWorkspace, ignoreEntry = ''): string | null {
  const lower = path.toLowerCase();
  const ignore = ignoreEntry.toLowerCase();
  if (ws.entries.some((e) => e.path.toLowerCase() === lower && e.path.toLowerCase() !== ignore)) {
    return `归档内已存在「${path}」`;
  }
  if (ws.entries.some((e) => e.path.toLowerCase().startsWith(`${lower}/`))) {
    return `归档内已有同名目录「${path}」`;
  }
  // Parent directories must not collide with an existing file entry.
  const segs = lower.split('/');
  for (let i = 1; i < segs.length; i++) {
    const prefix = segs.slice(0, i).join('/');
    if (ws.entries.some((e) => e.path.toLowerCase() === prefix && e.path.toLowerCase() !== ignore)) {
      return `归档内已有同名文件「${prefix}」，不能用作目录`;
    }
  }
  return null;
}

/** Client-side checks for a Markdown document path inside an archive; mirrors the backend rules. */
function validateDocEntry(raw: string, ws: MdzWorkspace, ignoreEntry = ''): string | null {
  const t = raw.trim();
  if (!t) return '请输入文档路径';
  if (t.includes('\\')) return '请使用 / 作为目录分隔符';
  if (t.includes(':')) return '路径不能包含冒号';
  if (t.startsWith('/')) return '请使用归档内的相对路径（不要以 / 开头）';
  if (t.endsWith('/')) return '请以文件名结尾，例如 notes/新文档.md';
  const segs = t.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return '路径不能包含空目录名、. 或 ..';
  if (segs[0].toLowerCase() === 'manifest.json') return 'manifest.json 是归档清单，不能用作文档名';
  const finalPath = normalizeDocEntry(t);
  const fname = finalPath.slice(finalPath.lastIndexOf('/') + 1);
  if (!/\.(md|markdown)$/i.test(fname)) return '仅支持 Markdown 文档（.md / .markdown）';
  return conflictError(finalPath, ws, ignoreEntry);
}

/** Client-side checks for a resource (non-Markdown) entry path inside an archive. */
function validateAssetEntry(raw: string, ws: MdzWorkspace, fromEntry: string): string | null {
  const t = raw.trim();
  if (!t) return '请输入条目的新路径';
  if (t.includes('\\')) return '请使用 / 作为目录分隔符';
  if (t.includes(':')) return '路径不能包含冒号';
  if (t.startsWith('/')) return '请使用归档内的相对路径（不要以 / 开头）';
  if (t.endsWith('/')) return '请以文件名结尾，例如 assets/images/封面.png';
  const segs = t.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return '路径不能包含空目录名、. 或 ..';
  if (segs[0].toLowerCase() === 'manifest.json') return 'manifest.json 是归档清单，不能重命名';
  const fname = segs[segs.length - 1];
  if (/\.(md|markdown)$/i.test(fname)) return '资源不能改成 Markdown 扩展名（.md / .markdown），否则会被当作文档';
  return conflictError(t, ws, fromEntry);
}

/** Normalize the target-directory input when adding files: '' (archive root) or `a/b` without trailing slash. */
function normalizeDirInput(raw: string): string {
  let t = raw.trim();
  while (t.endsWith('/')) t = t.slice(0, -1);
  return t === '.' ? '' : t;
}

/** Client-side checks for the target directory applied when adding local files to an archive. */
function validateAddTarget(raw: string, ws: MdzWorkspace, sourcePaths: string[]): string | null {
  const t = raw.trim();
  if (t !== '' && t !== '.') {
    if (t.includes('\\')) return '请使用 / 作为目录分隔符';
    if (t.includes(':')) return '目录路径不能包含冒号';
    if (t.startsWith('/')) return '请使用归档内的相对目录（不要以 / 开头）';
    const segs = t.replace(/\/+$/, '').split('/');
    if (segs.some((s) => s === '' || s === '.' || s === '..')) return '目录路径不能包含空段、. 或 ..';
    let prefix = '';
    for (const s of segs) {
      prefix = prefix ? `${prefix}/${s}` : s;
      if (ws.entries.some((e) => e.path.toLowerCase() === prefix.toLowerCase())) {
        return `归档内已有同名文件「${prefix}」，不能用作目录`;
      }
    }
  }
  const dir = normalizeDirInput(t);
  const existing = new Set(ws.entries.map((e) => e.path.toLowerCase()));
  const seen = new Set<string>();
  for (const p of sourcePaths) {
    const name = baseName(p);
    if (!name) return `无法识别文件名：${p}`;
    const target = dir ? `${dir}/${name}` : name;
    if (target.toLowerCase() === 'manifest.json') return 'manifest.json 是归档清单，不能作为文件名';
    const lower = target.toLowerCase();
    if (seen.has(lower)) return `所选文件中有两个同名文件「${name}」，请分次放到不同目录`;
    seen.add(lower);
    if (existing.has(lower)) return `归档内已存在「${target}」`;
  }
  return null;
}

/** FNV-1a hash → short base-36 string, used to derive draft keys from file paths. */
function hashKey(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function draftKeyForFile(path: string): string {
  return `f-${hashKey(normPath(path).replace(/\\/g, '/').toLowerCase())}`;
}

function draftKeyForMdz(path: string, entry: string): string {
  return `m-${hashKey(`${normPath(path).replace(/\\/g, '/').toLowerCase()}::${entry}`)}`;
}

function parseDraftPayload(payload: string): DraftPayload | null {
  try {
    const d = JSON.parse(payload) as Partial<DraftPayload>;
    if (!d || d.version !== 1 || typeof d.text !== 'string' || typeof d.title !== 'string') return null;
    const kind = d.kind === 'mdz' ? 'mdz' : 'local';
    const cursor =
      d.cursor &&
      typeof d.cursor.line === 'number' &&
      typeof d.cursor.col === 'number' &&
      Number.isFinite(d.cursor.line) &&
      Number.isFinite(d.cursor.col)
        ? { line: Math.max(1, Math.floor(d.cursor.line)), col: Math.max(1, Math.floor(d.cursor.col)) }
        : undefined;
    return {
      version: 1,
      kind,
      title: d.title || '未命名.md',
      path: typeof d.path === 'string' ? d.path : '',
      entry: typeof d.entry === 'string' ? d.entry : '',
      text: d.text,
      eol: d.eol === 'crlf' ? 'crlf' : 'lf',
      encoding: typeof d.encoding === 'string' && d.encoding ? d.encoding : 'UTF-8',
      viewMode:
        d.viewMode === 'source' || d.viewMode === 'split' || d.viewMode === 'read' ? d.viewMode : 'live',
      cursor,
      pendingId:
        typeof d.pendingId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(d.pendingId) ? d.pendingId : undefined,
      updatedAt: typeof d.updatedAt === 'number' && Number.isFinite(d.updatedAt) ? d.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Preferences (persisted in localStorage)
// ---------------------------------------------------------------------------

const PREFS_KEY = 'flowmd.prefs.v1';

type SidebarView = 'outline' | 'files' | 'assets';

interface Prefs {
  /** Bumped when the default accent changes so old default-blue prefs migrate once. */
  prefsVersion?: number;
  sidebarOpen: boolean;
  splitRatio: number;
  loadRemoteImages: boolean;
  sidebarView: SidebarView;
  settings: Settings;
  workspaceFolder: string;
  /** True once the user has closed the welcome tab or opened/created their own document. */
  welcomeDismissed: boolean;
}

function loadPrefs(): Prefs {
  const fallback: Prefs = {
    sidebarOpen: true,
    splitRatio: 0.5,
    loadRemoteImages: false,
    sidebarView: 'outline',
    settings: { ...DEFAULT_SETTINGS },
    workspaceFolder: '',
    welcomeDismissed: false,
  };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<Prefs>;
    const ratio = typeof p.splitRatio === 'number' && Number.isFinite(p.splitRatio) ? p.splitRatio : 0.5;
    const view: SidebarView = p.sidebarView === 'files' || p.sidebarView === 'assets' ? p.sidebarView : 'outline';
    const settings = normalizeSettings(p.settings);
    if (p.prefsVersion !== 2 && settings.accent === 'blue') settings.accent = 'graphite';
    return {
      sidebarOpen: p.sidebarOpen !== false,
      splitRatio: Math.min(0.75, Math.max(0.25, ratio)),
      loadRemoteImages: p.loadRemoteImages === true,
      sidebarView: view,
      settings,
      workspaceFolder: typeof p.workspaceFolder === 'string' ? normPath(p.workspaceFolder) : '',
      welcomeDismissed: p.welcomeDismissed === true,
    };
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Welcome document
// ---------------------------------------------------------------------------

const WELCOME_TEXT = `# 欢迎使用 Flowmd

Flowmd 是一款本地优先的 Markdown 编辑器：**实时预览**、**源码**、**分栏**、**阅读** 四种视图随你切换，并额外支持 **MDZip（.mdz）** 归档格式。

## 四种视图

- **实时预览**（\`Ctrl+1\`）：Typora 风格，光标所在的块显示 Markdown 源码，其余照常渲染；普通正文按 \`Enter\` 自动分段，\`Shift+Enter\` 在段内插入 \`<br/>\` 换行。
- **源码**（\`Ctrl+2\`）：带行号的纯 Markdown 编辑器。
- **分栏**（\`Ctrl+3\`）：左边写 Markdown，右边实时渲染，双向同步滚动。
- **阅读**（\`Ctrl+4\`）：沉浸式阅读视图，隐藏工具栏、标签栏、侧栏与状态栏，只保留正文和标题栏；鼠标移到窗口顶部会滑出工具栏与标签栏，按 \`Esc\` 退出阅读回到之前的编辑视图。

## 常用快捷键

| 操作 | 快捷键 |
| --- | --- |
| 新建 / 打开 / 保存 | \`Ctrl+N\` / \`Ctrl+O\` / \`Ctrl+S\` |
| 另存为 | \`Ctrl+Shift+S\` |
| 关闭当前标签 | \`Ctrl+W\` |
| 切换实时预览 / 源码 | \`Ctrl+/\` |
| 切换分栏 | \`Ctrl+\\\` |
| 切换阅读模式 / 退出阅读 | \`Ctrl+4\` / \`Esc\` |
| 切换标签页 | \`Ctrl+Tab\` / \`Ctrl+Shift+Tab\` |
| 焦点模式 / 打字机模式 | \`F8\` / \`F9\` |
| 打开设置 | \`Ctrl+,\` |

## 写作与保存

- **焦点模式**（\`F8\`）：淡化当前段落以外的内容，只留下正在写的那一段。
- **打字机模式**（\`F9\`）：光标所在行始终保持在编辑区垂直中央。
- **Typora 风格换行**：实时预览的普通正文按 \`Enter\` 自动插入段落空行，按 \`Shift+Enter\` 在段内硬换行；列表、引用、代码块、表格、公式与源码模式保持原有 Markdown 行为。
- **自动保存**：已保存到磁盘的 \`.md\` 文档在停止输入约 1.5 秒后自动写盘，状态栏显示「已自动保存」；可在设置中关闭。
- **崩溃恢复**：未保存的修改会以防抖草稿写到本机，异常退出后重新打开 Flowmd 会询问是否恢复。

## MDZip（.mdz）

MDZip 是一种 ZIP 容器归档：把多篇 Markdown 和图片资源打包成一个 \`.mdz\` 文件，内部用 \`manifest.json\` 声明入口、标题与浏览顺序。用工具栏的 **打包为 .mdz** 可把当前文档和它引用的本地图片一并打包。

打开归档后，左侧侧栏会多出 **大纲 / 文件 / 资源** 三个页签：

- **文件**：按目录树列出归档里的全部 Markdown 文档（★ 为入口文档），点击即可打开。
- **资源**：列出图片等非文档条目，图片显示缩略图，点右侧按钮可导出到磁盘。
- 工具栏的 **另存为** 可以把整个归档复制到新位置。

> 提示：所有文件都只保存在你的电脑上，Flowmd 不会上传任何内容。

## 开始吧

- 在左侧写点什么，或者按 \`Ctrl+O\` 打开你已有的 \`.md\` / \`.mdz\` 文件。
- 拖动分栏中间的竖线可调整比例，双击恢复 50 / 50。
- 打开文档后，左侧大纲会随光标位置高亮当前章节。
- 点工具栏右侧的齿轮（或按 \`Ctrl+,\`）打开设置：切换浅色 / 深色 / 暖纸主题、强调色、字号、字体、行号与正文宽度，选择会自动保存。
`;

/** Identity string for a tab's render context; changes trigger a preview / live-widget rebuild. */
function renderContextKey(tab: Tab, loadRemoteImages: boolean): string {
  const ws = tab.workspace;
  const archive = ws
    ? `${ws.archiveId}:${ws.hostPath}:${ws.archiveVersion}:${ws.entries.length}:${ws.recoveryNote ?? ''}`
    : '';
  return `${tab.kind}|${tab.path}|${tab.entry}|${loadRemoteImages ? 1 : 0}|${archive}|${tab.pendingId ?? ''}:${tab.pendingDir ?? ''}`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取剪贴板图片失败'));
    reader.onload = () => {
      const s = typeof reader.result === 'string' ? reader.result : '';
      const comma = s.indexOf(',');
      if (comma < 0) reject(new Error('读取剪贴板图片失败'));
      else resolve(s.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export default function App() {
  const prefs0 = useRef<Prefs | null>(null);
  if (prefs0.current === null) {
    prefs0.current = loadPrefs();
    // Apply the saved theme before first paint so a dark-theme user never sees a white flash.
    applySettings(prefs0.current.settings);
  }

  const [tabs, setTabs] = useState<Tab[]>(() =>
    prefs0.current!.welcomeDismissed
      ? []
      : [
          {
            id: 't1',
            kind: 'local',
            title: '欢迎.md',
            path: '',
            entry: '',
            text: WELCOME_TEXT,
            savedText: WELCOME_TEXT,
            dirty: false,
            cursor: { line: 1, col: 1 },
            eol: 'lf',
            encoding: 'UTF-8',
            viewMode: 'live',
            draftKey: 'u-welcome',
          },
        ],
  );
  const [activeId, setActiveId] = useState<string | null>(() => (prefs0.current!.welcomeDismissed ? null : 't1'));
  const [welcomeDismissed, setWelcomeDismissed] = useState(prefs0.current.welcomeDismissed);
  const [sidebarOpen, setSidebarOpen] = useState(prefs0.current.sidebarOpen);
  const [sidebarView, setSidebarView] = useState<SidebarView>(prefs0.current.sidebarView);
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [folderWs, setFolderWs] = useState<WorkspaceInfo | null>(null);
  const [workspaceFolder, setWorkspaceFolder] = useState<string>(prefs0.current.workspaceFolder);
  const [exportingEntry, setExportingEntry] = useState<string | null>(null);
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [splitRatio, setSplitRatio] = useState(prefs0.current.splitRatio);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [loadRemoteImages, setLoadRemoteImages] = useState(prefs0.current.loadRemoteImages);
  const [settings, setSettings] = useState<Settings>(prefs0.current.settings);
  const [toast, setToast] = useState<string | null>(null);
  const [previewTopLine, setPreviewTopLine] = useState(1);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [pandocInfo, setPandocInfo] = useState<PandocStatus | null>(null);
  const [exporting, setExporting] = useState(false);

  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;
  const welcomeDismissedRef = useRef(prefs0.current.welcomeDismissed);
  const loadRemoteRef = useRef(loadRemoteImages);
  loadRemoteRef.current = loadRemoteImages;
  const modalRef = useRef<ModalState | null>(null);
  modalRef.current = modal;
  const editorViewRef = useRef<EditorView | null>(null);
  const previewRef = useRef<PreviewHandle>(null);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const outlineListRef = useRef<HTMLDivElement>(null);
  /** Which pane currently drives split scroll sync, and when it last moved. */
  const syncRef = useRef<{ owner: 'editor' | 'preview' | null; time: number }>({ owner: null, time: 0 });
  const tabSeqRef = useRef(1);
  const lastModeRef = useRef<'live' | 'source'>('live');
  /** View to return to when leaving reading mode (per active tab). */
  const readReturnModeRef = useRef<ViewMode>('live');
  const toastTimerRef = useRef<number | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const exportingRef = useRef(false);
  const closePromptRef = useRef(false);
  const untitledSeqRef = useRef(0);
  /** Per-tab debounce timers for draft writes and auto-save. */
  const draftTimersRef = useRef(new Map<string, number>());
  const autosaveTimersRef = useRef(new Map<string, number>());
  /** Draft keys this session has written (used to clean up stale drafts). */
  const draftedKeysRef = useRef<Set<string>>(new Set());
  /** Last text / draft key the scheduler saw for each tab (detects real edits vs. cursor-only updates). */
  const trackedTabsRef = useRef(new Map<string, { text: string; draftKey: string }>());
  const autoSavingRef = useRef<Set<string>>(new Set());
  const lastAutoFailRef = useRef(new Map<string, string>());
  const recoveryRanRef = useRef(false);
  /** Startup-file opening waits for the draft scan + recovery prompt so restore and open never race. */
  const recoveryGateRef = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null);
  if (!recoveryGateRef.current) {
    let resolveGate!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    recoveryGateRef.current = { promise, resolve: resolveGate };
  }
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const folderWsRef = useRef<WorkspaceInfo | null>(null);
  folderWsRef.current = folderWs;
  const workspaceFolderRef = useRef(workspaceFolder);
  workspaceFolderRef.current = workspaceFolder;
  const externalCheckingRef = useRef<Set<string>>(new Set());
  /** Per-tab pending-assets ids created while the tab is still untitled. */
  const pendingIdsRef = useRef<Map<string, string>>(new Map());
  const pasteSeqRef = useRef(0);
  /** Serialize clipboard-image pastes so concurrent writes never race archive/tab state. */
  const pasteQueueRef = useRef<Promise<unknown>>(Promise.resolve());

  const active = useMemo(() => tabs.find((t) => t.id === activeId) ?? null, [tabs, activeId]);
  const mode: ViewMode = active?.viewMode ?? 'live';

  // Persist UI preferences.
  useEffect(() => {
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          prefsVersion: 2,
          sidebarOpen,
          splitRatio,
          loadRemoteImages,
          sidebarView,
          settings,
          workspaceFolder: workspaceFolder || undefined,
          welcomeDismissed,
        }),
      );
    } catch {
      /* storage unavailable — ignore */
    }
  }, [sidebarOpen, splitRatio, loadRemoteImages, sidebarView, settings, workspaceFolder, welcomeDismissed]);

  // Apply theme / typography settings to the document root.
  useEffect(() => {
    applySettings(settings);
    applyRichTheme(resolveTheme(settings.theme) === 'dark');
  }, [settings]);

  // Restore the last folder workspace from preferences (silently).
  useEffect(() => {
    const saved = workspaceFolderRef.current;
    if (!saved) return;
    let cancelled = false;
    fsListWorkspace(saved)
      .then((info) => {
        if (!cancelled) setFolderWs(info);
      })
      .catch(() => {
        if (!cancelled) setWorkspaceFolder('');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Follow the OS colour scheme while theme === 'system'.
  useEffect(() => {
    if (settings.theme !== 'system') return;
    let mq: MediaQueryList;
    try {
      mq = window.matchMedia('(prefers-color-scheme: dark)');
    } catch {
      return;
    }
    const onChange = () => {
      applySettings(settings);
      applyRichTheme(mq.matches);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [settings]);

  const updateSettings = useCallback(
    (patch: Partial<Settings> | ((prev: Settings) => Partial<Settings>)) => {
      setSettings((prev) => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }));
    },
    [],
  );

  const resetSettings = useCallback(() => {
    setSettings({ ...DEFAULT_SETTINGS });
  }, []);

  const openSettings = useCallback(() => {
    setModal({ kind: 'settings' });
  }, []);

  const toggleDir = useCallback((key: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const previewCtxKey = useMemo(
    () => (active ? renderContextKey(active, loadRemoteImages) : `none|${loadRemoteImages ? 1 : 0}`),
    [active, loadRemoteImages],
  );

  // -------------------------------------------------------------------------
  // Toast & modal helpers
  // -------------------------------------------------------------------------

  const currentTextOf = useCallback((tab: Tab): string => {
    if (tab.id === activeIdRef.current && editorViewRef.current) {
      return getEditorText(editorViewRef.current);
    }
    return tab.text;
  }, []);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2600);
  }, []);

  const toggleFocusMode = useCallback(() => {
    updateSettings((prev) => ({ focusMode: !prev.focusMode }));
    showToast(settingsRef.current.focusMode ? '焦点模式已关闭' : '焦点模式已开启（F8）');
  }, [showToast, updateSettings]);

  const toggleTypewriterMode = useCallback(() => {
    updateSettings((prev) => ({ typewriterMode: !prev.typewriterMode }));
    showToast(settingsRef.current.typewriterMode ? '打字机模式已关闭' : '打字机模式已开启（F9）');
  }, [showToast, updateSettings]);

  const askError = useCallback((title: string, e: unknown) => {
    const { code, message } = errorInfo(e);
    setModal({ kind: 'error', title, message, code });
  }, []);

  const askConfirm = useCallback((title: string, message: string, confirmLabel?: string) => {
    return new Promise<boolean>((resolve) => {
      setModal({
        kind: 'confirm',
        title,
        message,
        confirmLabel,
        resolve: (ok) => {
          setModal(null);
          resolve(ok);
        },
      });
    });
  }, []);

  const askChoice = useCallback(
    (
      title: string,
      message: string,
      options: ChoiceOption[],
      cancellable = true,
      extra?: { inline?: boolean; files?: string[] },
    ) => {
      return new Promise<string | null>((resolve) => {
        setModal({
          kind: 'choice',
          title,
          message,
          options,
          cancellable,
          inline: extra?.inline,
          files: extra?.files,
          resolve: (value) => {
            setModal(null);
            resolve(value);
          },
        });
      });
    },
    [],
  );

  const askPrompt = useCallback((opts: PromptOptions) => {
    return new Promise<string | null>((resolve) => {
      setModal({
        kind: 'prompt',
        title: opts.title,
        message: opts.message,
        initialValue: opts.initialValue ?? '',
        placeholder: opts.placeholder,
        confirmLabel: opts.confirmLabel,
        validate: opts.validate ?? (() => null),
        resolve: (value) => {
          setModal(null);
          resolve(value);
        },
      });
    });
  }, []);

  /** Remove a recovery draft on the backend and forget that we wrote it. */
  const clearDraftFor = useCallback((key: string) => {
    if (!key) return;
    draftedKeysRef.current.delete(key);
    void draftRemove(key).catch(() => undefined);
  }, []);

  const cancelPendingTimers = useCallback((tabId: string) => {
    const d = draftTimersRef.current.get(tabId);
    if (d !== undefined) {
      window.clearTimeout(d);
      draftTimersRef.current.delete(tabId);
    }
    const a = autosaveTimersRef.current.get(tabId);
    if (a !== undefined) {
      window.clearTimeout(a);
      autosaveTimersRef.current.delete(tabId);
    }
  }, []);

  // -------------------------------------------------------------------------
  // Folder workspace (M4.2): open / refresh / close + external change watcher
  // -------------------------------------------------------------------------

  const fetchStamp = useCallback(async (path: string) => {
    try {
      const st = await fsStat(path);
      return st.exists ? { size: st.size, modifiedMs: st.modifiedMs } : undefined;
    } catch {
      return undefined;
    }
  }, []);

  const loadFolderWorkspace = useCallback(
    async (dir: string, opts?: { silent?: boolean }) => {
      const info = await fsListWorkspace(dir);
      setFolderWs(info);
      setWorkspaceFolder(normPath(info.path));
      if (!opts?.silent) {
        setSidebarOpen(true);
        setSidebarView('files');
        const total = info.markdownCount + info.mdzCount;
        showToast(
          total > 0
            ? `已打开文件夹 ${info.name}（${total} 项）`
            : `已打开文件夹 ${info.name}（未发现 .md / .mdz）`,
        );
      }
      return info;
    },
    [showToast],
  );

  const handleOpenFolder = useCallback(async () => {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: '打开文件夹作为工作区',
      });
      if (!picked || Array.isArray(picked)) return;
      await loadFolderWorkspace(picked);
    } catch (e) {
      askError('无法打开文件夹', e);
    }
  }, [askError, loadFolderWorkspace]);

  const refreshFolderWorkspace = useCallback(async () => {
    const cur = folderWsRef.current;
    if (!cur) return;
    try {
      await loadFolderWorkspace(cur.path, { silent: true });
      showToast('已刷新文件树');
    } catch (e) {
      showToast(`刷新文件树失败：${errorInfo(e).message}`);
    }
  }, [loadFolderWorkspace, showToast]);

  const handleCloseFolder = useCallback(() => {
    setFolderWs(null);
    setWorkspaceFolder('');
    showToast('已关闭文件夹工作区');
  }, [showToast]);

  /** Replace a local tab's contents with the current on-disk version. */
  const applyDiskToTab = useCallback(
    (tabId: string, disk: ReadTextResult, stamp: { size: number; modifiedMs: number } | undefined, toastMsg?: string) => {
      const before = tabsRef.current.find((t) => t.id === tabId);
      if (before) {
        cancelPendingTimers(tabId);
        clearDraftFor(before.draftKey);
      }
      const lines = disk.text.split('\n').length;
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                text: disk.text,
                savedText: disk.text,
                dirty: false,
                eol: disk.eol,
                encoding: disk.encoding,
                diskStamp: stamp,
                externalChange: undefined,
                savedVia: undefined,
                cursor: { line: Math.min(t.cursor.line, Math.max(1, lines)), col: 1 },
              }
            : t,
        ),
      );
      if (toastMsg) showToast(toastMsg);
    },
    [cancelPendingTimers, clearDraftFor, showToast],
  );

  const reloadTabFromDisk = useCallback(
    async (tabId: string): Promise<boolean> => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || tab.kind !== 'local' || !tab.path) return false;
      try {
        const disk = await fsReadText(tab.path);
        const st = await fsStat(tab.path);
        applyDiskToTab(
          tabId,
          disk,
          st.exists ? { size: st.size, modifiedMs: st.modifiedMs } : undefined,
          `已加载磁盘版本：${baseName(tab.path)}`,
        );
        return true;
      } catch (e) {
        showToast(`无法读取磁盘文件：${errorInfo(e).message}`);
        return false;
      }
    },
    [applyDiskToTab, showToast],
  );

  /** Acknowledge the external version but keep my unsaved text (next save overwrites). */
  const keepLocalVersion = useCallback(
    (tabId: string) => {
      setTabs((prev) =>
        prev.map((t) => {
          if (t.id !== tabId || !t.externalChange) return t;
          const ec = t.externalChange;
          if (ec.kind === 'modified' && ec.diskText !== undefined) {
            return {
              ...t,
              savedText: ec.diskText,
              dirty: t.text !== ec.diskText,
              diskStamp:
                ec.size !== undefined && ec.modifiedMs !== undefined
                  ? { size: ec.size, modifiedMs: ec.modifiedMs }
                  : undefined,
              externalChange: undefined,
              savedVia: undefined,
            };
          }
          return { ...t, externalChange: undefined, diskStamp: undefined };
        }),
      );
      showToast('已保留当前内容；下次保存将写入磁盘');
    },
    [showToast],
  );

  const handleExternalFileChange = useCallback(
    async (rawPath: string) => {
      const path = normPath(rawPath);
      const tab = tabsRef.current.find((t) => t.kind === 'local' && t.path === path);
      if (!tab || tab.readOnly) return;
      if (externalCheckingRef.current.has(tab.id)) return;
      externalCheckingRef.current.add(tab.id);
      try {
        let disk: ReadTextResult | null = null;
        let st: FileStamp | null = null;
        try {
          disk = await fsReadText(path);
          st = await fsStat(path);
        } catch {
          disk = null;
        }
        const now = tabsRef.current.find((t) => t.id === tab.id);
        if (!now || now.path !== path) return;
        const stamp = st && st.exists ? { size: st.size, modifiedMs: st.modifiedMs } : undefined;

        if (!disk) {
          if (now.externalChange?.kind === 'deleted') return;
          setTabs((prev) =>
            prev.map((t) => (t.id === tab.id ? { ...t, externalChange: { kind: 'deleted' } } : t)),
          );
          showToast(`文件已在外部被移动或删除：${baseName(path)}`);
          return;
        }

        if (disk.text === now.savedText && disk.text === now.text) {
          const stampChanged =
            !!stamp && (!now.diskStamp || now.diskStamp.size !== stamp.size || now.diskStamp.modifiedMs !== stamp.modifiedMs);
          if (now.externalChange || stampChanged) {
            setTabs((prev) =>
              prev.map((t) => (t.id === tab.id ? { ...t, diskStamp: stamp, externalChange: undefined } : t)),
            );
          }
          return;
        }

        if (!now.dirty) {
          if (disk.text === now.text) {
            setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, diskStamp: stamp } : t)));
            return;
          }
          applyDiskToTab(tab.id, disk, stamp, `已重新加载外部修改：${baseName(path)}`);
          return;
        }

        // Dirty tab: if disk matches our unsaved text, just keep editing.
        if (disk.text === currentTextOf(now)) return;
        // Disk returned to the exact baseline we loaded: the external change was reverted.
        if (disk.text === now.savedText) {
          if (now.externalChange) {
            setTabs((prev) =>
              prev.map((t) => (t.id === tab.id ? { ...t, externalChange: undefined, diskStamp: stamp } : t)),
            );
          }
          return;
        }
        if (now.externalChange?.kind === 'modified' && now.externalChange.diskText === disk.text) return;
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id
              ? {
                  ...t,
                  externalChange: {
                    kind: 'modified',
                    diskText: disk.text,
                    eol: disk.eol,
                    encoding: disk.encoding,
                    size: stamp?.size,
                    modifiedMs: stamp?.modifiedMs,
                  },
                }
              : t,
          ),
        );
        showToast(`检测到外部修改：${baseName(path)}`);
      } finally {
        externalCheckingRef.current.delete(tab.id);
      }
    },
    [applyDiskToTab, currentTextOf, showToast],
  );

  // M4.2: register open local files + the folder workspace with the Rust watcher.
  const watchPathsKey = useMemo(
    () =>
      tabs
        .filter((t) => t.kind === 'local' && t.path && !t.readOnly)
        .map((t) => t.path)
        .sort()
        .join('\n'),
    [tabs],
  );
  const watchFolderPath = folderWs?.path ?? null;

  useEffect(() => {
    const files = watchPathsKey ? watchPathsKey.split('\n') : [];
    fsWatchSet(files, watchFolderPath).catch(() => undefined);
  }, [watchPathsKey, watchFolderPath]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let refreshTimer = 0;
    listen<FsChangedPayload>('fs:changed', (event) => {
      if (disposed) return;
      const payload = event.payload;
      if (payload.workspaceChanged && folderWsRef.current) {
        if (refreshTimer) window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(() => {
          const cur = folderWsRef.current;
          if (!cur) return;
          fsListWorkspace(cur.path)
            .then((info) => setFolderWs(info))
            .catch((e) => showToast(`文件树刷新失败：${errorInfo(e).message}`));
        }, 150);
      }
      for (const f of payload.files ?? []) void handleExternalFileChange(f);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      if (refreshTimer) window.clearTimeout(refreshTimer);
      unlisten?.();
    };
  }, [handleExternalFileChange, showToast]);

  // -------------------------------------------------------------------------
  // Tab management
  // -------------------------------------------------------------------------

  /** Remember that the one-time welcome tab has served its purpose. */
  const dismissWelcome = useCallback(() => {
    if (welcomeDismissedRef.current) return;
    welcomeDismissedRef.current = true;
    setWelcomeDismissed(true);
  }, []);

  const addTab = useCallback((tab: NewTab) => {
    const id = `t${++tabSeqRef.current}`;
    const full: Tab = {
      ...tab,
      id,
      dirty: tab.dirty ?? false,
      cursor: tab.cursor ?? { line: 1, col: 1 },
    };
    // Opening / creating any real document replaces the untouched welcome tab
    // and marks the welcome page as seen for future launches.
    setTabs((prev) => [
      ...prev.filter((t) => !(t.id === 't1' && !t.path && !t.dirty && t.text === WELCOME_TEXT)),
      full,
    ]);
    dismissWelcome();
    setActiveId(id);
    return id;
  }, [dismissWelcome]);

  const newUntitled = useCallback(() => {
    addTab({
      kind: 'local',
      title: '未命名.md',
      path: '',
      entry: '',
      text: '',
      savedText: '',
      eol: 'lf',
      encoding: 'UTF-8',
      viewMode: 'live',
      draftKey: `u-${Date.now().toString(36)}-${++untitledSeqRef.current}`,
    });
  }, [addTab]);

  const setViewMode = useCallback((id: string, next: ViewMode) => {
    setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, viewMode: next } : t)));
  }, []);

  const openPath = useCallback(
    async (rawPath: string, opts?: { readOnly?: boolean }) => {
      const path = normPath(rawPath);
      const wantReadOnly = opts?.readOnly === true;
      const existing = tabsRef.current.find(
        (t) => t.kind === 'local' && t.path === path && (t.readOnly === true) === wantReadOnly,
      );
      if (existing) {
        setActiveId(existing.id);
        return;
      }
      try {
        const [res, st] = await Promise.all([fsReadText(path), fsStat(path)]);
        addTab({
          kind: 'local',
          title: baseName(path),
          path,
          entry: '',
          text: res.text,
          savedText: res.text,
          eol: res.eol,
          encoding: res.encoding,
          viewMode: 'live',
          draftKey: draftKeyForFile(path),
          diskStamp: st.exists ? { size: st.size, modifiedMs: st.modifiedMs } : undefined,
          readOnly: wantReadOnly,
        });
        showToast(
          wantReadOnly
            ? `已以只读方式打开 ${baseName(path)}（来自归档外链）`
            : `已打开 ${baseName(path)}`,
        );
      } catch (e) {
        askError('无法打开文件', e);
      }
    },
    [addTab, askError, showToast],
  );

  /** Open (or focus) a Markdown document inside an already-registered archive session. */
  const openMdzDoc = useCallback(
    async (workspace: MdzWorkspace, entry: string): Promise<string | null> => {
      const existing = tabsRef.current.find(
        (t) => t.kind === 'mdz' && t.archiveId === workspace.archiveId && t.entry === entry,
      );
      if (existing) {
        setTabs((prev) => prev.map((t) => (t.id === existing.id ? { ...t, workspace } : t)));
        setActiveId(existing.id);
        return existing.id;
      }
      try {
        const text = await mdzReadText(workspace.archiveId, entry);
        return addTab({
          kind: 'mdz',
          title: `${stripExt(baseName(entry))} · ${baseName(workspace.hostPath)}`,
          path: normPath(workspace.hostPath),
          entry,
          text,
          savedText: text,
          eol: text.includes('\r\n') ? 'crlf' : 'lf',
          encoding: 'UTF-8',
          viewMode: 'live',
          archiveId: workspace.archiveId,
          workspace,
          draftKey: draftKeyForMdz(normPath(workspace.hostPath), entry),
          readOnly: workspace.readOnly === true,
        });
      } catch (e) {
        askError('无法读取归档文档', e);
        return null;
      }
    },
    [addTab, askError],
  );

  const openMdz = useCallback(
    async (rawPath: string, entryOverride: string | null = null) => {
      const path = normPath(rawPath);
      if (!entryOverride) {
        const existing = tabsRef.current.find((t) => t.kind === 'mdz' && t.path === path && !t.readOnly);
        if (existing) {
          setActiveId(existing.id);
          return;
        }
      }
      try {
        let res = await mdzOpen(path, entryOverride);
        if (res.status === 'needChoice') {
          const pick = await askChoice(
            '选择入口文档',
            `${baseName(path)}：${res.message}`,
            res.candidates.map((c, i) => ({ label: c, value: c, primary: i === 0 })),
          );
          if (!pick) return;
          res = await mdzOpen(path, pick);
          if (res.status === 'needChoice') return;
        }
        const ws = res.workspace;
        if (ws.recoveryNote) showToast(ws.recoveryNote);
        else showToast(`已打开归档 ${baseName(ws.hostPath)} → ${ws.entryPoint}`);
        await openMdzDoc(ws, ws.entryPoint);
      } catch (e) {
        askError('无法打开归档', e);
      }
    },
    [askChoice, askError, openMdzDoc, showToast],
  );

  const handleOpenDialog = useCallback(async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        directory: false,
        title: '打开 Markdown 或 MDZip 归档',
        filters: [
          { name: 'Markdown / MDZip', extensions: ['md', 'markdown', 'mdz'] },
          { name: 'Markdown', extensions: ['md', 'markdown'] },
          { name: 'MDZip 归档', extensions: ['mdz'] },
        ],
      });
      if (!picked || Array.isArray(picked)) return;
      if (picked.toLowerCase().endsWith('.mdz')) await openMdz(picked);
      else await openPath(picked);
    } catch (e) {
      askError('打开失败', e);
    }
  }, [askError, openMdz, openPath]);

  // -------------------------------------------------------------------------
  // Crash recovery: restore drafts written before an unclean exit
  // -------------------------------------------------------------------------

  const restoreRecoveredDrafts = useCallback(
    async (drafts: RecoveredDraft[]) => {
      let restored = 0;
      const resolvePending = async (d: DraftPayload) => {
        if (!d.pendingId) return {};
        try {
          return { pendingId: d.pendingId, pendingDir: await pendingAssetDir(d.pendingId) };
        } catch {
          return {};
        }
      };
      const fallbackUntitled = async (key: string, d: DraftPayload) => {
        const pending = await resolvePending(d);
        addTab({
          kind: 'local',
          title: d.title || '未命名.md',
          path: '',
          entry: '',
          text: d.text,
          savedText: '',
          dirty: true,
          cursor: d.cursor ?? { line: 1, col: 1 },
          eol: d.eol,
          encoding: d.encoding,
          viewMode: d.viewMode,
          draftKey: key,
          ...pending,
        });
        restored++;
      };

      // Local documents: named files (diffed against disk) and untitled drafts.
      for (const { key, data: d, diskText } of drafts) {
        if (d.kind !== 'local') continue;
        if (d.path) {
          const pending = await resolvePending(d);
          const path = normPath(d.path);
          const baseline = diskText ?? '';
          const open = tabsRef.current.find((t) => t.kind === 'local' && t.path === path);
          if (open) {
            setTabs((prev) =>
              prev.map((t) =>
                t.id === open.id
                  ? {
                      ...t,
                      text: d.text,
                      savedText: baseline,
                      dirty: d.text !== baseline,
                      cursor: d.cursor ?? t.cursor,
                      viewMode: d.viewMode,
                      ...pending,
                    }
                  : t,
              ),
            );
            setActiveId(open.id);
            restored++;
            continue;
          }
          addTab({
            kind: 'local',
            title: baseName(path) || d.title,
            path,
            entry: '',
            text: d.text,
            savedText: baseline,
            dirty: d.text !== baseline,
            cursor: d.cursor ?? { line: 1, col: 1 },
            eol: d.eol,
            encoding: d.encoding,
            viewMode: d.viewMode,
            draftKey: key,
            ...pending,
          });
          restored++;
          continue;
        }
        await fallbackUntitled(key, d);
      }

      // MDZip documents: group by archive path so each archive is opened only once.
      const groups = new Map<string, RecoveredDraft[]>();
      for (const item of drafts) {
        if (item.data.kind !== 'mdz') continue;
        const host = normPath(item.data.path);
        const list = groups.get(host) ?? [];
        list.push(item);
        groups.set(host, list);
      }
      for (const [hostPath, group] of groups) {
        let opened: MdzWorkspace | null = null;
        try {
          let res = await mdzOpen(hostPath, group[0].data.entry || null);
          if (res.status === 'needChoice') res = await mdzOpen(hostPath, null);
          if (res.status === 'ok') opened = res.workspace;
        } catch {
          opened = null;
        }
        if (!opened) {
          for (const item of group) await fallbackUntitled(item.key, item.data);
          continue;
        }
        const ws = opened;
        for (const { key, data: d } of group) {
          const entry = ws.entries.some((e) => e.path === d.entry) ? d.entry : '';
          if (entry) {
            try {
              const curText = await mdzReadText(ws.archiveId, entry);
              if (curText === d.text) {
                clearDraftFor(key);
                continue;
              }
              const tid = await openMdzDoc(ws, entry);
              if (tid) {
                setTabs((prev) =>
                  prev.map((t) =>
                    t.id === tid
                      ? {
                          ...t,
                          text: d.text,
                          savedText: curText,
                          dirty: d.text !== curText,
                          cursor: d.cursor ?? t.cursor,
                          viewMode: d.viewMode,
                          draftKey: key,
                        }
                      : t,
                  ),
                );
                restored++;
                continue;
              }
            } catch {
              /* fall through to untitled recovery */
            }
          }
          fallbackUntitled(key, d);
        }
      }

      if (restored > 0) {
        // Drop the untouched welcome tab so recovered documents open cleanly.
        setTabs((prev) => prev.filter((t) => !(t.id === 't1' && !t.dirty && !t.path && t.text === WELCOME_TEXT)));
        showToast(`已恢复 ${restored} 个未保存的文档`);
      } else {
        showToast('草稿中没有可恢复的修改');
      }
    },
    [addTab, clearDraftFor, openMdzDoc, showToast],
  );

  useEffect(() => {
    if (recoveryRanRef.current) return;
    recoveryRanRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        let records: DraftRecord[];
        try {
          records = await draftList();
        } catch {
          return;
        }
        if (cancelled) return;
        const drafts: RecoveredDraft[] = [];
        for (const rec of records) {
          const data = parseDraftPayload(rec.payload);
          if (!data) {
            void draftRemove(rec.key).catch(() => undefined);
            continue;
          }
          if (data.kind === 'local' && data.path) {
            const path = normPath(data.path);
            try {
              const disk = await fsReadText(path);
              if (disk.text === data.text) {
                // The draft was already saved to disk; nothing to recover.
                clearDraftFor(rec.key);
                continue;
              }
              data.path = path;
              data.eol = disk.eol;
              data.encoding = disk.encoding;
              drafts.push({ key: rec.key, data, diskText: disk.text });
            } catch {
              // The original file moved or was deleted: recover the text as an untitled document.
              drafts.push({ key: rec.key, data: { ...data, path: '', title: data.title || baseName(path) } });
            }
          } else if (data.kind === 'local') {
            if (!data.text.trim()) {
              clearDraftFor(rec.key);
              continue;
            }
            drafts.push({ key: rec.key, data });
          } else {
            if (!data.path || !data.entry) {
              clearDraftFor(rec.key);
              continue;
            }
            drafts.push({ key: rec.key, data });
          }
        }
        const activePendingIds = drafts
          .map(({ data }) => data.pendingId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        if (cancelled) return;
        if (!drafts.length) {
          // No recoverable drafts: pasted images left by an earlier crash are safe to drop.
          void pendingAssetGc([]).catch(() => undefined);
          return;
        }

        const lines = drafts.slice(0, 4).map(({ data }) => {
          const where = data.kind === 'mdz' ? `${baseName(data.path)} → ${data.entry}` : data.path || '未命名文档';
          const when = new Date(data.updatedAt).toLocaleString();
          return `· ${data.title}（${where}）— ${when}`;
        });
        let message = `上次退出时还有 ${drafts.length} 个文档没有保存，Flowmd 留下了恢复草稿：\n\n${lines.join('\n')}`;
        if (drafts.length > 4) message += `\n… 以及另外 ${drafts.length - 4} 个`;
        message += '\n\n恢复后会作为未保存的标签页打开；选择「取消」会保留草稿，下次启动时再次询问。';

        const choice = await askChoice('恢复未保存的草稿？', message, [
          { label: `恢复全部（${drafts.length} 个）`, value: 'restore', primary: true },
          { label: '丢弃全部', value: 'discard', danger: true },
        ]);
        if (cancelled) return;
        if (choice === 'restore') {
          await restoreRecoveredDrafts(drafts);
          void pendingAssetGc(activePendingIds).catch(() => undefined);
        } else if (choice === 'discard') {
          for (const { key } of drafts) clearDraftFor(key);
          void pendingAssetGc([]).catch(() => undefined);
          showToast(`已丢弃 ${drafts.length} 个恢复草稿`);
        } else {
          // Prompt dismissed: keep recoverable drafts + their pending images, drop only orphans.
          void pendingAssetGc(activePendingIds).catch(() => undefined);
        }
      } catch {
        /* never let a recovery failure block startup */
      } finally {
        if (!cancelled) recoveryGateRef.current?.resolve();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [askChoice, clearDraftFor, restoreRecoveredDrafts, showToast]);

  // -------------------------------------------------------------------------
  // Saving
  // -------------------------------------------------------------------------

  const saveTab = useCallback(
    async (tabIn: Tab, saveAs = false): Promise<{ ok: boolean; path: string }> => {
      const tab = tabsRef.current.find((t) => t.id === tabIn.id) ?? tabIn;
      let text = currentTextOf(tab);
      if (tab.readOnly) {
        showToast(
          tab.kind === 'mdz'
            ? '只读归档：通过外链打开的归档不能保存或修改'
            : '只读文档：通过外链打开的文件不能保存，请直接打开原文件',
        );
        return { ok: false, path: '' };
      }
      // Nothing to do for an already-clean on-disk document.
      if (!saveAs && !tab.dirty && (tab.kind === 'mdz' || tab.path)) {
        showToast('没有需要保存的修改');
        return { ok: true, path: tab.path };
      }
      try {
        if (tab.kind === 'mdz') {
          if (!tab.archiveId || !tab.workspace) throw new Error('归档会话已失效，请重新打开归档');
          const archiveId = tab.archiveId;
          const entry = tab.entry;
          if (saveAs) {
            const picked = await saveDialog({
              title: '归档另存为',
              defaultPath: baseName(tab.path) || `${tab.workspace.title || '归档'}.mdz`,
              filters: [{ name: 'MDZip 归档', extensions: ['mdz'] }],
            });
            if (!picked) return { ok: false, path: '' };
            const dest = normPath(/\.mdz$/i.test(picked) ? picked : `${picked}.mdz`);
            // Flush pending edits of the active document into the archive before copying it.
            if (tab.dirty) await mdzSave(archiveId, [{ entry, text }]);
            const ws = await mdzSaveAs(archiveId, dest);
            const newPath = normPath(ws.hostPath);
            const newKey = draftKeyForMdz(newPath, entry);
            cancelPendingTimers(tab.id);
            clearDraftFor(tab.draftKey);
            clearDraftFor(newKey);
            setTabs((prev) =>
              prev.map((t) =>
                t.kind === 'mdz' && t.archiveId === archiveId
                  ? {
                      ...t,
                      workspace: ws,
                      path: newPath,
                      draftKey: draftKeyForMdz(newPath, t.entry),
                      title: `${stripExt(baseName(t.entry))} · ${baseName(newPath)}`,
                      savedText: t.id === tab.id ? text : t.savedText,
                      dirty: t.id === tab.id ? t.text !== text : t.dirty,
                      savedVia: t.id === tab.id ? 'manual' : t.savedVia,
                    }
                  : t,
              ),
            );
            showToast(`已另存为 ${baseName(newPath)}`);
            return { ok: true, path: newPath };
          }
          const res = await mdzSave(archiveId, [{ entry, text }]);
          const ws = res.workspace;
          cancelPendingTimers(tab.id);
          clearDraftFor(tab.draftKey);
          setTabs((prev) =>
            prev.map((t) =>
              t.kind === 'mdz' && t.archiveId === archiveId && t.entry === entry
                ? {
                    ...t,
                    workspace: ws,
                    path: normPath(ws.hostPath),
                    savedText: text,
                    dirty: t.text !== text,
                    savedVia: 'manual',
                  }
                : t,
            ),
          );
          showToast(`已保存到 ${baseName(ws.hostPath)} · ${entry}`);
          return { ok: true, path: normPath(ws.hostPath) };
        }

        // M4.2: never silently overwrite a file that another program changed.
        let effectiveSaveAs = saveAs;
        if (!effectiveSaveAs && tab.path) {
          try {
            const st = await fsStat(tab.path);
            if (st.exists) {
              const disk = await fsReadText(tab.path);
              const latest = tabsRef.current.find((t) => t.id === tab.id) ?? tab;
              if (disk.text !== latest.savedText && disk.text !== text) {
                const choice = await askChoice(
                  '文件已在外部修改',
                  `「${baseName(tab.path)}」在 Flowmd 之外被修改了，同时你也有未保存的修改。请选择处理方式：`,
                  [
                    { label: '保留我的修改并覆盖', value: 'overwrite', primary: true },
                    { label: '加载磁盘版本', value: 'reload' },
                    { label: '另存为…', value: 'saveas' },
                  ],
                );
                if (!choice) return { ok: false, path: '' };
                if (choice === 'reload') {
                  applyDiskToTab(
                    tab.id,
                    disk,
                    { size: st.size, modifiedMs: st.modifiedMs },
                    `已加载磁盘版本：${baseName(tab.path)}`,
                  );
                  return { ok: false, path: '' };
                }
                if (choice === 'saveas') effectiveSaveAs = true;
              }
            }
          } catch {
            /* If the file vanished, saving simply recreates it. */
          }
        }

        let targetPath = effectiveSaveAs ? '' : tab.path;
        if (!targetPath) {
          const picked = await saveDialog({
            title: effectiveSaveAs ? '另存为' : '保存 Markdown 文件',
            defaultPath: tab.path || tab.title || '未命名.md',
            filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
          });
          if (!picked) return { ok: false, path: '' };
          targetPath = picked;
        }
        if (/\.mdz$/i.test(targetPath)) {
          showToast('若要生成 .mdz 归档，请使用工具栏的「打包为 .mdz」');
          return { ok: false, path: '' };
        }
        // First save of a document that already contains pasted images: move the
        // temporary files into `<doc>.assets/` and rewrite placeholder references.
        // Pending files are only discarded after the Markdown write succeeds, so a
        // failed save never loses the images.
        let migratedPendingId: string | undefined;
        if (tab.pendingId) {
          const refs = referencedPendingFiles(text, tab.pendingId);
          const commit = await pendingAssetCommit(tab.pendingId, targetPath, refs);
          text = rewritePendingRefs(text, tab.pendingId, commit.assetsDirName, commit.renames);
          migratedPendingId = tab.pendingId;
        }
        await fsWriteText(targetPath, text, tab.eol, tab.encoding);
        if (migratedPendingId) {
          void pendingAssetDiscard(migratedPendingId).catch(() => undefined);
          pendingIdsRef.current.delete(tab.id);
        }
        if (tab.id === 't1') dismissWelcome();
        const p = normPath(targetPath);
        const newKey = draftKeyForFile(p);
        cancelPendingTimers(tab.id);
        lastAutoFailRef.current.delete(tab.id);
        clearDraftFor(tab.draftKey);
        if (newKey !== tab.draftKey) clearDraftFor(newKey);
        const savedStamp = await fetchStamp(p);
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id
              ? {
                  ...t,
                  path: p,
                  title: baseName(p),
                  draftKey: newKey,
                  text,
                  savedText: text,
                  dirty: t.text !== text,
                  savedVia: 'manual',
                  diskStamp: savedStamp,
                  externalChange: undefined,
                  pendingId: undefined,
                  pendingDir: undefined,
                }
              : t,
          ),
        );
        showToast(`已保存到 ${baseName(p)}`);
        return { ok: true, path: p };
      } catch (e) {
        askError('保存失败', e);
        return { ok: false, path: '' };
      }
    },
    [applyDiskToTab, askChoice, askError, cancelPendingTimers, clearDraftFor, currentTextOf, dismissWelcome, fetchStamp, showToast],
  );

  const packTabToMdz = useCallback(
    async (tabIn: Tab) => {
      if (tabIn.kind === 'mdz') return;
      // Packing reads the Markdown file from disk, so the document is saved first.
      const saved = await saveTab(tabIn);
      if (!saved.ok || !saved.path) return;
      try {
        const picked = await saveDialog({
          title: '打包为 MDZip 归档',
          defaultPath: `${stripExt(baseName(saved.path))}.mdz`,
          filters: [{ name: 'MDZip 归档', extensions: ['mdz'] }],
        });
        if (!picked) return;
        const dest = normPath(/\.mdz$/i.test(picked) ? picked : `${picked}.mdz`);
        const ws = await mdzPackMarkdown(saved.path, dest, stripExt(baseName(saved.path)));
        showToast(`已打包为 ${baseName(ws.hostPath)}（${ws.entries.length} 个条目）`);
        await openMdzDoc(ws, ws.entryPoint);
      } catch (e) {
        askError('打包失败', e);
      }
    },
    [askError, openMdzDoc, saveTab, showToast],
  );

  const saveActive = useCallback(() => {
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (tab) void saveTab(tab);
  }, [saveTab]);

  const handleSaveAs = useCallback(() => {
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (tab) void saveTab(tab, true);
  }, [saveTab]);

  const packActive = useCallback(() => {
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (tab) void packTabToMdz(tab);
  }, [packTabToMdz]);

  // -------------------------------------------------------------------------
  // M4.1 export actions (HTML / print-PDF / optional Pandoc)
  // -------------------------------------------------------------------------

  /** Refresh Pandoc availability whenever the export menu opens; close on outside click / Esc. */
  useEffect(() => {
    if (!exportMenuOpen) return;
    let cancelled = false;
    pandocStatus()
      .then((info) => {
        if (!cancelled) setPandocInfo(info);
      })
      .catch(() => {
        if (!cancelled) setPandocInfo({ available: false, path: null, version: null });
      });
    const onDocDown = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      cancelled = true;
      document.removeEventListener('mousedown', onDocDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [exportMenuOpen]);

  const exportSourceOf = useCallback(
    (tab: Tab): ExportSource => ({
      kind: tab.kind,
      title: tab.title,
      path: tab.path,
      entry: tab.entry,
      workspace: tab.workspace,
      pendingDir: tab.pendingDir,
      text: currentTextOf(tab),
    }),
    [currentTextOf],
  );

  const exportHtml = useCallback(async () => {
    setExportMenuOpen(false);
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (!tab) {
      showToast('没有打开的文档');
      return;
    }
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    try {
      const picked = await saveDialog({
        title: '导出为 HTML',
        defaultPath: suggestHtmlFileName({
          kind: tab.kind,
          path: tab.path,
          entry: tab.entry,
          title: tab.title,
        }),
        filters: [{ name: 'HTML 文档', extensions: ['html'] }],
      });
      if (!picked) return;
      const dest = normPath(/\.html?$/i.test(picked) ? picked : `${picked}.html`);
      const src = exportSourceOf(tab);
      const docTitle =
        tab.kind === 'mdz'
          ? tab.workspace && tab.entry === tab.workspace.entryPoint && tab.workspace.title
            ? tab.workspace.title
            : stripExt(baseName(tab.entry)) || tab.title
          : tab.path
            ? stripExt(baseName(tab.path)) || tab.title
            : tab.title;
      const res = await buildExportHtml(
        { ...src, title: docTitle },
        {
          appearance: exportAppearance(settingsRef.current),
          loadRemoteImages: loadRemoteRef.current,
          destPath: dest,
        },
      );
      await fsWriteText(dest, res.html, 'lf', 'UTF-8');
      const parts: string[] = [];
      if (res.stats.inlinedImages > 0) parts.push(`内联 ${res.stats.inlinedImages} 张图片`);
      if (res.stats.rewrittenLinks > 0) parts.push(`重写 ${res.stats.rewrittenLinks} 个本地链接`);
      const summary = parts.length ? `（${parts.join('，')}）` : '';
      if (res.warnings.length > 0) {
        await askChoice(
          'HTML 导出完成',
          `已导出到：${dest}${summary}。提示：${res.warnings.join('；')}。`,
          [{ label: '知道了', value: 'ok', primary: true }],
          false,
        );
      } else {
        showToast(`已导出 ${baseName(dest)}${summary}`);
      }
    } catch (e) {
      askError('导出失败', e);
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  }, [askChoice, askError, exportSourceOf, showToast]);

  const ensurePrintRoot = useCallback((): HTMLDivElement => {
    const existing = document.getElementById('flowmd-print-root');
    if (existing instanceof HTMLDivElement) return existing;
    const root = document.createElement('div');
    root.id = 'flowmd-print-root';
    document.body.appendChild(root);
    return root;
  }, []);

  const printActive = useCallback(async () => {
    setExportMenuOpen(false);
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (!tab) {
      showToast('没有打开的文档');
      return;
    }
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    try {
      const res = await buildPrintFragment(exportSourceOf(tab), {
        appearance: exportAppearance(settingsRef.current),
        loadRemoteImages: loadRemoteRef.current,
      });
      const root = ensurePrintRoot();
      root.innerHTML = `<main class="preview-scroll export-page">${res.bodyHtml}</main>`;
      // Keep the print root mounted while the print preview is open: WebView2 fires
      // `afterprint` as soon as the preview is generated, so removing it there would
      // blank the preview. The root is display:none on screen and rebuilt on every print.
      const images = Array.from(root.querySelectorAll('img'));
      await Promise.all(images.map((img) => img.decode().catch(() => undefined)));
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())),
      );
      window.print();
    } catch (e) {
      askError('打印失败', e);
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  }, [askError, ensurePrintRoot, exportSourceOf, showToast]);

  const exportPandoc = useCallback(
    async (format: 'docx' | 'tex') => {
      setExportMenuOpen(false);
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
      if (!tab) {
        showToast('没有打开的文档');
        return;
      }
      if (tab.kind === 'mdz') {
        await askChoice(
          '暂不支持归档内文档的 Pandoc 导出',
          'Pandoc 导出（Word / LaTeX）目前仅支持本地 .md 文档。可以改用「导出为 HTML」或「打印 / 导出 PDF」。',
          [{ label: '知道了', value: 'ok', primary: true }],
          false,
        );
        return;
      }
      if (exportingRef.current) return;
      exportingRef.current = true;
      setExporting(true);
      try {
        const status = await pandocStatus();
        setPandocInfo(status);
        if (!status.available) {
          await askChoice(
            '未检测到 Pandoc',
            '导出 Word / LaTeX 需要本机安装 Pandoc。请从 pandoc.org/installing.html 下载安装，并确保 pandoc 位于 PATH 或默认安装目录（Flowmd 也会自动检测 %LOCALAPPDATA%\\Pandoc 与 Program Files\\Pandoc），然后重试。',
            [{ label: '知道了', value: 'ok', primary: true }],
            false,
          );
          return;
        }
        const ext = format === 'docx' ? 'docx' : 'tex';
        const base = stripExt(baseName(tab.path || tab.title || '')) || '未命名';
        const picked = await saveDialog({
          title: format === 'docx' ? '导出为 Word 文档' : '导出为 LaTeX 文档',
          defaultPath: `${base}.${ext}`,
          filters: [
            format === 'docx'
              ? { name: 'Word 文档', extensions: ['docx'] }
              : { name: 'LaTeX 文档', extensions: ['tex'] },
          ],
        });
        if (!picked) return;
        const dest = normPath(new RegExp(`\\.${ext}$`, 'i').test(picked) ? picked : `${picked}.${ext}`);
        const res = await pandocExport(
          currentTextOf(tab),
          dest,
          format,
          tab.path ? dirName(tab.path) : null,
        );
        const version = res.pandocVersion ? `（Pandoc ${res.pandocVersion}）` : '';
        showToast(`已导出 ${baseName(dest)}${version}`);
      } catch (e) {
        askError('Pandoc 导出失败', e);
      } finally {
        exportingRef.current = false;
        setExporting(false);
      }
    },
    [askChoice, askError, currentTextOf, showToast],
  );

  /** Save every dirty tab (local files first, then archive docs grouped per archive). */
  const saveAllDirty = useCallback(async (): Promise<boolean> => {
    try {
      const dirty = tabsRef.current.filter((t) => t.dirty);
      for (const t of dirty.filter((x) => x.kind === 'local')) {
        const r = await saveTab(t);
        if (!r.ok) return false;
      }
      const groups = new Map<string, Tab[]>();
      for (const t of dirty.filter((x) => x.kind === 'mdz' && x.archiveId)) {
        const list = groups.get(t.archiveId!) ?? [];
        list.push(t);
        groups.set(t.archiveId!, list);
      }
      for (const [archiveId, list] of groups) {
        const docs = list.map((t) => ({ entry: t.entry, text: currentTextOf(t) }));
        const res = await mdzSave(archiveId, docs);
        const ws = res.workspace;
        const textByEntry = new Map(docs.map((d) => [d.entry, d.text]));
        for (const t of list) {
          cancelPendingTimers(t.id);
          clearDraftFor(t.draftKey);
        }
        setTabs((prev) =>
          prev.map((t) => {
            if (t.kind !== 'mdz' || t.archiveId !== archiveId) return t;
            const savedText = textByEntry.get(t.entry);
            return savedText !== undefined
              ? {
                  ...t,
                  workspace: ws,
                  path: normPath(ws.hostPath),
                  savedText,
                  dirty: t.text !== savedText,
                  savedVia: 'manual',
                }
              : { ...t, workspace: ws, path: normPath(ws.hostPath) };
          }),
        );
      }
      return true;
    } catch (e) {
      askError('保存失败', e);
      return false;
    }
  }, [askError, cancelPendingTimers, clearDraftFor, currentTextOf, saveTab]);

  // -------------------------------------------------------------------------
  // Crash-recovery drafts & auto-save
  // -------------------------------------------------------------------------

  /** Write (or refresh) the recovery draft of one dirty tab. */
  const persistDraft = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || !tab.dirty || !tab.draftKey || tab.readOnly) return;
      const key = tab.draftKey;
      const payload: DraftPayload = {
        version: 1,
        kind: tab.kind,
        title: tab.title,
        path: tab.path,
        entry: tab.entry,
        text: currentTextOf(tab),
        eol: tab.eol,
        encoding: tab.encoding,
        viewMode: tab.viewMode,
        cursor: tab.cursor,
        pendingId: tab.pendingId,
        updatedAt: Date.now(),
      };
      try {
        await draftWrite(key, JSON.stringify(payload));
        // The tab may have been saved, closed or re-keyed while the write was in flight.
        const now = tabsRef.current.find((t) => t.id === tabId);
        if (!now || !now.dirty || now.draftKey !== key) {
          void draftRemove(key).catch(() => undefined);
          return;
        }
        draftedKeysRef.current.add(key);
      } catch {
        /* Draft writes are best-effort; the next edit retries. */
      }
    },
    [currentTextOf],
  );

  /** Silently save a named local Markdown file after the idle debounce. */
  const autoSaveTab = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || !tab.dirty || tab.kind !== 'local' || !tab.path || tab.readOnly || tab.externalChange || tab.pendingId) return;
      if (autoSavingRef.current.has(tabId)) return;
      const text = currentTextOf(tab);
      // Do not hammer a path that already failed for the exact same content.
      if (lastAutoFailRef.current.get(tabId) === text) return;
      autoSavingRef.current.add(tabId);
      try {
        // Guard against overwriting external edits that the watcher hasn't reported yet.
        const st = await fsStat(tab.path);
        if (!st.exists) {
          setTabs((prev) =>
            prev.map((t) => (t.id === tabId ? { ...t, externalChange: { kind: 'deleted' } } : t)),
          );
          showToast(`文件已在外部被移动或删除：${baseName(tab.path)}`);
          return;
        }
        if (
          tab.diskStamp &&
          (st.size !== tab.diskStamp.size || st.modifiedMs !== tab.diskStamp.modifiedMs)
        ) {
          const disk = await fsReadText(tab.path);
          if (disk.text !== tab.savedText && disk.text !== text) {
            setTabs((prev) =>
              prev.map((t) =>
                t.id === tabId
                  ? {
                      ...t,
                      externalChange: {
                        kind: 'modified',
                        diskText: disk.text,
                        eol: disk.eol,
                        encoding: disk.encoding,
                        size: st.size,
                        modifiedMs: st.modifiedMs,
                      },
                    }
                  : t,
              ),
            );
            showToast(`检测到外部修改，已暂停自动保存：${baseName(tab.path)}`);
            return;
          }
        }
        await fsWriteText(tab.path, text, tab.eol, tab.encoding);
        lastAutoFailRef.current.delete(tabId);
        clearDraftFor(tab.draftKey);
        let newStamp: { size: number; modifiedMs: number } | undefined;
        try {
          const after = await fsStat(tab.path);
          if (after.exists) newStamp = { size: after.size, modifiedMs: after.modifiedMs };
        } catch {
          /* ignore */
        }
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tabId && t.path === tab.path
              ? {
                  ...t,
                  savedText: text,
                  dirty: t.text !== text,
                  savedVia: 'auto',
                  diskStamp: newStamp,
                  externalChange: undefined,
                }
              : t,
          ),
        );
      } catch (e) {
        lastAutoFailRef.current.set(tabId, text);
        const { message } = errorInfo(e);
        showToast(`自动保存失败：${message}`);
      } finally {
        autoSavingRef.current.delete(tabId);
      }
    },
    [clearDraftFor, currentTextOf, showToast],
  );

  // Debounced draft writes + auto-save. Re-runs whenever tabs change, but only
  // resets a tab's timers when its text or draft key actually changed.
  const autoSaveOn = settings.autoSave;
  useEffect(() => {
    const timersD = draftTimersRef.current;
    const timersA = autosaveTimersRef.current;
    const tracked = trackedTabsRef.current;
    const presentIds = new Set<string>();
    const currentKeys = new Set<string>();

    for (const tab of tabs) {
      presentIds.add(tab.id);
      currentKeys.add(tab.draftKey);
      const prev = tracked.get(tab.id);
      const changed = !prev || prev.text !== tab.text || prev.draftKey !== tab.draftKey;
      tracked.set(tab.id, { text: tab.text, draftKey: tab.draftKey });

      // Read-only linked tabs never get drafts and never auto-save.
      if (tab.readOnly) {
        const td = timersD.get(tab.id);
        if (td !== undefined) {
          window.clearTimeout(td);
          timersD.delete(tab.id);
        }
        const ta = timersA.get(tab.id);
        if (ta !== undefined) {
          window.clearTimeout(ta);
          timersA.delete(tab.id);
        }
        continue;
      }

      if (!tab.dirty) {
        const td = timersD.get(tab.id);
        if (td !== undefined) {
          window.clearTimeout(td);
          timersD.delete(tab.id);
        }
        const ta = timersA.get(tab.id);
        if (ta !== undefined) {
          window.clearTimeout(ta);
          timersA.delete(tab.id);
        }
        if (draftedKeysRef.current.has(tab.draftKey)) clearDraftFor(tab.draftKey);
        continue;
      }

      if (changed || !timersD.has(tab.id)) {
        const old = timersD.get(tab.id);
        if (old !== undefined) window.clearTimeout(old);
        timersD.set(
          tab.id,
          window.setTimeout(() => {
            timersD.delete(tab.id);
            void persistDraft(tab.id);
          }, DRAFT_DEBOUNCE_MS),
        );
      }

      const canAutoSave = autoSaveOn && tab.kind === 'local' && !!tab.path && !tab.externalChange;
      if (canAutoSave) {
        if (changed || !timersA.has(tab.id)) {
          const old = timersA.get(tab.id);
          if (old !== undefined) window.clearTimeout(old);
          timersA.set(
            tab.id,
            window.setTimeout(() => {
              timersA.delete(tab.id);
              void autoSaveTab(tab.id);
            }, AUTOSAVE_DEBOUNCE_MS),
          );
        }
      } else {
        const ta = timersA.get(tab.id);
        if (ta !== undefined) {
          window.clearTimeout(ta);
          timersA.delete(tab.id);
        }
      }
    }

    for (const id of [...timersD.keys()]) {
      if (!presentIds.has(id)) {
        window.clearTimeout(timersD.get(id)!);
        timersD.delete(id);
      }
    }
    for (const id of [...timersA.keys()]) {
      if (!presentIds.has(id)) {
        window.clearTimeout(timersA.get(id)!);
        timersA.delete(id);
      }
    }
    for (const id of [...tracked.keys()]) if (!presentIds.has(id)) tracked.delete(id);
    for (const id of [...lastAutoFailRef.current.keys()]) if (!presentIds.has(id)) lastAutoFailRef.current.delete(id);

    // A draft key no longer referenced by any open tab (closed, renamed, archive re-keyed) is stale.
    for (const key of [...draftedKeysRef.current]) {
      if (!currentKeys.has(key)) clearDraftFor(key);
    }
  }, [autoSaveOn, autoSaveTab, clearDraftFor, persistDraft, tabs]);

  useEffect(
    () => () => {
      for (const t of draftTimersRef.current.values()) window.clearTimeout(t);
      for (const t of autosaveTimersRef.current.values()) window.clearTimeout(t);
      draftTimersRef.current.clear();
      autosaveTimersRef.current.clear();
    },
    [],
  );

  // -------------------------------------------------------------------------
  // Closing tabs
  // -------------------------------------------------------------------------

  const closeTab = useCallback(
    async (id: string) => {
      const tab = tabsRef.current.find((t) => t.id === id);
      if (!tab) return;
      if (tab.dirty) {
        const choice = await askChoice(
          '关闭未保存的文档？',
          '以下文档有未保存的修改，是否在关闭前保存？',
          [
            { label: '不保存并关闭', value: 'discard', danger: true },
            { label: '保存并关闭', value: 'save', primary: true },
          ],
          true,
          { inline: true, files: [tab.title] },
        );
        if (!choice) return;
        if (choice === 'save') {
          const r = await saveTab(tab);
          if (!r.ok) return;
        }
      }
      const idx = tabsRef.current.findIndex((t) => t.id === id);
      // Closing the welcome tab (even after editing it) marks the welcome page as seen.
      if (tab.id === 't1') dismissWelcome();
      const remaining = tabsRef.current.filter((t) => t.id !== id);
      // Release the backend archive session once the last tab of that archive is closed.
      if (
        tab.kind === 'mdz' &&
        tab.archiveId &&
        !remaining.some((t) => t.kind === 'mdz' && t.archiveId === tab.archiveId)
      ) {
        void mdzClose(tab.archiveId).catch(() => undefined);
      }
      setTabs(remaining);
      cancelPendingTimers(id);
      lastAutoFailRef.current.delete(id);
      clearDraftFor(tab.draftKey);
      pendingIdsRef.current.delete(id);
      if (tab.pendingId) void pendingAssetDiscard(tab.pendingId).catch(() => undefined);
      if (activeIdRef.current === id) {
        const fallback = remaining[Math.min(idx, remaining.length - 1)] ?? null;
        setActiveId(fallback ? fallback.id : null);
      }
    },
    [askChoice, cancelPendingTimers, clearDraftFor, dismissWelcome, saveTab],
  );

  /** Export one archive entry (image, style, data…) to a path chosen by the user. */
  const handleExportEntry = useCallback(
    async (entry: string) => {
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
      const ws = tab?.kind === 'mdz' ? tab.workspace : undefined;
      if (!ws) return;
      try {
        const picked = await saveDialog({
          title: '导出归档资源',
          defaultPath: baseName(entry),
        });
        if (!picked) return;
        setExportingEntry(entry);
        const written = await mdzExportEntry(ws.archiveId, entry, picked);
        showToast(`已导出 ${baseName(picked)}（${fmtBytes(written)}）`);
      } catch (e) {
        askError('导出失败', e);
      } finally {
        setExportingEntry(null);
      }
    },
    [askError, showToast],
  );

  // -------------------------------------------------------------------------
  // Archive editing (new / delete documents, entry point, add files, new archive)
  // -------------------------------------------------------------------------

  /** Push a fresh workspace snapshot into every open tab of an archive (host path unchanged). */
  const applyWorkspace = useCallback((archiveId: string, ws: MdzWorkspace) => {
    const hostPath = normPath(ws.hostPath);
    setTabs((prev) =>
      prev.map((t) => (t.kind === 'mdz' && t.archiveId === archiveId ? { ...t, workspace: ws, path: hostPath } : t)),
    );
  }, []);

  /** Create a new Markdown document inside an archive and open it in a tab. */
  const handleArchiveNewDoc = useCallback(
    async (ws: MdzWorkspace) => {
      const raw = await askPrompt({
        title: '新建归档文档',
        message: `在「${baseName(ws.hostPath)}」内新建一篇 Markdown 文档。可带目录前缀，例如 chapters/overview.md。`,
        placeholder: '例如 notes/新文档.md',
        confirmLabel: '新建',
        validate: (v) => validateDocEntry(v, ws),
      });
      if (!raw) return;
      const entry = normalizeDocEntry(raw);
      try {
        const next = await mdzCreateDoc(ws.archiveId, entry, `# ${stripExt(baseName(entry))}\n\n`);
        applyWorkspace(ws.archiveId, next);
        showToast(`已新建文档 ${entry}`);
        await openMdzDoc(next, entry);
      } catch (e) {
        askError('新建文档失败', e);
      }
    },
    [applyWorkspace, askError, askPrompt, openMdzDoc, showToast],
  );

  /** Make another document the archive's entry point (protects it from deletion). */
  const handleArchiveSetEntry = useCallback(
    async (ws: MdzWorkspace, entry: string) => {
      if (entry === ws.entryPoint) return;
      try {
        const next = await mdzSetEntryPoint(ws.archiveId, entry);
        applyWorkspace(ws.archiveId, next);
        showToast(`入口文档已设为 ${entry}`);
      } catch (e) {
        askError('设置入口文档失败', e);
      }
    },
    [applyWorkspace, askError, showToast],
  );

  /** Rename a Markdown document or move it to another directory; its open tab(s) follow the new entry. */
  const handleArchiveRenameDoc = useCallback(
    async (ws: MdzWorkspace, from: string) => {
      const raw = await askPrompt({
        title: '重命名 / 移动文档',
        message: `修改「${from}」在归档内的路径。可以只改名，也可以换目录前缀（如 chapters/overview.md）；入口文档移动后入口会自动跟随。`,
        initialValue: from,
        confirmLabel: '保存',
        validate: (v) => (v.trim() === from ? null : validateDocEntry(v, ws, from)),
      });
      if (raw === null) return;
      const to = normalizeDocEntry(raw);
      if (to === from) return;
      const archiveId = ws.archiveId;
      try {
        const next = await mdzRenameEntry(archiveId, from, to);
        const hostPath = normPath(next.hostPath);
        const title = `${stripExt(baseName(to))} · ${baseName(hostPath)}`;
        setTabs((prev) =>
          prev.map((t) => {
            if (t.kind !== 'mdz' || t.archiveId !== archiveId) return t;
            return t.entry === from
              ? { ...t, workspace: next, path: hostPath, entry: to, title, draftKey: draftKeyForMdz(hostPath, to) }
              : { ...t, workspace: next, path: hostPath };
          }),
        );
        showToast(`已移动至 ${to}`);
      } catch (e) {
        askError('重命名失败', e);
      }
    },
    [askError, askPrompt, showToast],
  );

  /** Rename a resource entry or move it to another directory inside the archive. */
  const handleArchiveRenameAsset = useCallback(
    async (ws: MdzWorkspace, from: string) => {
      const raw = await askPrompt({
        title: '重命名 / 移动资源',
        message: `修改「${from}」在归档内的路径。可以只改名，也可以换目录前缀（如 assets/images/cover.png）。`,
        initialValue: from,
        confirmLabel: '保存',
        validate: (v) => (v.trim() === from ? null : validateAssetEntry(v, ws, from)),
      });
      if (raw === null) return;
      const to = raw.trim();
      if (to === from) return;
      try {
        const next = await mdzRenameEntry(ws.archiveId, from, to);
        applyWorkspace(ws.archiveId, next);
        showToast(`已移动至 ${to}`);
      } catch (e) {
        askError('重命名失败', e);
      }
    },
    [applyWorkspace, askError, askPrompt, showToast],
  );

  /** Delete a document or resource from the archive, after confirmation. */
  const handleArchiveDelete = useCallback(
    async (ws: MdzWorkspace, entry: string, isDoc: boolean) => {
      const archiveId = ws.archiveId;
      const removed = (t: Tab) => isDoc && t.kind === 'mdz' && t.archiveId === archiveId && t.entry === entry;
      const openTabs = tabsRef.current.filter((t) => t.kind === 'mdz' && t.archiveId === archiveId && t.entry === entry);
      const message =
        (isDoc
          ? `将把文档「${entry}」从 ${baseName(ws.hostPath)} 中永久删除，无法撤销。`
          : `将把资源「${entry}」从 ${baseName(ws.hostPath)} 中永久删除，无法撤销。`) +
        (openTabs.some((t) => t.dirty) ? '\n\n该文档在标签页里还有未保存的修改，删除后会一并丢失。' : '') +
        (isDoc && openTabs.length > 0 ? '\n\n已打开的该文档标签会被关闭。' : '');
      const ok = await askConfirm(isDoc ? '删除归档文档？' : '删除归档资源？', message, '删除');
      if (!ok) return;
      try {
        const next = await mdzDeleteEntry(archiveId, entry);
        const hostPath = normPath(next.hostPath);
        const prevTabs = tabsRef.current;
        setTabs((prev) =>
          prev
            .filter((t) => !removed(t))
            .map((t) => (t.kind === 'mdz' && t.archiveId === archiveId ? { ...t, workspace: next, path: hostPath } : t)),
        );
        const activeTab = prevTabs.find((t) => t.id === activeIdRef.current);
        if (activeTab && removed(activeTab)) {
          const rest = prevTabs.filter((t) => !removed(t));
          const fallback =
            rest.find((t) => t.kind === 'mdz' && t.archiveId === archiveId) ??
            rest[Math.min(prevTabs.indexOf(activeTab), rest.length - 1)] ??
            null;
          setActiveId(fallback ? fallback.id : null);
          // No document of this archive is open any more → release the backend session.
          if (!rest.some((t) => t.kind === 'mdz' && t.archiveId === archiveId)) {
            void mdzClose(archiveId).catch(() => undefined);
          }
        }
        showToast(isDoc ? `已删除文档 ${entry}` : `已删除资源 ${entry}`);
      } catch (e) {
        askError('删除失败', e);
      }
    },
    [askConfirm, askError, showToast],
  );

  /** Add local images / other files to the archive, under a user-chosen target directory (root by default). */
  const handleArchiveAddFiles = useCallback(
    async (ws: MdzWorkspace) => {
      try {
        const picked = await openDialog({
          multiple: true,
          directory: false,
          title: '添加图片或文件到归档',
          filters: [
            { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico'] },
            { name: '所有文件', extensions: ['*'] },
          ],
        });
        if (!picked) return;
        const list = Array.isArray(picked) ? picked : [picked];
        if (list.length === 0) return;
        const paths = list.map((p) => normPath(p));
        const names = paths.map((p) => baseName(p));
        const dirRaw = await askPrompt({
          title: '选择归档内的目标目录',
          message: `将添加 ${names.length} 个文件：${names.slice(0, 5).join('、')}${
            names.length > 5 ? ` 等 ${names.length} 个` : ''
          }。\n请输入归档内的目录路径；留空（或输入 .）表示放在归档根目录，不存在的目录会自动创建。`,
          placeholder: '例如 assets/images（留空 = 归档根目录）',
          confirmLabel: '添加',
          validate: (v) => validateAddTarget(v, ws, paths),
        });
        if (dirRaw === null) return;
        const dir = normalizeDirInput(dirRaw);
        const files = paths.map((sourcePath, i) => ({
          sourcePath,
          entry: dir ? `${dir}/${names[i]}` : names[i],
        }));
        const next = await mdzAddFiles(ws.archiveId, files);
        applyWorkspace(ws.archiveId, next);
        showToast(
          files.length === 1
            ? `已添加 ${files[0].entry}`
            : `已添加 ${files.length} 个文件到${dir ? ` ${dir}/` : '归档根目录'}`,
        );
      } catch (e) {
        askError('添加文件失败', e);
      }
    },
    [applyWorkspace, askError, askPrompt, showToast],
  );

  /** Create a brand-new project-mode archive (with a starter index.md) and open it. */
  const handleNewArchive = useCallback(async () => {
    try {
      const picked = await saveDialog({
        title: '新建 MDZip 归档',
        defaultPath: '未命名归档.mdz',
        filters: [{ name: 'MDZip 归档', extensions: ['mdz'] }],
      });
      if (!picked) return;
      const dest = normPath(/\.mdz$/i.test(picked) ? picked : `${picked}.mdz`);
      const ws = await mdzNewProject(dest, stripExt(baseName(dest)));
      showToast(`已新建归档 ${baseName(dest)}`);
      await openMdzDoc(ws, ws.entryPoint);
      setSidebarView('files');
    } catch (e) {
      askError('新建归档失败', e);
    }
  }, [askError, openMdzDoc, showToast]);

  /** Delete a local Markdown document from the folder tree, asking about its unreferenced `.assets` folder. */
  const handleDeleteWorkspaceFile = useCallback(
    async (entry: WorkspaceEntry) => {
      if (entry.kind !== 'markdown') return;
      const root = folderWsRef.current?.path ?? null;
      let info: AssetCleanupInfo;
      try {
        info = await fsCheckAssetCleanup(entry.path, root);
      } catch (e) {
        askError('无法检查关联图片', e);
        return;
      }
      const assetName = info.assetsPath ? baseName(info.assetsPath) : '';
      let deleteAssets = false;

      if (info.assetsExists && info.referencedBy.length === 0) {
        const choice = await askChoice(
          '删除 Markdown 文档？',
          `即将把「${entry.name}」移入回收站。\n\n检测到关联图片文件夹「${assetName}」（${info.fileCount} 个文件）。是否一并移入回收站？\n默认仅删除文档，保留图片文件夹。`,
          [
            { label: '仅删除文档', value: 'doc', primary: true },
            { label: '同时删除图片文件夹', value: 'both', danger: true },
          ],
        );
        if (!choice) return;
        deleteAssets = choice === 'both';
      } else {
        let message = `即将把「${entry.name}」移入回收站。`;
        if (info.assetsExists && info.referencedBy.length > 0) {
          const others = info.referencedBy.slice(0, 3).map(baseName).join('、');
          const more = info.referencedBy.length > 3 ? ` 等 ${info.referencedBy.length} 篇` : '';
          message += `\n\n关联图片文件夹「${assetName}」仍被其它文档引用（${others}${more}），因此不会删除。`;
        }
        const ok = await askConfirm('删除 Markdown 文档？', message, '移入回收站');
        if (!ok) return;
      }

      try {
        await fsTrashPath(entry.path);
      } catch (e) {
        askError('删除失败', e);
        return;
      }
      if (deleteAssets && info.assetsPath) {
        try {
          await fsTrashPath(info.assetsPath);
        } catch (e) {
          askError(`「${entry.name}」已删除，但图片文件夹未能移入回收站`, e);
          if (folderWsRef.current?.path) {
            void loadFolderWorkspace(folderWsRef.current.path, { silent: true }).catch(() => undefined);
          }
          return;
        }
      }

      // Close any open tab for the deleted Markdown file (its content is now in the recycle bin).
      const target = normPath(entry.path).toLowerCase();
      const doomed = tabsRef.current.filter((t) => t.kind === 'local' && t.path && normPath(t.path).toLowerCase() === target);
      if (doomed.length) {
        const ids = new Set(doomed.map((t) => t.id));
        const remaining = tabsRef.current.filter((t) => !ids.has(t.id));
        const prevActiveId = activeIdRef.current;
        const prevIndex = tabsRef.current.findIndex((t) => t.id === prevActiveId);
        for (const t of doomed) {
          cancelPendingTimers(t.id);
          lastAutoFailRef.current.delete(t.id);
          clearDraftFor(t.draftKey);
          pendingIdsRef.current.delete(t.id);
          if (t.pendingId) void pendingAssetDiscard(t.pendingId).catch(() => undefined);
        }
        setTabs(remaining);
        if (prevActiveId && ids.has(prevActiveId)) {
          const fallback = remaining[Math.min(Math.max(prevIndex, 0), remaining.length - 1)] ?? null;
          setActiveId(fallback ? fallback.id : null);
        }
      }
      if (folderWsRef.current?.path) {
        await loadFolderWorkspace(folderWsRef.current.path, { silent: true }).catch(() => undefined);
      }
      showToast(
        deleteAssets && assetName
          ? `已将 ${entry.name} 与 ${assetName} 移入回收站`
          : `已将 ${entry.name} 移入回收站`,
      );
    },
    [askChoice, askConfirm, askError, cancelPendingTimers, clearDraftFor, loadFolderWorkspace, showToast],
  );

  // -------------------------------------------------------------------------
  // Action refs (stable indirection for global listeners)
  // -------------------------------------------------------------------------

  const actionsRef = useRef({
    saveActive: () => undefined as void,
    openDialog: () => undefined as void,
    newUntitled: () => undefined as void,
    closeActive: () => undefined as void,
    toggleSplit: () => undefined as void,
    toggleSource: () => undefined as void,
    toggleRead: () => undefined as void,
    setMode: (_mode: ViewMode) => undefined as void,
    cycleTab: (_dir: number) => undefined as void,
    openSettings: () => undefined as void,
    toggleFocusMode: () => undefined as void,
    toggleTypewriterMode: () => undefined as void,
    exportHtml: () => undefined as void,
    printDocument: () => undefined as void,
  });
  actionsRef.current.saveActive = saveActive;
  actionsRef.current.openDialog = () => void handleOpenDialog();
  actionsRef.current.newUntitled = newUntitled;
  actionsRef.current.closeActive = () => {
    const id = activeIdRef.current;
    if (id) void closeTab(id);
  };
  actionsRef.current.setMode = (m: ViewMode) => {
    const id = activeIdRef.current;
    if (!id) return;
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return;
    if (m === 'read') {
      if (tab.viewMode !== 'read') {
        readReturnModeRef.current = tab.viewMode;
        setViewMode(id, 'read');
      }
      return;
    }
    if (m === 'split') {
      if (tab.viewMode !== 'split') {
        if (tab.viewMode !== 'read') lastModeRef.current = tab.viewMode;
        setViewMode(id, 'split');
      }
    } else {
      setViewMode(id, m);
    }
  };
  actionsRef.current.toggleRead = () => {
    const id = activeIdRef.current;
    if (!id) return;
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return;
    if (tab.viewMode === 'read') {
      const back = readReturnModeRef.current;
      setViewMode(id, back === 'read' ? 'live' : back);
    } else {
      readReturnModeRef.current = tab.viewMode;
      setViewMode(id, 'read');
    }
  };
  actionsRef.current.toggleSplit = () => {
    const id = activeIdRef.current;
    if (!id) return;
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return;
    if (tab.viewMode === 'split') setViewMode(id, lastModeRef.current);
    else if (tab.viewMode === 'read') setViewMode(id, 'split');
    else {
      lastModeRef.current = tab.viewMode;
      setViewMode(id, 'split');
    }
  };
  actionsRef.current.toggleSource = () => {
    const id = activeIdRef.current;
    if (!id) return;
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return;
    if (tab.viewMode === 'read') setViewMode(id, 'live');
    else setViewMode(id, tab.viewMode === 'live' ? 'source' : 'live');
  };
  actionsRef.current.toggleFocusMode = toggleFocusMode;
  actionsRef.current.toggleTypewriterMode = toggleTypewriterMode;
  actionsRef.current.cycleTab = (dir: number) => {
    const list = tabsRef.current;
    if (list.length < 2) return;
    const idx = list.findIndex((t) => t.id === activeIdRef.current);
    const next = list[(idx + dir + list.length) % list.length];
    if (next) setActiveId(next.id);
  };
  actionsRef.current.openSettings = openSettings;
  actionsRef.current.exportHtml = () => void exportHtml();
  actionsRef.current.printDocument = () => void printActive();

  // -------------------------------------------------------------------------
  // Startup file passed on the command line
  // -------------------------------------------------------------------------

  const shellOpenRef = useRef<(files: string[]) => Promise<void>>(async () => undefined);
  shellOpenRef.current = async (files: string[]) => {
    for (const f of files) {
      try {
        if (f.toLowerCase().endsWith('.mdz')) await openMdz(f);
        else await openPath(f);
      } catch (e) {
        askError('打开文件失败', e);
      }
    }
  };

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    // A second launch forwards its file arguments here; always drain the shared
    // queue so an event and the startup drain never open the same file twice.
    const drain = async () => {
      try {
        const files = await takePendingOpenFiles();
        if (!cancelled && files.length) await shellOpenRef.current(files);
      } catch (e) {
        if (!cancelled) askError('打开文件失败', e);
      }
    };

    // Registered once: listener setup must not depend on render-scoped callbacks,
    // otherwise a re-render could unregister it between launches.
    (async () => {
      try {
        // Wait until pending crash-recovery drafts have been offered/restored.
        await recoveryGateRef.current?.promise;
        if (cancelled) return;
        const startup = await startupFiles();
        if (!cancelled && startup.length) await shellOpenRef.current(startup);
        const un = await listen<string[]>('flowmd://open-files', () => {
          void drain();
        });
        if (cancelled) {
          un();
          return;
        }
        unlisten = un;
        await drain();
      } catch (e) {
        if (!cancelled) askError('启动文件打开失败', e);
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // -------------------------------------------------------------------------
  // Global shortcuts
  // -------------------------------------------------------------------------

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) {
        // Esc leaves immersive reading mode (modals handle their own Esc first).
        if (e.key === 'Escape' && !modalRef.current && !e.altKey && !e.shiftKey) {
          const id = activeIdRef.current;
          const tab = id ? tabsRef.current.find((t) => t.id === id) : undefined;
          if (tab?.viewMode === 'read') {
            e.preventDefault();
            actionsRef.current.toggleRead();
            return;
          }
        }
        // F8 / F9 toggle focus mode and typewriter mode without a modifier.
        if ((e.key === 'F8' || e.key === 'F9') && !modalRef.current && !e.altKey && !e.shiftKey) {
          e.preventDefault();
          if (e.key === 'F8') actionsRef.current.toggleFocusMode();
          else actionsRef.current.toggleTypewriterMode();
        }
        return;
      }
      if (modalRef.current) return; // modal handles Escape / Enter itself
      const k = e.key.toLowerCase();
      if (k === 's') {
        e.preventDefault();
        if (e.shiftKey) handleSaveAs();
        else actionsRef.current.saveActive();
      } else if (k === 'e' && e.shiftKey) {
        e.preventDefault();
        actionsRef.current.exportHtml();
      } else if (k === 'p') {
        e.preventDefault();
        actionsRef.current.printDocument();
      } else if (k === 'o') {
        e.preventDefault();
        void handleOpenDialog();
      } else if (k === 'n') {
        e.preventDefault();
        actionsRef.current.newUntitled();
      } else if (k === 'w') {
        e.preventDefault();
        actionsRef.current.closeActive();
      } else if (e.key === '\\') {
        e.preventDefault();
        actionsRef.current.toggleSplit();
      } else if (e.key === '/') {
        e.preventDefault();
        actionsRef.current.toggleSource();
      } else if (k === '1') {
        e.preventDefault();
        actionsRef.current.setMode('live');
      } else if (k === '2') {
        e.preventDefault();
        actionsRef.current.setMode('source');
      } else if (k === '3') {
        e.preventDefault();
        actionsRef.current.setMode('split');
      } else if (k === '4') {
        e.preventDefault();
        actionsRef.current.toggleRead();
      } else if (k === ',' || e.code === 'Comma') {
        e.preventDefault();
        actionsRef.current.openSettings();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        actionsRef.current.cycleTab(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleOpenDialog, handleSaveAs]);

  // -------------------------------------------------------------------------
  // Window title & close guard
  // -------------------------------------------------------------------------

  useEffect(() => {
    const title = active
      ? `${active.dirty ? '● ' : ''}${active.readOnly ? '只读 · ' : ''}${active.title} — Flowmd`
      : 'Flowmd';
    getCurrentWindow()
      .setTitle(title)
      .catch(() => undefined);
  }, [active]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWindow()
      .onCloseRequested(async (event) => {
        const dirty = tabsRef.current.filter((t) => t.dirty);
        if (dirty.length === 0) return; // clean → default close
        event.preventDefault();
        if (closePromptRef.current) return;
        closePromptRef.current = true;
        try {
          const choice = await askChoice(
            '退出前保存更改？',
            '以下文档有未保存的修改，是否在退出前保存？',
            [
              { label: '不保存直接退出', value: 'discard', danger: true },
              { label: '保存全部并退出', value: 'save', primary: true },
            ],
            true,
            { inline: true, files: dirty.map((t) => t.title) },
          );
          if (choice === 'save') {
            const ok = await saveAllDirty();
            if (ok) await getCurrentWindow().destroy();
          } else if (choice === 'discard') {
            // The user explicitly chose to discard: do not bring these back on next launch.
            for (const t of dirty) clearDraftFor(t.draftKey);
            await getCurrentWindow().destroy();
          }
        } catch (e) {
          askError('退出失败', e);
        } finally {
          closePromptRef.current = false;
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [askError, askChoice, clearDraftFor, saveAllDirty]);

  // -------------------------------------------------------------------------
  // Editor & preview callbacks
  // -------------------------------------------------------------------------

  const handleEditorView = useCallback((view: EditorView | null) => {
    editorViewRef.current = view;
  }, []);

  const handleEditorLink = useCallback((anchor: HTMLAnchorElement) => {
    const dest = anchor.getAttribute('data-flowmd-link') || '';
    const kind = anchor.getAttribute('data-flowmd-kind') || '';
    const entry = anchor.getAttribute('data-flowmd-entry') || undefined;
    const fragment = anchor.getAttribute('data-flowmd-fragment') || undefined;
    const title = anchor.getAttribute('title') || undefined;
    void handleOpenLinkRef.current(dest, kind, entry, fragment, title);
  }, []);

  /** Save clipboard images for `tabId` and return Markdown image tokens to insert. Pastes are serialized. */
  const pasteImagesForTab = useCallback(
    async (tabId: string, files: File[]): Promise<string[] | null> => {
      const run = async (): Promise<string[] | null> => {
        const tab = tabsRef.current.find((t) => t.id === tabId);
        if (!tab) return null;
        if (tab.readOnly) {
          showToast(
            tab.kind === 'mdz'
              ? '只读归档：不能粘贴或添加图片'
              : '只读文档：不能粘贴图片，请直接打开原文件',
          );
          return null;
        }
        const refs: { ref: string }[] = [];
        let skipped = 0;

        if (tab.kind === 'mdz') {
          if (!tab.archiveId || !tab.workspace) {
            askError('粘贴图片失败', new Error('归档会话已失效，请重新打开归档'));
            return null;
          }
          const archiveId = tab.archiveId;
          let ws = tab.workspace;
          const target = mdzPasteTarget(tab.entry);
          for (const file of files) {
            const ext = imageExtFromMime(file.type);
            if (!ext) {
              skipped++;
              continue;
            }
            try {
              const b64 = await fileToBase64(file);
              const unique = uniqueMdzPasteEntry(
                ws.entries.map((e) => e.path),
                target,
                ext,
                Date.now(),
                ++pasteSeqRef.current,
              );
              const next = await mdzAddBinary(archiveId, unique.entry, b64);
              ws = next;
              applyWorkspace(archiveId, next);
              refs.push({ ref: markdownAssetRef(target.assetsDirName, unique.fileName) });
            } catch (e) {
              askError('粘贴图片失败', e);
              break;
            }
          }
        } else if (tab.path) {
          // Already-saved local document: write straight into its sibling `<doc>.assets/`.
          for (const file of files) {
            const ext = imageExtFromMime(file.type);
            if (!ext) {
              skipped++;
              continue;
            }
            try {
              const b64 = await fileToBase64(file);
              const res = await localAssetWrite(tab.path, ext, b64);
              refs.push({ ref: markdownAssetRef(res.assetsDirName, res.fileName) });
            } catch (e) {
              askError('粘贴图片失败', e);
              break;
            }
          }
        } else {
          // Unsaved local document: keep images in pending-assets until the first save.
          let pid = pendingIdsRef.current.get(tabId) ?? tab.pendingId;
          let pdir = tab.pendingDir;
          for (const file of files) {
            const ext = imageExtFromMime(file.type);
            if (!ext) {
              skipped++;
              continue;
            }
            try {
              if (!pid) {
                pid = newPendingId(Date.now(), ++pasteSeqRef.current);
                pendingIdsRef.current.set(tabId, pid);
              }
              const b64 = await fileToBase64(file);
              const info = await pendingAssetWrite(pid, ext, b64);
              pdir = info.dir;
              const currentPid = pid;
              const currentDir = pdir;
              setTabs((prev) =>
                prev.map((t) =>
                  t.id === tabId ? { ...t, pendingId: currentPid, pendingDir: currentDir } : t,
                ),
              );
              refs.push({ ref: pendingAssetRef(currentPid, info.fileName) });
            } catch (e) {
              askError('粘贴图片失败', e);
              break;
            }
          }
          if (!refs.length && pid && !pdir) {
            pendingIdsRef.current.delete(tabId);
          }
        }

        if (skipped > 0) showToast(`已跳过 ${skipped} 张不支持的剪贴板图片格式`);
        if (!refs.length) return null;
        return imageTokens(refs);
      };
      const queued = pasteQueueRef.current.then(run);
      pasteQueueRef.current = queued.catch(() => undefined);
      return queued;
    },
    [applyWorkspace, askError, showToast],
  );

  const editorCallbacks = useMemo(
    () => ({
      onChange: (text: string) => {
        const id = activeIdRef.current;
        if (!id) return;
        setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, text, dirty: text !== t.savedText } : t)));
      },
      onCursor: (line: number, col: number) => {
        const id = activeIdRef.current;
        if (!id) return;
        setTabs((prev) =>
          prev.map((t) =>
            t.id === id && (t.cursor.line !== line || t.cursor.col !== col) ? { ...t, cursor: { line, col } } : t,
          ),
        );
      },
      onScroll: () => {
        const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
        const view = editorViewRef.current;
        if (!tab || !view || tab.viewMode !== 'split') return;
        const now = performance.now();
        const s = syncRef.current;
        if (s.owner === 'preview' && now - s.time < 150) return;
        s.owner = 'editor';
        s.time = now;
        const { line, frac } = getTopVisibleLine(view);
        previewRef.current?.scrollToLine(line, frac);
      },
      onOpenLink: (anchor: HTMLAnchorElement) => handleEditorLink(anchor),
      getRenderContext: () => {
        const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
        const remote = loadRemoteRef.current;
        if (!tab) {
          return {
            resolveImage: () => ({ kind: 'broken', reason: '没有打开的文档' }) as AssetResolution,
            resolveLink: () => ({ kind: 'broken', reason: '没有打开的文档' }) as AssetResolution,
            loadRemoteImages: remote,
          };
        }
        return buildRenderContext(tab, remote);
      },
      onPasteImages: (files: File[]) => {
        const tabId = activeIdRef.current;
        if (!tabId) return Promise.resolve(null);
        return pasteImagesForTab(tabId, files);
      },
    }),
    [handleEditorLink, pasteImagesForTab],
  );

  const handlePreviewJump = useCallback((line: number) => {
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (!tab || tab.viewMode === 'read') return;
    const view = editorViewRef.current;
    if (view) revealLineInEditor(view, line);
  }, []);

  const handlePreviewScrollLine = useCallback((line: number, frac: number) => {
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (!tab || tab.viewMode !== 'split') return;
    setPreviewTopLine((prev) => (prev === line ? prev : line));
    const now = performance.now();
    const s = syncRef.current;
    if (s.owner === 'editor' && now - s.time < 150) return;
    s.owner = 'preview';
    s.time = now;
    const view = editorViewRef.current;
    if (view) scrollEditorToLine(view, line, frac);
  }, []);

  /** Scroll the given tab (by id) to a heading fragment; used for cross-document links. */
  const scrollTabToFragment = useCallback((tabId: string, fragment: string) => {
    window.setTimeout(() => {
      const t = tabsRef.current.find((x) => x.id === tabId);
      if (!t || activeIdRef.current !== tabId) return;
      let plain = fragment;
      try {
        plain = decodeURIComponent(fragment);
      } catch {
        /* keep raw */
      }
      const { headings: hs } = renderMarkdown(t.text, buildRenderContext(t, loadRemoteRef.current));
      const hit = hs.find((h) => h.id === plain || h.id === fragment);
      if (!hit) return;
      if (t.viewMode === 'split' || t.viewMode === 'read') previewRef.current?.scrollToAnchor(hit.id);
      if (editorViewRef.current) {
        const view = editorViewRef.current;
        const line = Math.max(1, Math.min(hit.line, view.state.doc.lines));
        view.dispatch({ selection: { anchor: view.state.doc.line(line).from }, effects: [] });
        if (!settingsRef.current.typewriterMode) scrollEditorToLine(view, hit.line, 0);
      }
      setPreviewTopLine(hit.line);
    }, 140);
  }, []);

  /** Follow an out-of-archive / into-archive link from a `.mdz` document (M4.3).
   *  Navigation is read-only and gated by the trust boundary (§9.6). */
  const openMdzExternalLink = useCallback(
    async (tab: Tab, rawDest: string) => {
      if (tab.kind !== 'mdz' || !tab.workspace) return;
      const archivePath = tab.path;
      const workspaceRoot = workspaceFolderRef.current || null;
      let r: ResolvedHostLink;
      try {
        r = await mdzResolveHostLink(archivePath, tab.entry, rawDest, workspaceRoot, false);
      } catch (e) {
        askError('无法解析外链', e);
        return;
      }
      if (r.kind === 'confirm') {
        const target = r.path || rawDest;
        const ok = await askConfirm(
          '打开信任边界之外的链接？',
          `该链接指向归档之外，且不在当前信任边界（文件夹工作区，或归档所在目录及其子树）内。\n\n目标绝对路径：\n${target}\n\n确认后只会以只读方式打开，不会写入或修改任何归档或文件。`,
          '确认并只读打开',
        );
        if (!ok) return;
        try {
          r = await mdzResolveHostLink(archivePath, tab.entry, rawDest, workspaceRoot, true);
        } catch (e) {
          askError('无法解析外链', e);
          return;
        }
      }
      if (r.kind === 'unresolved') {
        showToast(`链接无法解析：${r.message || r.reason || rawDest}`);
        return;
      }
      if (r.kind === 'url') {
        const url = r.path || rawDest;
        const ok = await askConfirm('打开外部链接', `将在系统默认浏览器中打开：\n${url}`, '打开');
        if (!ok) return;
        try {
          await openExternalUrl(url);
        } catch (e) {
          askError('无法打开外部链接', e);
        }
        return;
      }
      if (r.kind === 'internal') {
        if (r.entry) {
          const id = await openMdzDoc(tab.workspace, r.entry);
          if (id && r.fragment) scrollTabToFragment(id, r.fragment);
        }
        return;
      }
      if (r.kind === 'host' && r.path) {
        const target = r.path;
        if (/\.(md|markdown)$/i.test(target)) {
          await openPath(target, { readOnly: true });
          if (r.fragment) {
            const opened = tabsRef.current.find(
              (t) => t.kind === 'local' && t.path === normPath(target) && t.readOnly,
            );
            if (opened) scrollTabToFragment(opened.id, r.fragment);
          }
        } else {
          const ok = await askConfirm(
            '用系统默认程序打开文件？',
            `目标文件：\n${target}\n\n该文件将以只读方式交给系统默认程序打开，不会修改归档。`,
            '打开',
          );
          if (!ok) return;
          try {
            await fsOpenWithSystem(target);
          } catch (e) {
            askError('无法打开文件', e);
          }
        }
        return;
      }
      if (r.kind === 'archive' && r.path) {
        const targetArchive = normPath(r.path);
        let docEntry = r.entry || '';
        try {
          // A link to the archive itself (no inner entry) opens its manifest entry point.
          let ws: MdzWorkspace | null = null;
          if (!docEntry) {
            ws = await mdzOpenLinked(targetArchive, null);
            docEntry = ws.entryPoint || '';
            if (!docEntry) {
              void mdzClose(ws.archiveId).catch(() => undefined);
              showToast('无法确定目标归档的入口文档');
              return;
            }
          }
          const existing = tabsRef.current.find(
            (t) =>
              t.kind === 'mdz' &&
              t.readOnly === true &&
              normPath(t.path) === targetArchive &&
              t.entry === docEntry,
          );
          if (existing) {
            if (ws) void mdzClose(ws.archiveId).catch(() => undefined);
            setActiveId(existing.id);
            if (r.fragment) scrollTabToFragment(existing.id, r.fragment);
            return;
          }
          if (!ws) ws = await mdzOpenLinked(targetArchive, docEntry);
          const id = await openMdzDoc(ws, docEntry);
          if (id && r.fragment) scrollTabToFragment(id, r.fragment);
          showToast(`已只读打开 ${baseName(targetArchive)} → ${docEntry}`);
        } catch (e) {
          askError('无法只读打开归档', e);
        }
        return;
      }
      showToast(`链接无法解析：${rawDest}`);
    },
    [askConfirm, askError, openMdzDoc, openPath, scrollTabToFragment, showToast],
  );

  const handleOpenLink = useCallback(
    async (dest: string, kind: string, entry?: string, fragment?: string, title?: string) => {
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
      if (!tab) return;

      if (kind === 'mdz-host' || kind === 'mdz-archive') {
        await openMdzExternalLink(tab, dest);
        return;
      }

      if (kind === 'external') {
        const url = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dest) ? dest : `https://${dest}`;
        const ok = await askConfirm('打开外部链接', `将在系统默认浏览器中打开：\n${url}`, '打开');
        if (!ok) return;
        try {
          await openExternalUrl(url);
        } catch (e) {
          askError('无法打开外部链接', e);
        }
        return;
      }

      if (kind === 'fragment') {
        // Editor-side fragment anchor: move the editor to the matching heading and keep preview in sync.
        let plain = fragment ?? '';
        try {
          plain = decodeURIComponent(plain);
        } catch {
          /* keep raw */
        }
        const { headings: hs } = renderMarkdown(tab.text, buildRenderContext(tab, loadRemoteRef.current));
        const hit = hs.find((h) => h.id === plain || h.id === fragment);
        if (hit) {
          if (tab.viewMode === 'split' || tab.viewMode === 'read') previewRef.current?.scrollToAnchor(hit.id);
          const view = editorViewRef.current;
          if (view) {
            const line = Math.max(1, Math.min(hit.line, view.state.doc.lines));
            view.dispatch({ selection: { anchor: view.state.doc.line(line).from }, effects: [] });
            if (!settingsRef.current.typewriterMode) scrollEditorToLine(view, hit.line, 0);
          }
          setPreviewTopLine(hit.line);
        }
        return;
      }

      if (kind === 'internal-md') {
        if (entry && tab.kind === 'mdz' && tab.workspace) {
          const id = await openMdzDoc(tab.workspace, entry);
          if (id && fragment) scrollTabToFragment(id, fragment);
        }
        return;
      }

      if (kind === 'local-md') {
        if (entry) {
          await openPath(entry);
          if (fragment) {
            const opened = tabsRef.current.find((t) => t.kind === 'local' && t.path === normPath(entry));
            if (opened) scrollTabToFragment(opened.id, fragment);
          }
        }
        return;
      }

      if (kind === 'asset') {
        showToast(tab.kind === 'mdz' ? '这是归档内的资源文件，不是可打开的文档' : '这是本地资源文件，不是可打开的文档');
        return;
      }

      showToast(`链接无法解析：${dest}${title ? `（${title}）` : ''}`);
    },
    [askConfirm, askError, openMdzDoc, openMdzExternalLink, openPath, scrollTabToFragment, showToast],
  );
  const handleOpenLinkRef = useRef(handleOpenLink);
  handleOpenLinkRef.current = handleOpenLink;

  const handlePreviewOpenLink = useCallback(
    (dest: string, kind: string, entry?: string, fragment?: string, title?: string) => {
      void handleOpenLinkRef.current(dest, kind, entry, fragment, title);
    },
    [],
  );

  const handlePreviewHeadings = useCallback((next: Heading[]) => {
    setHeadings(next);
  }, []);

  // -------------------------------------------------------------------------
  // Editor / preview sync effects
  // -------------------------------------------------------------------------

  // Rebuild live-preview widgets when the render context changes (remote-image toggle,
  // archive version bump after saving a .mdz, …).
  useEffect(() => {
    const view = editorViewRef.current;
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (view && tab?.viewMode === 'live') refreshLivePreview(view);
  }, [previewCtxKey]);

  // Outline for live / source modes (split / read modes update it from the preview render).
  useEffect(() => {
    if (!active || active.viewMode === 'split' || active.viewMode === 'read') return;
    const timer = window.setTimeout(() => {
      const { headings: hs } = renderMarkdown(active.text, buildRenderContext(active, loadRemoteRef.current));
      setHeadings(hs);
    }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id, active?.text, active?.viewMode, previewCtxKey]);

  // Reset per-tab transient state when switching tabs.
  useEffect(() => {
    const tab = tabsRef.current.find((t) => t.id === activeId);
    setPreviewTopLine(tab && tab.cursor.line > 1 ? tab.cursor.line : 1);
    setHeadings((prev) => (prev.length ? [] : prev));
  }, [activeId]);

  // Reset scroll-sync ownership when leaving split mode.
  useEffect(() => {
    if (mode !== 'split') syncRef.current = { owner: null, time: 0 };
  }, [mode]);

  // Drag divider between editor and preview in split mode.
  const onDividerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const target = e.currentTarget;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events may carry a pointerId that has no active pointer */
    }
    document.body.classList.add('is-resizing');
    const rect = container.getBoundingClientRect();
    const onMove = (ev: PointerEvent) => {
      const ratio = (ev.clientX - rect.left) / rect.width;
      setSplitRatio(Math.min(0.75, Math.max(0.25, ratio)));
    };
    const onUp = () => {
      document.body.classList.remove('is-resizing');
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  }, []);

  const resetSplitRatio = useCallback(() => setSplitRatio(0.5), []);

  const jumpToHeading = useCallback(
    (h: Heading) => {
      if (mode === 'split' || mode === 'read') previewRef.current?.scrollToAnchor(h.id);
      const view = editorViewRef.current;
      if (view) {
        const line = Math.max(1, Math.min(h.line, view.state.doc.lines));
        view.dispatch({ selection: { anchor: view.state.doc.line(line).from }, effects: [] });
        if (!settingsRef.current.typewriterMode) scrollEditorToLine(view, h.line, 0);
        view.focus();
      }
      setPreviewTopLine(h.line);
    },
    [mode],
  );

  // Keep the active outline item visible inside the sidebar.
  const outlineActive = useMemo(() => {
    if (!headings.length) return -1;
    const line = mode === 'split' ? previewTopLine : (active?.cursor.line ?? 1);
    let idx = -1;
    for (let i = 0; i < headings.length; i++) {
      if (headings[i].line <= line) idx = i;
      else break;
    }
    return idx;
  }, [headings, mode, previewTopLine, active?.cursor.line]);

  useEffect(() => {
    const el = outlineListRef.current?.querySelector<HTMLElement>('.outline-item.current');
    el?.scrollIntoView({ block: 'nearest' });
  }, [outlineActive]);

  const onTabbarWheel = useCallback((e: ReactWheelEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY;
  }, []);

  // -------------------------------------------------------------------------
  // Derived display values
  // -------------------------------------------------------------------------

  const stats = useMemo(() => {
    const text = active?.text ?? '';
    const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
    const words = (text.match(/[A-Za-z0-9_'-]+/g) ?? []).length;
    return { words: cjk + words, chars: text.length };
  }, [active?.text]);

  const modeLabel = mode === 'live' ? '实时预览' : mode === 'source' ? '源码' : mode === 'split' ? '分栏' : '阅读';
  const isReading = mode === 'read' && !!active;

  const viewModeMeta: Record<ViewMode, { label: string; icon: IconName; title: string }> = {
    live: { label: '实时预览', icon: 'eye', title: '实时预览（Ctrl+1，Ctrl+/ 切换）' },
    source: { label: '源码', icon: 'code', title: '源码（Ctrl+2，Ctrl+/ 切换）' },
    split: { label: '分栏', icon: 'columns', title: '分栏：左侧编辑 · 右侧预览（Ctrl+3，Ctrl+\\ 切换）' },
    read: {
      label: '阅读',
      icon: 'book',
      title: '阅读模式：沉浸阅读，仅保留正文与标题栏（Ctrl+4 切换，Esc 退出）',
    },
  };

  // Sidebar view: archive tabs (outline / files / assets) exist for .mdz tabs;
  // local tabs get outline, plus a files tab when a folder workspace is open.
  const workspace = active?.kind === 'mdz' ? active.workspace : undefined;
  const localFolderWs = !workspace ? folderWs : null;
  const sideView: SidebarView = workspace
    ? sidebarView
    : localFolderWs && sidebarView === 'files'
      ? 'files'
      : 'outline';
  const outlineTab = {
    id: 'outline' as SidebarView,
    label: '大纲',
    icon: 'list' as IconName,
    count: headings.length,
    title: '当前文档的标题大纲',
  };
  const sideTabs: { id: SidebarView; label: string; icon: IconName; count: number; title: string }[] =
    workspace
      ? [
          outlineTab,
          {
            id: 'files',
            label: '文件',
            icon: 'folder',
            count: workspace.documents.length,
            title: '归档内的全部 Markdown 文档',
          },
          {
            id: 'assets',
            label: '资源',
            icon: 'package',
            count: workspace.entries.filter((e) => e.kind !== 'markdown').length,
            title: '归档内的图片、样式与数据资源',
          },
        ]
      : localFolderWs
        ? [
            outlineTab,
            {
              id: 'files',
              label: '文件',
              icon: 'folder',
              count: localFolderWs.markdownCount + localFolderWs.mdzCount,
              title: '文件夹工作区内的 Markdown 文档与 .mdz 归档',
            },
          ]
        : [];

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <div className={`app ${isReading ? 'reading-mode' : ''}`}>
      <TitleBar
        title={active?.title ?? ''}
        dirty={!!active?.dirty}
        readOnly={!!active?.readOnly}
        reading={isReading}
        onExitReading={() => actionsRef.current.toggleRead()}
      />
      <div className="reading-hotzone" aria-hidden="true" />
      <div className="top-chrome">
      <header className="toolbar">
        <div className="tb-group">
          <button type="button" className="tb" onClick={newUntitled} title="新建文档（Ctrl+N）">
            <Icon name="file-plus" />
            <span>新建</span>
          </button>
          <button
            type="button"
            className="tb"
            onClick={() => void handleOpenDialog()}
            title="打开 .md / .mdz（Ctrl+O）"
          >
            <Icon name="folder" />
            <span>打开</span>
          </button>
          <button
            type="button"
            className="tb"
            onClick={() => void handleNewArchive()}
            title="新建 .mdz 归档：project 模式，自带一篇 index.md 入口文档"
          >
            <Icon name="archive" />
            <span>新建归档</span>
          </button>
          <button type="button" className="tb" onClick={saveActive} disabled={!active || active.readOnly} title={active?.readOnly ? '只读文档不能保存，请直接打开原文件' : '保存（Ctrl+S）'}>
            <Icon name="save" />
            <span>保存</span>
            {active?.dirty && !active.readOnly && <span className="tb-dot" aria-label="有未保存的修改" />}
          </button>
          <button
            type="button"
            className="tb"
            onClick={handleSaveAs}
            disabled={!active || active.readOnly}
            title={
              active?.readOnly
                ? '只读文档不能另存或写回'
                : active?.kind === 'mdz'
                  ? '归档另存为：把整个 .mdz 复制到新位置（Ctrl+Shift+S）'
                  : '另存为（Ctrl+Shift+S）'
            }
          >
            <Icon name="save-as" />
            <span>另存为</span>
          </button>
          <button
            type="button"
            className="tb"
            onClick={packActive}
            disabled={!active || active.kind === 'mdz' || active.readOnly}
            title={
              active?.readOnly
                ? '只读文档不能打包'
                : active?.kind === 'mdz'
                  ? '当前文档已在归档内，保存时会直接写回归档'
                  : '把当前文档及引用的本地图片打包为 .mdz 归档'
            }
          >
            <Icon name="package" />
            <span>打包为 .mdz</span>
          </button>
          <div className="menu-anchor" ref={exportMenuRef}>
            <button
              type="button"
              className={`tb ${exportMenuOpen ? 'open' : ''}`}
              onClick={() => setExportMenuOpen((v) => !v)}
              disabled={!active || exporting}
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              data-export-menu="true"
              title="导出：单文件 HTML、打印 / PDF、Pandoc Word / LaTeX（Ctrl+Shift+E）"
            >
              <Icon name="download" />
              <span>导出</span>
              <span className="menu-caret" aria-hidden="true">
                <Icon name="chevron" size={11} />
              </span>
            </button>
            {exportMenuOpen && (
              <div className="menu-pop" role="menu" aria-label="导出">
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  data-export-action="html"
                  disabled={exporting}
                  onClick={() => void exportHtml()}
                >
                  <Icon name="download" size={15} />
                  <span className="menu-item-main">
                    <span className="menu-item-title">
                      导出为 HTML <span className="menu-badge">单文件</span>
                    </span>
                    <span className="menu-item-hint">
                      离线自包含：内联主题、公式、图表与本地 / 归档图片
                    </span>
                  </span>
                  <span className="menu-kbd">Ctrl+Shift+E</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  data-export-action="print"
                  disabled={exporting}
                  onClick={() => void printActive()}
                >
                  <Icon name="file" size={15} />
                  <span className="menu-item-main">
                    <span className="menu-item-title">打印 / 导出 PDF…</span>
                    <span className="menu-item-hint">调用系统打印对话框，可选择「另存为 PDF」</span>
                  </span>
                  <span className="menu-kbd">Ctrl+P</span>
                </button>
                <div className="menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  data-export-action="docx"
                  disabled={exporting}
                  onClick={() => void exportPandoc('docx')}
                  title={
                    pandocInfo && !pandocInfo.available
                      ? '未检测到 Pandoc，点击查看安装说明'
                      : '通过 Pandoc 导出 Word 文档'
                  }
                >
                  <Icon name="file" size={15} />
                  <span className="menu-item-main">
                    <span className="menu-item-title">
                      导出 Word（.docx） <span className="menu-badge">Pandoc</span>
                    </span>
                    <span className="menu-item-hint">仅本地 .md 文档；由 Pandoc 转换排版</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  data-export-action="tex"
                  disabled={exporting}
                  onClick={() => void exportPandoc('tex')}
                  title={
                    pandocInfo && !pandocInfo.available
                      ? '未检测到 Pandoc，点击查看安装说明'
                      : '通过 Pandoc 导出 LaTeX 文档'
                  }
                >
                  <Icon name="code" size={15} />
                  <span className="menu-item-main">
                    <span className="menu-item-title">
                      导出 LaTeX（.tex） <span className="menu-badge">Pandoc</span>
                    </span>
                    <span className="menu-item-hint">仅本地 .md 文档；生成可编译的 LaTeX 源文件</span>
                  </span>
                </button>
                <div className="menu-foot">
                  {pandocInfo === null ? (
                    '正在检测 Pandoc…'
                  ) : pandocInfo.available ? (
                    <>
                      <strong>已检测到 Pandoc{pandocInfo.version ? ` ${pandocInfo.version}` : ''}</strong>
                      ：可导出 Word / LaTeX
                    </>
                  ) : (
                    <>
                      未检测到 Pandoc：安装后可导出 Word / LaTeX（详见 <strong>pandoc.org</strong>）
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="tb-spacer" />
        <div className="seg" role="group" aria-label="视图模式">
          {(['live', 'source', 'split', 'read'] as ViewMode[]).map((m) => {
            const meta = viewModeMeta[m];
            return (
              <button
                key={m}
                type="button"
                className={`seg-btn ${mode === m ? 'on' : ''}`}
                disabled={!active}
                aria-pressed={mode === m}
                title={meta.title}
                onClick={() => active && actionsRef.current.setMode(m)}
              >
                <Icon name={meta.icon} size={14} />
                <span>{meta.label}</span>
              </button>
            );
          })}
        </div>
        <div className="tb-sep" />
        <div className="tb-group">
          <button
            type="button"
            className={`tb toggle ${sidebarOpen ? 'on' : ''}`}
            aria-pressed={sidebarOpen}
            title={sidebarOpen ? '隐藏大纲侧栏' : '显示大纲侧栏'}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <Icon name="list" />
            <span>大纲</span>
          </button>
          <button
            type="button"
            className={`tb toggle ${loadRemoteImages ? 'on' : ''}`}
            role="switch"
            aria-checked={loadRemoteImages}
            title="默认拦截外部图片；开启后才加载 https 远程图片"
            onClick={() => setLoadRemoteImages((v) => !v)}
          >
            <Icon name="image" />
            <span>远程图片</span>
            <span className={`switch ${loadRemoteImages ? 'on' : ''}`} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`tb toggle icon-only${settings.focusMode ? ' on' : ''}`}
            aria-pressed={settings.focusMode}
            aria-label="焦点模式"
            data-toggle="focus"
            title={settings.focusMode ? '焦点模式已开启：点击关闭（F8）' : '焦点模式：淡化当前段落以外的内容（F8）'}
            onClick={toggleFocusMode}
          >
            <Icon name="focus" />
          </button>
          <button
            type="button"
            className={`tb toggle icon-only${settings.typewriterMode ? ' on' : ''}`}
            aria-pressed={settings.typewriterMode}
            aria-label="打字机模式"
            data-toggle="typewriter"
            title={
              settings.typewriterMode
                ? '打字机模式已开启：点击关闭（F9）'
                : '打字机模式：光标所在行保持在编辑区中央（F9）'
            }
            onClick={toggleTypewriterMode}
          >
            <Icon name="typewriter" />
          </button>
          <button
            type="button"
            className="tb icon-only"
            aria-label="设置"
            title="设置（Ctrl+,）"
            onClick={openSettings}
          >
            <Icon name="settings" />
          </button>
        </div>
      </header>

      <div
        className="tabbar"
        role="tablist"
        onWheel={onTabbarWheel}
        onDoubleClick={(e) => {
          if (e.target === e.currentTarget) newUntitled();
        }}
        title="双击空白处新建文档"
      >
        {tabs.map((t) => (
          <div
            key={t.id}
            role="tab"
            aria-selected={t.id === activeId}
            tabIndex={-1}
            className={`tab ${t.id === activeId ? 'active' : ''} ${t.dirty ? 'dirty' : ''}`}
            title={`${t.title}${t.dirty ? ' · 未保存' : ''}\n${
              t.kind === 'mdz' ? `${t.path} → ${t.entry}` : t.path || '尚未保存到磁盘'
            }`}
            onClick={() => setActiveId(t.id)}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                void closeTab(t.id);
              }
            }}
          >
            {t.kind === 'mdz' ? <span className="tab-badge">mdz</span> : <Icon name="file" size={13} />}
            <span className="tab-title">{t.title}</span>
            {t.readOnly && (
              <span className="tab-ro" title="只读（通过 .mdz 外链打开）">
                只读
              </span>
            )}
            {t.dirty && <span className="tab-dot" aria-label="未保存" />}
            <button
              type="button"
              className="tab-close"
              aria-label={`关闭 ${t.title}`}
              title="关闭（点击或鼠标中键）"
              onClick={(e) => {
                e.stopPropagation();
                void closeTab(t.id);
              }}
            >
              <Icon name="x" size={11} />
            </button>
          </div>
        ))}
        <button type="button" className="tab-add" title="新建文档（Ctrl+N）" onClick={newUntitled}>
          +
        </button>
      </div>
      </div>

      <div className="workspace">
        {sidebarOpen && (
          <aside className="sidebar">
            {workspace || localFolderWs ? (
              <div
                className="sidebar-tabs"
                role="tablist"
                aria-label="侧栏视图"
                data-archive-id={workspace?.archiveId}
                data-workspace={localFolderWs ? 'folder' : undefined}
              >
                {sideTabs.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={sideView === t.id}
                    className={`sidebar-tab ${sideView === t.id ? 'on' : ''}`}
                    title={t.title}
                    onClick={() => setSidebarView(t.id)}
                  >
                    <Icon name={t.icon} size={13} />
                    <span>{t.label}</span>
                    <span className="sidebar-tab-count">{t.count}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="sidebar-head">
                <span className="sidebar-title">
                  <Icon name="list" size={13} />
                  大纲
                </span>
                {headings.length > 0 && <span className="sidebar-count">{headings.length}</span>}
                <button
                  type="button"
                  className="sidebar-open-folder"
                  title="打开文件夹作为工作区（文件树 + 外部变更监听）"
                  onClick={() => void handleOpenFolder()}
                >
                  <Icon name="folder" size={12} />
                  <span>文件夹</span>
                </button>
              </div>
            )}
            {sideView === 'outline' && (
            <div className="outline" ref={outlineListRef}>
              {headings.length === 0 && (
                <div className="outline-empty">{active ? '当前文档没有标题' : '打开文档后显示大纲'}</div>
              )}
              {headings.map((h, i) => (
                <button
                  key={`${h.id}-${h.line}`}
                  type="button"
                  className={`outline-item level-${h.level} ${i === outlineActive ? 'current' : ''}`}
                  style={{ paddingLeft: `${12 + (h.level - 1) * 12}px` }}
                  title={`第 ${h.line} 行 · ${h.text}`}
                  aria-current={i === outlineActive ? 'location' : undefined}
                  onClick={() => jumpToHeading(h)}
                >
                  {h.text || '(空标题)'}
                </button>
              ))}
            </div>
            )}
            {sideView === 'files' && workspace && (
              <FileTreePanel
                workspace={workspace}
                activeEntry={active?.entry ?? ''}
                collapsed={collapsedDirs}
                onToggleDir={toggleDir}
                onOpenDoc={(entry) => void openMdzDoc(workspace, entry)}
                onNewDoc={() => void handleArchiveNewDoc(workspace)}
                onRenameDoc={(entry) => void handleArchiveRenameDoc(workspace, entry)}
                onSetEntry={(entry) => void handleArchiveSetEntry(workspace, entry)}
                onDeleteDoc={(entry) => void handleArchiveDelete(workspace, entry, true)}
              />
            )}
            {sideView === 'files' && localFolderWs && (
              <FolderTreePanel
                workspace={localFolderWs}
                activePath={active?.path ?? ''}
                collapsed={collapsedDirs}
                onToggleDir={toggleDir}
                onOpenFile={(entry) => {
                  if (entry.kind === 'mdz') void openMdz(entry.path);
                  else void openPath(entry.path);
                }}
                onDeleteFile={(entry) => void handleDeleteWorkspaceFile(entry)}
                onRefresh={() => void refreshFolderWorkspace()}
                onOpenFolder={() => void handleOpenFolder()}
                onCloseFolder={handleCloseFolder}
              />
            )}
            {sideView === 'assets' && workspace && (
              <AssetsPanel
                workspace={workspace}
                exportingEntry={exportingEntry}
                onExport={(entry) => void handleExportEntry(entry)}
                onAddFiles={() => void handleArchiveAddFiles(workspace)}
                onRenameAsset={(entry) => void handleArchiveRenameAsset(workspace, entry)}
                onDeleteAsset={(entry) => void handleArchiveDelete(workspace, entry, false)}
              />
            )}
            {sideView === 'outline' && active?.kind === 'mdz' && active.workspace && (
              <div className="sidebar-meta">
                <div className="sidebar-subhead">
                  <Icon name="archive" size={12} />
                  MDZip 归档
                </div>
                <div className="meta-row">
                  <span>标题</span>
                  <b title={active.workspace.title}>{active.workspace.title || '—'}</b>
                </div>
                <div className="meta-row">
                  <span>入口</span>
                  <b title={active.workspace.entryPoint}>{active.workspace.entryPoint || '—'}</b>
                </div>
                <div className="meta-row">
                  <span>文档 / 条目</span>
                  <b>
                    {active.workspace.documents.length} / {active.workspace.entries.length}
                  </b>
                </div>
                <div className="meta-row">
                  <span>规范版本</span>
                  <b>{active.workspace.specVersion || '—'}</b>
                </div>
                <div className="meta-badges">
                  <span className={`chip ${active.workspace.conformance === 'conforming' ? 'ok' : 'warn'}`}>
                    {active.workspace.conformance === 'conforming' ? '一致性通过' : '恢复打开'}
                  </span>
                  <span className="chip" title="归档修订版本（每次保存 +1，资源 URL 随之刷新）">
                    v{active.workspace.archiveVersion}
                  </span>
                </div>
                {active.workspace.diagnostics.length > 0 && (
                  <div
                    className="meta-diag"
                    title={active.workspace.diagnostics.map((d) => d.message).join('\n')}
                  >
                    <Icon name="alert" size={12} />
                    {active.workspace.diagnostics.length} 条诊断
                  </div>
                )}
              </div>
            )}
          </aside>
        )}

        {!active ? (
          <div className="empty">
            <div className="empty-mark">F</div>
            <h2>开始写作</h2>
            <p>本地优先的 Markdown 编辑器，支持实时预览、分栏对照与 MDZip（.mdz）归档。</p>
            <div className="empty-actions">
              <button type="button" className="btn primary" onClick={newUntitled}>
                <Icon name="file-plus" />
                <span>新建文档</span>
                <kbd>Ctrl+N</kbd>
              </button>
              <button type="button" className="btn" onClick={() => void handleOpenDialog()}>
                <Icon name="folder" />
                <span>打开文件</span>
                <kbd>Ctrl+O</kbd>
              </button>
              <button type="button" className="btn" onClick={() => void handleOpenFolder()}>
                <Icon name="folder" />
                <span>打开文件夹</span>
              </button>
              <button type="button" className="btn" onClick={() => void handleNewArchive()}>
                <Icon name="archive" />
                <span>新建归档</span>
              </button>
            </div>
            <div className="empty-tips">
              <span><kbd>Ctrl+1</kbd> 实时预览</span>
              <span><kbd>Ctrl+2</kbd> 源码</span>
              <span><kbd>Ctrl+3</kbd> 分栏</span>
              <span><kbd>Ctrl+4</kbd> 阅读</span>
              <span><kbd>Ctrl+Tab</kbd> 切换标签</span>
            </div>
          </div>
        ) : (
          <div className="editor-area">
            {active.readOnly && (
              <div className="readonly-banner" role="note">
                <Icon name="info" size={14} />
                <span>
                  {active.kind === 'mdz'
                    ? '只读归档：通过外链打开，不能修改或保存其中的任何条目'
                    : '只读文档：通过 .mdz 外链打开，不能修改或写回原文件'}
                </span>
              </div>
            )}
            {active.kind === 'local' && active.externalChange && (
              <div className="external-banner" role="alert">
                <Icon name="alert" size={15} />
                <div className="external-banner-text">
                  <b>
                    {active.externalChange.kind === 'deleted'
                      ? '磁盘文件已在外部被移动或删除'
                      : '磁盘文件已在外部被修改'}
                  </b>
                  <span title={active.path}>
                    {active.externalChange.kind === 'deleted'
                      ? `${baseName(active.path)} 已不在原位置；当前内容仍在编辑器中。`
                      : `${baseName(active.path)} 同时存在外部版本和你的未保存修改，请选择保留哪一份。`}
                  </span>
                </div>
                <div className="external-banner-actions">
                  {active.externalChange.kind === 'modified' && (
                    <button
                      type="button"
                      className="btn small primary"
                      onClick={() => void reloadTabFromDisk(active.id)}
                    >
                      加载磁盘版本
                    </button>
                  )}
                  {active.externalChange.kind === 'modified' && (
                    <button type="button" className="btn small" onClick={() => keepLocalVersion(active.id)}>
                      保留我的修改
                    </button>
                  )}
                  <button type="button" className="btn small" onClick={() => void saveTab(active, true)}>
                    另存为…
                  </button>
                  {active.externalChange.kind === 'deleted' && (
                    <button type="button" className="btn small" onClick={() => keepLocalVersion(active.id)}>
                      稍后处理
                    </button>
                  )}
                </div>
              </div>
            )}
            <div
              className={`panes ${mode === 'split' ? 'split' : ''} ${mode === 'read' ? 'read' : ''}`}
              ref={splitContainerRef}
            >
              <div
                className="pane pane-editor"
                style={
                  mode === 'read'
                    ? { display: 'none' }
                    : mode === 'split'
                      ? { flex: `0 0 ${splitRatio * 100}%`, width: `${splitRatio * 100}%` }
                      : undefined
                }
              >
                <EditorPane
                  key={active.id}
                  text={active.text}
                  live={mode === 'live'}
                  lineNumbers={settings.lineNumbers && mode !== 'live'}
                  focusMode={settings.focusMode}
                  typewriterMode={settings.typewriterMode}
                  readOnly={active.readOnly === true}
                  callbacks={editorCallbacks}
                  onView={handleEditorView}
                />
                {mode === 'split' && <div className="pane-label">编辑</div>}
              </div>
              {mode === 'split' && (
                <div
                  className="split-divider"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="调整编辑与预览宽度"
                  title="拖动调整宽度，双击恢复 50 / 50"
                  onPointerDown={onDividerDown}
                  onDoubleClick={resetSplitRatio}
                >
                  <span className="split-handle" />
                </div>
              )}
              {(mode === 'split' || mode === 'read') && (
                <div className={`pane ${mode === 'read' ? 'pane-reading' : 'pane-preview'}`}>
                  <Preview
                    ref={previewRef}
                    text={active.text}
                    ctxKey={previewCtxKey}
                    getRenderContext={() => buildRenderContext(active, loadRemoteRef.current)}
                    onHeadings={handlePreviewHeadings}
                    onJumpLine={handlePreviewJump}
                    onOpenLink={handlePreviewOpenLink}
                    onScrollLine={handlePreviewScrollLine}
                  />
                  {mode === 'split' && <div className="pane-label">预览</div>}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <footer className="statusbar">
        <div className="status-left">
          {active ? (
            active.kind === 'mdz' ? (
              <>
                <span className="status-chip mdz">MDZ</span>
                {active.readOnly && <span className="status-chip readonly">只读</span>}
                <span className="status-path" title={`${active.path} → ${active.entry}`}>
                  <b>{active.entry}</b>
                  <span className="muted"> · {baseName(active.path)}</span>
                </span>
              </>
            ) : (
              <>
                {active.readOnly && <span className="status-chip readonly">只读</span>}
                <span className="status-path" title={active.path || '尚未保存到磁盘'}>
                  {active.path || '尚未保存到磁盘'}
                </span>
              </>
            )
          ) : (
            <span className="status-path">就绪</span>
          )}
        </div>
        <div className="status-right">
          {active && (
            <>
              <span
                className={`status-save ${
                  active.readOnly
                    ? 'readonly'
                    : active.dirty
                      ? 'dirty'
                      : active.kind === 'local' && !active.path
                        ? 'draft'
                        : active.savedVia === 'auto'
                          ? 'auto'
                          : 'clean'
                }`}
                title={
                  active.readOnly
                    ? '通过 .mdz 外链以只读方式打开，不会写入磁盘'
                    : active.savedVia === 'auto' && !active.dirty
                      ? '已由自动保存写入磁盘'
                      : active.dirty
                        ? '修改尚未写入磁盘'
                        : undefined
                }
              >
                <i />
                {active.readOnly
                  ? '只读'
                  : active.dirty
                    ? '未保存'
                    : active.kind === 'local' && !active.path
                      ? '草稿'
                      : active.savedVia === 'auto'
                        ? '已自动保存'
                        : '已保存'}
              </span>
              <span className="status-sep" />
              <span className="status-item" title="光标位置">
                行 {active.cursor.line}，列 {active.cursor.col}
              </span>
              <span className="status-item" title="字数（中文字符 + 英文词）与字符数">
                {stats.words} 字 · {stats.chars} 字符
              </span>
              <span className="status-item" title="编码与换行">
                {active.encoding} · {active.eol.toUpperCase()}
              </span>
              <span className="status-mode">{modeLabel}</span>
            </>
          )}
        </div>
      </footer>

      {modal && (
        <ModalView
          modal={modal}
          onClose={() => setModal(null)}
          settings={settings}
          onSettingsChange={updateSettings}
          onSettingsReset={resetSettings}
        />
      )}

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          <Icon name="check" size={14} />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

function ModalView({
  modal,
  onClose,
  settings,
  onSettingsChange,
  onSettingsReset,
}: {
  modal: ModalState;
  onClose: () => void;
  settings: Settings;
  onSettingsChange: (patch: Partial<Settings> | ((prev: Settings) => Partial<Settings>)) => void;
  onSettingsReset: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);

  const cancelOrClose = useCallback(() => {
    if (modal.kind === 'error') onClose();
    else if (modal.kind === 'confirm') modal.resolve(false);
    else if (modal.kind === 'prompt') modal.resolve(null);
    else if (modal.kind === 'settings') onClose();
    else if (modal.cancellable) modal.resolve(null);
  }, [modal, onClose]);

  useEffect(() => {
    // Move focus into the dialog so keyboard users land on the primary action.
    // (Prompt dialogs focus + select their text input inside PromptDialog instead.)
    if (modal.kind !== 'prompt') {
      const primary = boxRef.current?.querySelector<HTMLButtonElement>('button[data-primary="true"]');
      (primary ?? boxRef.current?.querySelector<HTMLButtonElement>('button'))?.focus();
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelOrClose();
      } else if (e.key === 'Enter') {
        const activeEl = document.activeElement as HTMLElement | null;
        // Let focused controls handle Enter natively; otherwise trigger the primary action.
        if (
          activeEl &&
          boxRef.current?.contains(activeEl) &&
          (activeEl.tagName === 'BUTTON' ||
            activeEl.tagName === 'INPUT' ||
            activeEl.tagName === 'SELECT' ||
            activeEl.tagName === 'TEXTAREA')
        ) {
          return;
        }
        const btn = boxRef.current?.querySelector<HTMLButtonElement>('button[data-primary="true"]');
        if (btn) {
          e.preventDefault();
          e.stopPropagation();
          btn.click();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [cancelOrClose, modal]);

  if (modal.kind === 'error') {
    return (
      <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div className="modal" role="alertdialog" aria-modal="true" ref={boxRef}>
          <div className="modal-head error">
            <span className="modal-icon error">
              <Icon name="alert" size={16} />
            </span>
            <h3>{modal.title}</h3>
            {modal.code && <span className="modal-code">{modal.code}</span>}
          </div>
          <div className="modal-body">
            <p className="modal-message">{modal.message}</p>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn primary" data-primary="true" onClick={onClose}>
              确定
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (modal.kind === 'confirm') {
    return (
      <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && modal.resolve(false)}>
        <div className="modal" role="dialog" aria-modal="true" ref={boxRef}>
          <div className="modal-head">
            <span className="modal-icon info">
              <Icon name="info" size={16} />
            </span>
            <h3>{modal.title}</h3>
          </div>
          <div className="modal-body">
            <p className="modal-message pre">{modal.message}</p>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => modal.resolve(false)}>
              取消
            </button>
            <button type="button" className="btn primary" data-primary="true" onClick={() => modal.resolve(true)}>
              {modal.confirmLabel || '确认'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (modal.kind === 'prompt') {
    return <PromptDialog modal={modal} boxRef={boxRef} />;
  }

  if (modal.kind === 'settings') {
    return (
      <SettingsDialog
        settings={settings}
        onChange={onSettingsChange}
        onReset={onSettingsReset}
        onClose={onClose}
        boxRef={boxRef}
      />
    );
  }

  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => e.target === e.currentTarget && modal.cancellable && modal.resolve(null)}
    >
      <div
        className={`modal ${modal.inline ? 'inline-choice' : ''}`}
        role="dialog"
        aria-modal="true"
        ref={boxRef}
      >
        <div className="modal-head">
          <span className="modal-icon info">
            <Icon name="info" size={16} />
          </span>
          <h3>{modal.title}</h3>
        </div>
        <div className="modal-body">
          <p className="modal-message">{modal.message}</p>
          {modal.inline && modal.files && modal.files.length > 0 && (
            <div className="modal-file-list">
              {modal.files.slice(0, 6).map((name, i) => (
                <span className="modal-file-item" key={`${name}-${i}`} title={name}>
                  <Icon name="file" size={13} />
                  <span className="modal-file-name">{name}</span>
                </span>
              ))}
              {modal.files.length > 6 && (
                <span className="modal-file-more">另有 {modal.files.length - 6} 个文档</span>
              )}
            </div>
          )}
          {!modal.inline && (
            <div className="choice-list">
              {modal.options.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`btn option ${opt.primary ? 'primary' : ''} ${opt.danger ? 'danger' : ''}`}
                  data-primary={opt.primary ? 'true' : undefined}
                  onClick={() => modal.resolve(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}
        </div>
        {modal.inline ? (
          <div className="modal-actions inline">
            <div className="modal-actions-left">
              {modal.options
                .filter((opt) => opt.danger)
                .map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className="btn danger"
                    onClick={() => modal.resolve(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
            </div>
            <div className="modal-actions-right">
              {modal.cancellable && (
                <button type="button" className="btn" onClick={() => modal.resolve(null)}>
                  取消
                </button>
              )}
              {modal.options
                .filter((opt) => !opt.danger && !opt.primary)
                .map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className="btn"
                    onClick={() => modal.resolve(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              {modal.options
                .filter((opt) => opt.primary)
                .map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className="btn primary"
                    data-primary="true"
                    onClick={() => modal.resolve(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
            </div>
          </div>
        ) : (
          modal.cancellable && (
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => modal.resolve(null)}>
                取消
              </button>
            </div>
          )
        )}
      </div>
    </div>
  );
}

/** Single-line text prompt with inline validation (e.g. new archive document path). */
function PromptDialog({
  modal,
  boxRef,
}: {
  modal: Extract<ModalState, { kind: 'prompt' }>;
  boxRef: RefObject<HTMLDivElement | null>;
}) {
  const [value, setValue] = useState(modal.initialValue);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    // Select the file name without its extension so typing replaces it directly.
    const dot = el.value.lastIndexOf('.');
    const slash = el.value.lastIndexOf('/');
    if (dot > slash + 1) el.setSelectionRange(0, dot);
    else el.select();
  }, []);

  const submit = () => {
    const msg = modal.validate(value);
    if (msg) {
      setError(msg);
      inputRef.current?.focus();
      return;
    }
    modal.resolve(value.trim());
  };

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && modal.resolve(null)}>
      <div className="modal" role="dialog" aria-modal="true" ref={boxRef}>
        <div className="modal-head">
          <span className="modal-icon info">
            <Icon name="file-plus" size={16} />
          </span>
          <h3>{modal.title}</h3>
        </div>
        <div className="modal-body">
          <p className="modal-message">{modal.message}</p>
          <input
            ref={inputRef}
            className={`modal-input ${error ? 'invalid' : ''}`}
            type="text"
            value={value}
            placeholder={modal.placeholder}
            spellCheck={false}
            autoComplete="off"
            aria-label={modal.title}
            aria-invalid={error ? true : undefined}
            onChange={(e) => {
              setValue(e.target.value);
              if (error) setError(null);
            }}
          />
          {error ? (
            <p className="modal-hint error" role="alert">
              <Icon name="alert" size={12} />
              <span>{error}</span>
            </p>
          ) : (
            <p className="modal-hint">按 Enter 确认，Esc 取消；省略扩展名时自动补 .md</p>
          )}
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => modal.resolve(null)}>
            取消
          </button>
          <button type="button" className="btn primary" data-primary="true" onClick={submit}>
            {modal.confirmLabel || '确定'}
          </button>
        </div>
      </div>
    </div>
  );
}