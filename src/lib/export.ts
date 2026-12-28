/**
 * M4.1 export pipeline:
 *  - Single-file, self-contained HTML (inline theme CSS + KaTeX fonts, inlined
 *    local / .mdz images as data URIs, rendered KaTeX + Mermaid SVG).
 *  - Printable HTML fragment for the in-app print / Save-as-PDF flow.
 *
 * The standalone HTML shares the app's CSS (including @media print rules) so an
 * exported file looks like the preview and prints cleanly offline.
 */
import { fsReadBase64, mdzReadBase64, type Base64Asset, type MdzWorkspace } from './api';
import { relativeFileHref } from './exportPath';
import { renderMarkdown, type RenderContext } from './markdown';
import { parsePendingAssetRef } from './imagePaste';
import { buildMdzIndex, resolveMdzDest } from './mdzLinks';
import { dirName, normPath, resolveLocalDest } from './paths';
import { buildRenderContext } from './renderCtx';
import { hydrateRichForExport } from './rich';
import type { ExportAppearance } from './settings';

export interface ExportSource {
  kind: 'local' | 'mdz';
  title: string;
  path: string;
  entry: string;
  workspace?: MdzWorkspace | null;
  /** Pending-assets directory for an unsaved local document that already contains pasted images. */
  pendingDir?: string;
  text: string;
}

export interface ExportBuildOptions {
  appearance: ExportAppearance;
  loadRemoteImages: boolean;
  /** Destination file of the exported HTML; used to rewrite local `.md` links. */
  destPath?: string;
}

export interface ExportStats {
  inlinedImages: number;
  remoteImages: number;
  brokenImages: number;
  mermaidErrors: number;
  rewrittenLinks: number;
  archiveLinks: number;
}

export interface ExportBodyResult {
  bodyHtml: string;
  stats: ExportStats;
  warnings: string[];
}

export interface ExportHtmlResult extends ExportBodyResult {
  html: string;
}

