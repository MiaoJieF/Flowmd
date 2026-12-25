/**
 * Appearance & editor settings: model, normalization and application to the DOM.
 * All values are persisted inside App's `Prefs` (localStorage) and applied as
 * CSS custom properties / data-attributes on <html>, so every component (UI,
 * CodeMirror, preview, mermaid) follows the active theme automatically.
 */

export type ThemeMode = 'light' | 'dark' | 'sepia' | 'system';
export type ResolvedTheme = 'light' | 'dark' | 'sepia';
export type AccentName = 'graphite' | 'blue' | 'violet' | 'green' | 'orange' | 'rose';
export type EditorFontKey = 'system' | 'mono' | 'serif' | 'kai' | 'yahei';
export type PreviewFontKey = 'system' | 'serif' | 'kai' | 'yahei';
export type ContentWidthKey = 'narrow' | 'medium' | 'wide' | 'full';

export interface Settings {
  theme: ThemeMode;
  accent: AccentName;
  /** Editor & preview base font size in px (12–22, step 0.5). */
  fontSize: number;
  editorFont: EditorFontKey;
  previewFont: PreviewFontKey;
  contentWidth: ContentWidthKey;
  lineNumbers: boolean;
  /** Dim everything outside the paragraph / block under the cursor. */
  focusMode: boolean;
  /** Keep the cursor line vertically centred in the editor. */
  typewriterMode: boolean;
  /** Silently save named local Markdown files after a short idle pause. */
  autoSave: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'light',
  accent: 'graphite',
  fontSize: 15.5,
  editorFont: 'system',
  previewFont: 'system',
  contentWidth: 'medium',
  lineNumbers: true,
  focusMode: false,
  typewriterMode: false,
  autoSave: true,
};

export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 22;
export const FONT_SIZE_STEP = 0.5;

export function clampFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SETTINGS.fontSize;
  const clamped = Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, value));
  return Math.round(clamped / FONT_SIZE_STEP) * FONT_SIZE_STEP;
}

export const THEME_OPTIONS: { value: ThemeMode; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'sepia', label: '暖纸' },
  { value: 'system', label: '跟随系统' },
];

export const ACCENT_OPTIONS: { value: AccentName; label: string; color: string }[] = [
  { value: 'graphite', label: '石墨黑', color: '#27272a' },
  { value: 'blue', label: '海洋蓝', color: '#2563eb' },
  { value: 'violet', label: '紫罗兰', color: '#7c3aed' },
  { value: 'green', label: '松石绿', color: '#059669' },
  { value: 'orange', label: '落日橙', color: '#ea580c' },
  { value: 'rose', label: '玫瑰红', color: '#e11d48' },
];

export const EDITOR_FONT_OPTIONS: { value: EditorFontKey; label: string }[] = [
  { value: 'system', label: '系统默认' },
  { value: 'mono', label: '等宽字体' },
  { value: 'serif', label: '宋体 / 衬线' },
  { value: 'kai', label: '楷体' },
  { value: 'yahei', label: '微软雅黑' },
];

export const PREVIEW_FONT_OPTIONS: { value: PreviewFontKey; label: string }[] = [
  { value: 'system', label: '系统默认' },
  { value: 'serif', label: '宋体 / 衬线' },
  { value: 'kai', label: '楷体' },
  { value: 'yahei', label: '微软雅黑' },
];

export const WIDTH_OPTIONS: { value: ContentWidthKey; label: string; hint: string }[] = [
  { value: 'narrow', label: '适中', hint: '720px' },
  { value: 'medium', label: '标准', hint: '880px' },
  { value: 'wide', label: '宽屏', hint: '1080px' },
  { value: 'full', label: '全宽', hint: '占满面板' },
];

const FONT_STACKS: Record<EditorFontKey | PreviewFontKey, string> = {
  system: 'var(--font-text)',
  mono: "var(--font-mono)",
  serif: "'Source Han Serif SC', 'Noto Serif SC', 'SimSun', 'Songti SC', Georgia, serif",
  kai: "'KaiTi', 'STKaiti', 'Kaiti SC', 'FangSong', serif",
  yahei: "'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', sans-serif",
};

const WIDTH_CSS: Record<ContentWidthKey, string> = {
  narrow: '720px',
  medium: '880px',
  wide: '1080px',
  full: '100%',
};

/** Validate an untrusted value (e.g. from localStorage) into a complete Settings object. */
export function normalizeSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
  const r = raw as Record<string, unknown>;
  const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
    typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
  return {
    theme: pick(r.theme, THEME_OPTIONS.map((o) => o.value), DEFAULT_SETTINGS.theme),
    accent: pick(r.accent, ACCENT_OPTIONS.map((o) => o.value), DEFAULT_SETTINGS.accent),
    fontSize: typeof r.fontSize === 'number' ? clampFontSize(r.fontSize) : DEFAULT_SETTINGS.fontSize,
    editorFont: pick(r.editorFont, EDITOR_FONT_OPTIONS.map((o) => o.value), DEFAULT_SETTINGS.editorFont),
    previewFont: pick(r.previewFont, PREVIEW_FONT_OPTIONS.map((o) => o.value), DEFAULT_SETTINGS.previewFont),
    contentWidth: pick(r.contentWidth, WIDTH_OPTIONS.map((o) => o.value), DEFAULT_SETTINGS.contentWidth),
    lineNumbers: typeof r.lineNumbers === 'boolean' ? r.lineNumbers : DEFAULT_SETTINGS.lineNumbers,
    focusMode: typeof r.focusMode === 'boolean' ? r.focusMode : DEFAULT_SETTINGS.focusMode,
    typewriterMode: typeof r.typewriterMode === 'boolean' ? r.typewriterMode : DEFAULT_SETTINGS.typewriterMode,
    autoSave: typeof r.autoSave === 'boolean' ? r.autoSave : DEFAULT_SETTINGS.autoSave,
  };
}

/** Resolve `system` against the OS colour-scheme preference. */
export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  if (mode !== 'system') return mode;
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export interface ExportAppearance {
  theme: ResolvedTheme;
  accent: AccentName;
  /** Inline CSS custom properties for the exported HTML root element. */
  inlineStyle: string;
}

/** Snapshot the active appearance settings for a self-contained export document. */
export function exportAppearance(s: Settings): ExportAppearance {
  const theme = resolveTheme(s.theme);
  const inlineStyle = [
    `--editor-font-size:${s.fontSize}px`,
    `--editor-font:${FONT_STACKS[s.editorFont]}`,
    `--preview-font:${FONT_STACKS[s.previewFont]}`,
    `--content-width:${WIDTH_CSS[s.contentWidth]}`,
  ].join(';');
  return { theme, accent: s.accent, inlineStyle };
}

/** Apply theme + typography settings to the document root. */
export function applySettings(s: Settings): void {
  const root = document.documentElement;
  const resolved = resolveTheme(s.theme);
  root.dataset.theme = resolved;
  root.dataset.themeMode = s.theme;
  root.dataset.accent = s.accent;
  root.style.colorScheme = resolved === 'dark' ? 'dark' : 'light';
  root.style.setProperty('--editor-font-size', `${s.fontSize}px`);
  root.style.setProperty('--editor-font', FONT_STACKS[s.editorFont]);
  root.style.setProperty('--preview-font', FONT_STACKS[s.previewFont]);
  root.style.setProperty('--content-width', WIDTH_CSS[s.contentWidth]);
}