function emptyStats(): ExportStats {
  return {
    inlinedImages: 0,
    remoteImages: 0,
    brokenImages: 0,
    mermaidErrors: 0,
    rewrittenLinks: 0,
    archiveLinks: 0,
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

function replaceImageWithBroken(img: HTMLImageElement, dest: string, reason: string): void {
  const span = document.createElement('span');
  span.className = 'flowmd-broken-image';
  span.title = `图片无法内联：${dest || '(空)'}${reason ? `（${reason}）` : ''}`;
  span.textContent = img.getAttribute('alt') || '图片无法显示';
  img.replaceWith(span);
}

// ---------------------------------------------------------------------------
// Image inlining
// ---------------------------------------------------------------------------

async function inlineImages(
  root: HTMLElement,
  source: ExportSource,
  loadRemoteImages: boolean,
  stats: ExportStats,
  warnings: string[],
): Promise<void> {
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img'));
  if (imgs.length === 0) return;

  const baseDir = source.path ? dirName(source.path) : '';
  const ws = source.workspace;
  const mdzIndex = source.kind === 'mdz' && ws ? buildMdzIndex(ws.entries.map((e) => e.path)) : null;
  const failed: string[] = [];

  await Promise.all(
    imgs.map(async (img) => {
      const dest = img.getAttribute('data-flowmd-dest') ?? '';
      let asset: Base64Asset | null = null;
      let failure = '';

      if (source.kind === 'mdz' && ws && mdzIndex) {
        const r = resolveMdzDest(source.entry, dest, mdzIndex, ws.hostPath);
        if (r.kind === 'internal' && !r.isMarkdown) {
          try {
            asset = await mdzReadBase64(ws.archiveId, r.entry);
          } catch {
            failure = `无法读取归档图片 ${r.entry}`;
          }
        } else if (r.kind === 'external') {
          if (loadRemoteImages && /^https?:\/\//i.test(r.url)) {
            // Remote images are never fetched by the exporter; keep the URL and warn.
            stats.remoteImages++;
            img.setAttribute('referrerpolicy', 'no-referrer');
            img.removeAttribute('loading');
            return;
          }
          failure = '外部图片未内联';
        } else if (r.kind === 'internal' && r.isMarkdown) {
          failure = '链接指向 Markdown 文档，不是图片';
        } else if (r.kind === 'unresolved') {
          failure = r.reason;
        } else if (r.kind === 'outside' || r.kind === 'into-archive') {
          failure = '跨出归档的图片默认不自动加载';
        } else {
          failure = '图片路径无效';
        }
      } else if (source.kind === 'local') {
        const pending = parsePendingAssetRef(dest);
        if (pending && source.pendingDir) {
          const pendingPath = `${normPath(source.pendingDir).replace(/\/$/, '')}/${pending.fileName}`;
          try {
            asset = await fsReadBase64(pendingPath);
          } catch {
            failure = `无法读取临时图片 ${pendingPath}`;
          }
        } else if (pending) {
          failure = '临时图片目录不可用';
        } else {
          const r = resolveLocalDest(baseDir, dest);
          if (r.kind === 'file') {
            try {
              asset = await fsReadBase64(r.path);
            } catch {
              failure = `无法读取图片 ${r.path}`;
            }
          } else if (r.kind === 'external') {
            if (loadRemoteImages && /^https?:\/\//i.test(r.url)) {
              stats.remoteImages++;
              img.setAttribute('referrerpolicy', 'no-referrer');
              img.removeAttribute('loading');
              return;
            }
            failure = '外部图片未内联';
          } else if (r.kind === 'fragment') {
            failure = '图片地址为空';
          } else {
            failure = r.reason;
          }
        }
      } else {
        failure = '无法解析图片来源';
      }

      if (asset) {
        img.setAttribute('src', `data:${asset.mime};base64,${asset.base64}`);
        img.removeAttribute('loading');
        stats.inlinedImages++;
      } else {
        stats.brokenImages++;
        failed.push(dest || '(空)');
        replaceImageWithBroken(img, dest, failure || '无法内联图片');
      }
    }),
  );

  if (stats.brokenImages > 0) {
    const list = Array.from(new Set(failed)).slice(0, 3).join('、');
    warnings.push(`${stats.brokenImages} 张图片无法内联（${list}）`);
  }
  if (stats.remoteImages > 0) {
    warnings.push(`${stats.remoteImages} 张远程图片保留原网址，不参与离线内联`);
  }
}

// ---------------------------------------------------------------------------
// Link rewriting
// ---------------------------------------------------------------------------

function rewriteLinks(
  root: HTMLElement,
  destPath: string | undefined,
  stats: ExportStats,
): void {
  const anchors = Array.from(root.querySelectorAll<HTMLAnchorElement>('a[data-flowmd-link]'));
  for (const a of anchors) {
    const kind = a.getAttribute('data-flowmd-kind') || '';
    const entry = a.getAttribute('data-flowmd-entry') || '';
    const fragment = a.getAttribute('data-flowmd-fragment') || '';
    switch (kind) {
      case 'external':
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        break;
      case 'fragment':
        if (fragment) a.setAttribute('href', `#${fragment}`);
        break;
      case 'local-md':
        if (destPath && entry) {
          a.setAttribute('href', relativeFileHref(destPath, entry, fragment || undefined));
          stats.rewrittenLinks++;
        } else {
          a.removeAttribute('href');
          a.classList.add('export-unresolved-link');
          a.title = `本地文档：${entry}`;
        }
        break;
      case 'internal-md': {
        a.removeAttribute('href');
        a.classList.add('export-internal-link');
        const frag = fragment ? `（#${fragment}）` : '';
        a.title = `归档内文档：${entry}${frag}（独立 HTML 无法直接跳转到归档内部）`;
        stats.archiveLinks++;
        break;
      }
      case 'mdz-host':
      case 'mdz-archive': {
        a.removeAttribute('href');
        a.classList.add('export-unresolved-link');
        a.title =
          kind === 'mdz-archive'
            ? '指向其他归档的链接：独立 HTML 无法只读打开归档'
            : `归档外链接：${a.getAttribute('data-flowmd-link') || ''}（独立 HTML 无法访问归档外文件）`;
        stats.archiveLinks++;
        break;
      }
      case 'broken':
        a.removeAttribute('href');
        a.classList.add('export-unresolved-link');
        break;
      default:
        break;
    }
  }
}

// ---------------------------------------------------------------------------
// Rich content + attribute cleanup
// ---------------------------------------------------------------------------

const STRIP_ATTRS = [
  'data-flowmd-link',
  'data-flowmd-kind',
  'data-flowmd-entry',
  'data-flowmd-fragment',
  'data-flowmd-dest',
  'data-flowmd-toc',
  'data-src-line',
  'data-src-line-end',
];

function cleanupExportDom(root: HTMLElement): void {
  for (const el of Array.from(root.querySelectorAll('*'))) {
    for (const attr of STRIP_ATTRS) el.removeAttribute(attr);
    // Rendered hydration placeholders no longer need their raw source copies.
    if (el.classList.contains('md-math')) {
      el.removeAttribute('data-math');
      el.removeAttribute('data-math-ready');
      el.removeAttribute('data-math-display');
    }
    if (el.classList.contains('md-mermaid')) {
      el.removeAttribute('data-mermaid');
      el.removeAttribute('data-mermaid-key');
      el.removeAttribute('data-mermaid-state');
    }
  }
}

async function buildExportBody(
  source: ExportSource,
  options: ExportBuildOptions,
): Promise<ExportBodyResult> {
  const ctx: RenderContext = buildRenderContext(source, options.loadRemoteImages);
  const rendered = renderMarkdown(source.text, ctx);
  const container = document.createElement('div');
  container.innerHTML = rendered.html;

  const stats = emptyStats();
  const warnings: string[] = [];

  await inlineImages(container, source, options.loadRemoteImages, stats, warnings);
  rewriteLinks(container, options.destPath, stats);
  if (stats.archiveLinks > 0) {
    warnings.push(
      `${stats.archiveLinks} 个归档内文档链接无法在独立 HTML 中直接跳转，已保留为不可点击的提示样式`,
    );
  }

  const rich = await hydrateRichForExport(container, options.appearance.theme === 'dark');
  stats.mermaidErrors = rich.mermaidErrors;
  if (rich.mermaidErrors > 0) {
    warnings.push(`${rich.mermaidErrors} 个 Mermaid 图表渲染失败，导出中保留了错误说明`);
  }

  cleanupExportDom(container);
  return { bodyHtml: container.innerHTML, stats, warnings };
}

// ---------------------------------------------------------------------------
// CSS collection & font inlining
// ---------------------------------------------------------------------------

function extractCssUrls(text: string): string[] {
  const out: string[] = [];
  const re = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const url = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (url) out.push(url);
  }
  return out;
}

function resolveCssUrl(url: string, base: string): string | null {
  try {
    return new URL(url, base).href;
  } catch {
    return null;
  }
}

function isWoff2(url: string): boolean {
  return /\.woff2(?:[?#]|$)/i.test(url);
}

async function fetchAsDataUrl(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  // Force the font MIME so the data URI is unambiguous regardless of server headers.
  const blob = new Blob([buf], { type: 'font/woff2' });
  return await new Promise<string>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(fr.error ?? new Error('读取字体失败'));
    fr.readAsDataURL(blob);
  });
}

interface FontFacePlan {
  text: string;
  url: string;
  dataUrl: string | null;
}

/**
 * Collect every stylesheet rule currently applied to the app (styles.css + the
 * bundled KaTeX CSS) into one CSS text. `@font-face` rules are reduced to their
 * `.woff2` source and inlined as data URIs so the export works fully offline.
 */
async function collectExportCss(): Promise<{ css: string; warnings: string[] }> {
  const rules: { text: string; base: string }[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let list: CSSRuleList;
    try {
      list = sheet.cssRules;
    } catch {
      continue;
    }
    const base = sheet.href || document.baseURI;
    for (const rule of Array.from(list)) {
      rules.push({ text: rule.cssText, base });
    }
  }

  const tokens: (string | FontFacePlan)[] = [];
  const fontUrlCache = new Map<string, Promise<string>>();
  const warnings: string[] = [];

  for (const { text, base } of rules) {
    const trimmed = text.trimStart();
    if (trimmed.startsWith('@font-face')) {
      const urls = extractCssUrls(text);
      const woff2 = urls.find((u) => !u.startsWith('data:') && isWoff2(u));
      if (!woff2) continue; // Only woff2 faces are embedded.
      const resolved = resolveCssUrl(woff2, base);
      if (!resolved) {
        warnings.push('部分字体地址无法解析，未内嵌到导出文件中');
        continue;
      }
      if (!fontUrlCache.has(resolved)) fontUrlCache.set(resolved, fetchAsDataUrl(resolved));
      tokens.push({ text, url: resolved, dataUrl: null });
    } else {
      tokens.push(text);
    }
  }

  // Fetch all planned fonts in parallel, then build @font-face blocks.
  const plans = tokens.filter((t): t is FontFacePlan => typeof t !== 'string');
  await Promise.all(
    plans.map(async (plan) => {
      try {
        plan.dataUrl = await fontUrlCache.get(plan.url)!;
      } catch {
        plan.dataUrl = null;
      }
    }),
  );

  let failedFonts = 0;
  const rendered = tokens.map((t) => {
    if (typeof t === 'string') return t;
    if (!t.dataUrl) {
      failedFonts++;
      return '';
    }
    // Replace the whole src descriptor (which may list woff/ttf fallbacks) with the woff2 data URI.
    return t.text.replace(/src\s*:[^;}]+;?/i, `src: url("${t.dataUrl}") format("woff2");`);
  });
  if (failedFonts > 0) warnings.push(`${failedFonts} 个字体未内嵌（读取失败），导出文件将回退到系统字体`);

  return { css: rendered.join('\n'), warnings };
}

const EXPORT_STANDALONE_CSS = `
/* Flowmd export overrides (standalone page) */
html { height: auto !important; min-height: 100% !important; overflow: auto !important; background: var(--bg); }
body.flowmd-export {
  height: auto !important;
  min-height: 100% !important;
  overflow: auto !important;
  user-select: text;
  -webkit-user-select: text;
  background: var(--bg);
  color: var(--text);
  display: block;
}
`.trim();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Build a complete self-contained HTML document for the given tab content. */
export async function buildExportHtml(
  source: ExportSource,
  options: ExportBuildOptions,
): Promise<ExportHtmlResult> {
  // Reset the per-call font plan list before collecting CSS.
  const { css, warnings: cssWarnings } = await collectExportCss();
  const body = await buildExportBody(source, options);
  const title = source.title || 'Flowmd 导出';
  const appearance = options.appearance;

  const html = `<!doctype html>
<html lang="zh-CN" data-theme="${appearance.theme}" data-accent="${appearance.accent}" style="${escapeAttr(appearance.inlineStyle)}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="generator" content="Flowmd" />
<title>${escapeHtml(title)}</title>
<style>
${css}
${EXPORT_STANDALONE_CSS}
</style>
</head>
<body class="flowmd-export">
<main class="preview-scroll export-page">
${body.bodyHtml}
</main>
</body>
</html>
`;

  return {
    html,
    bodyHtml: body.bodyHtml,
    stats: body.stats,
    warnings: [...cssWarnings, ...body.warnings],
  };
}

/** Build the printable body markup (same inlining / hydration as the HTML export). */
export async function buildPrintFragment(
  source: ExportSource,
  options: ExportBuildOptions,
): Promise<ExportBodyResult> {
  return buildExportBody(source, options);
}