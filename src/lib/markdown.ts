import MarkdownIt from 'markdown-it';
import type StateBlock from 'markdown-it/lib/rules_block/state_block.mjs';
import type StateInline from 'markdown-it/lib/rules_inline/state_inline.mjs';
import anchor from 'markdown-it-anchor';
import footnote from 'markdown-it-footnote';
import taskLists from 'markdown-it-task-lists';
import mark from 'markdown-it-mark';
import hljs from 'highlight.js/lib/common';
import DOMPurify from 'dompurify';

export type AssetResolution =
  | { kind: 'ok'; url: string }
  | { kind: 'external'; url: string }
  | { kind: 'internal-md'; entry: string; fragment?: string }
  | { kind: 'local-md'; path: string; fragment?: string }
  | { kind: 'mdz-host' }
  | { kind: 'mdz-archive' }
  | { kind: 'fragment'; fragment: string }
  | { kind: 'broken'; reason: string; nearMatch?: string };

export interface RenderContext {
  resolveImage: (dest: string) => AssetResolution;
  resolveLink: (dest: string) => AssetResolution;
  loadRemoteImages?: boolean;
}

export interface Heading {
  level: number;
  text: string;
  line: number;
  id: string;
}

export interface SourceBlock {
  startLine: number; // 0-based, inclusive
  endLine: number; // 0-based, exclusive
  tokens: MdToken[];
}

type MdToken = ReturnType<MarkdownIt['parse']>[number];

interface RenderEnv {
  ctx: RenderContext;
  tocHtml?: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// GitHub-like slugs; keeps CJK characters, lowercases ASCII, spaces become '-'.
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}\-_]/gu, '');
}

const md: MarkdownIt = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: false,
  breaks: false,
  highlight(str: string, lang: string): string {
    const language = (lang || '').trim().split(/\s+/)[0];
    if (language && hljs.getLanguage(language)) {
      try {
        const highlighted = hljs.highlight(str, { language, ignoreIllegals: true }).value;
        return `<pre class="hljs"><code class="language-${escapeHtml(language)}">${highlighted}</code></pre>`;
      } catch {
        /* fall through */
      }
    }
    return `<pre class="hljs"><code>${escapeHtml(str)}</code></pre>`;
  },
});

// Linkify explicit URLs (http://, https://, mailto:, www.) but do not turn bare
// text like `notes.md` or `file.ts` into external links (the .md/.ts TLD trap).
md.linkify.set({ fuzzyLink: false });

md.use(footnote);
md.use(taskLists, { enabled: false, label: true });
md.use(anchor, {
  permalink: false,
  slugify,
  level: [1, 2, 3, 4, 5, 6],
});
md.use(mark); // ==highlight==

// ---------------------------------------------------------------------------
// M3 render extensions: front matter, [toc], $...$ / $$...$$ math, mermaid.
// Math and mermaid are emitted as lightweight placeholders (data-* attributes)
// that `rich.ts` hydrates after DOMPurify, so the sanitizer stays strict.
// ---------------------------------------------------------------------------

function lineText(state: StateBlock, line: number): string {
  return state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
}

/** YAML front matter at the very top of the document: `---` … `---` / `...`. */
function frontMatterRule(state: StateBlock, startLine: number, _endLine: number, silent: boolean): boolean {
  if (startLine !== 0 || state.blkIndent !== 0) return false;
  if (!/^---\s*$/.test(lineText(state, 0))) return false;
  let closeLine = -1;
  for (let ln = 1; ln < state.lineMax; ln++) {
    if (/^(---|\.\.\.)\s*$/.test(lineText(state, ln))) {
      closeLine = ln;
      break;
    }
  }
  if (closeLine === -1) return false;
  if (silent) return true;
  const content = state.getLines(1, closeLine, 0, false).replace(/\n$/, '');
  const token = state.push('front_matter', 'pre', 0);
  token.block = true;
  token.content = content;
  token.markup = '---';
  token.map = [0, closeLine + 1];
  state.line = closeLine + 1;
  return true;
}

/** `[toc]` on its own line expands to a table of contents (filled in at render time). */
function tocBlockRule(state: StateBlock, startLine: number, _endLine: number, silent: boolean): boolean {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const text = lineText(state, startLine).trim();
  if (!/^\[toc\]$/i.test(text)) return false;
  if (silent) return true;
  const token = state.push('flowmd_toc', 'nav', 0);
  token.block = true;
  token.content = text;
  token.map = [startLine, startLine + 1];
  state.line = startLine + 1;
  return true;
}

/** Block math: `$$` … `$$` (multi-line, or inline on one line `$$ x $$`). */
function mathBlockRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const first = lineText(state, startLine).trim();
  if (!first.startsWith('$$')) return false;

  // Single-line form: `$$ E = mc^2 $$`
  if (first.length > 4 && first.endsWith('$$')) {
    const content = first.slice(2, -2).trim();
    if (!content) return false;
    if (silent) return true;
    const token = state.push('math_block', 'math', 0);
    token.block = true;
    token.content = content;
    token.markup = '$$';
    token.map = [startLine, startLine + 1];
    state.line = startLine + 1;
    return true;
  }

  // Multi-line form: opening line may carry content after `$$`; closing line ends with `$$`.
  let closeLine = -1;
  for (let ln = startLine + 1; ln < endLine; ln++) {
    const l = lineText(state, ln).trim();
    if (l.endsWith('$$')) {
      closeLine = ln;
      break;
    }
  }
  if (closeLine === -1) return false;
  if (silent) return true;
  const parts: string[] = [];
  const lead = first.slice(2).trim();
  if (lead) parts.push(lead);
  if (closeLine > startLine + 1) {
    parts.push(state.getLines(startLine + 1, closeLine, 0, false).replace(/\n+$/, ''));
  }
  const tail = lineText(state, closeLine).trim().slice(0, -2).trim();
  if (tail) parts.push(tail);
  const token = state.push('math_block', 'math', 0);
  token.block = true;
  token.content = parts.join('\n').trim();
  token.markup = '$$';
  token.map = [startLine, closeLine + 1];
  state.line = closeLine + 1;
  return true;
}

/** Inline math: `$x$` and inline display `$$x$$` inside a paragraph. */
function mathInlineRule(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const pos = state.pos;
  const max = state.posMax;
  if (src.charCodeAt(pos) !== 0x24 /* $ */) return false;

  const display = pos + 1 < max && src.charCodeAt(pos + 1) === 0x24;
  const start = display ? pos + 2 : pos + 1;
  if (start >= max) return false;
  const first = src.charCodeAt(start);
  if (first === 0x20 || first === 0x09 || first === 0x0a) return false;

  let end = start;
  for (; end < max; end++) {
    const ch = src.charCodeAt(end);
    if (ch === 0x5c /* \ */) {
      end += 1;
      continue;
    }
    if (ch === 0x0a) return false;
    if (ch === 0x24) {
      if (display) {
        if (src.charCodeAt(end + 1) === 0x24) break;
        continue;
      }
      break;
    }
  }
  if (end >= max || end === start) return false;
  const before = src.charCodeAt(end - 1);
  if (before === 0x20 || before === 0x09) return false;
  if (!display) {
    const after = src.charCodeAt(end + 1);
    if (after >= 0x30 && after <= 0x39) return false; // "$5 and $10" is not math
  }
  const content = src.slice(start, end).trim();
  if (!content) return false;
  if (!silent) {
    const token = state.push(display ? 'math_inline_display' : 'math_inline', 'math', 0);
    token.content = content;
    token.markup = display ? '$$' : '$';
  }
  state.pos = display ? end + 2 : end + 1;
  return true;
}

md.block.ruler.before('table', 'front_matter', frontMatterRule);
md.block.ruler.before('fence', 'math_block', mathBlockRule);
md.block.ruler.before('paragraph', 'flowmd_toc', tocBlockRule);
md.inline.ruler.before('escape', 'math_inline', mathInlineRule);

const rawEscape = escapeHtml;

md.renderer.rules.front_matter = (tokens, idx) => {
  const token = tokens[idx];
  return `<pre class="md-frontmatter" data-frontmatter="1">${rawEscape(token.content)}</pre>\n`;
};

md.renderer.rules.math_inline = (tokens, idx) => {
  const tex = tokens[idx].content;
  return `<span class="md-math md-math-inline" data-math="${rawEscape(tex)}">${rawEscape(tex)}</span>`;
};

md.renderer.rules.math_inline_display = (tokens, idx) => {
  const tex = tokens[idx].content;
  return `<span class="md-math md-math-display" data-math-display="1" data-math="${rawEscape(tex)}">${rawEscape(tex)}</span>`;
};

md.renderer.rules.math_block = (tokens, idx) => {
  const tex = tokens[idx].content;
  return `<div class="md-math md-math-block" data-math-display="1" data-math="${rawEscape(tex)}">${rawEscape(tex)}</div>\n`;
};

md.renderer.rules.flowmd_toc = (_tokens, _idx, _options, env) => {
  const tocHtml = (env as RenderEnv | undefined)?.tocHtml;
  return tocHtml ? `${tocHtml}\n` : '';
};

const defaultFenceRule =
  md.renderer.rules.fence ??
  ((tokens, idx, _options, _env, self) => self.renderToken(tokens, idx, _options));

md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const lang = (token.info || '').trim().split(/\s+/)[0].toLowerCase();
  if (lang === 'mermaid') {
    // The source is URI-encoded so the attribute stays on one line; rich.ts decodes it.
    const encoded = encodeURIComponent(token.content);
    return `<div class="md-mermaid" data-mermaid="${rawEscape(encoded)}"><div class="md-mermaid-status">正在渲染图表…</div></div>\n`;
  }
  return defaultFenceRule(tokens, idx, options, env, self);
};

const SANITIZE_CONFIG = {
  ADD_TAGS: ['input'],
  ADD_ATTR: [
    'target',
    'loading',
    'referrerpolicy',
    'checked',
    'disabled',
    'type',
    'data-flowmd-link',
    'data-flowmd-kind',
    'data-flowmd-entry',
    'data-flowmd-fragment',
    'data-flowmd-dest',
    'data-src-line',
    'data-src-line-end',
  ],
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'style', 'link', 'meta', 'base', 'frame', 'frameset'],
  FORBID_ATTR: ['style', 'srcset', 'formaction'],
  ALLOW_DATA_ATTR: true,
};

function sanitize(html: string): string {
  return DOMPurify.sanitize(html, SANITIZE_CONFIG) as unknown as string;
}

// --- Custom renderer rules: rewrite images and links through the render context ---

md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const src = token.attrGet('src') ?? '';
  const alt = token.content || '';
  const title = token.attrGet('title');
  const ctx = (env as RenderEnv).ctx;
  const res = ctx.resolveImage(src);

  if (res.kind === 'ok') {
    token.attrSet('src', res.url);
    token.attrSet('alt', alt);
    token.attrSet('loading', 'lazy');
    // Keep the original Markdown destination so exports can re-resolve local /
    // archive images into data URIs without guessing from the app asset URL.
    token.attrSet('data-flowmd-dest', src);
    if (title) token.attrSet('title', title);
    return self.renderToken(tokens, idx, options);
  }
  if (res.kind === 'external' && ctx.loadRemoteImages && /^https:\/\//i.test(res.url)) {
    token.attrSet('src', res.url);
    token.attrSet('alt', alt);
    token.attrSet('loading', 'lazy');
    token.attrSet('referrerpolicy', 'no-referrer');
    token.attrSet('data-flowmd-dest', src);
    return self.renderToken(tokens, idx, options);
  }
  if (res.kind === 'external') {
    const msg = `外部图片已拦截（默认不自动加载远程资源）：${res.url}`;
    return `<span class="flowmd-broken-image" title="${escapeHtml(msg)}">🖼 ${escapeHtml(alt || '外部图片已拦截')}</span>`;
  }
  const reason = res.kind === 'broken' ? res.reason : '';
  const near = res.kind === 'broken' && res.nearMatch ? `，是否想引用 ${res.nearMatch}？` : '';
  const msg = `图片无法显示：${src}${reason ? `（${reason}${near}）` : ''}`;
  return `<span class="flowmd-broken-image" title="${escapeHtml(msg)}" data-flowmd-dest="${escapeHtml(src)}">${escapeHtml(alt || '图片无法显示')}</span>`;
};

const defaultLinkOpen =
  md.renderer.rules.link_open ??
  ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = token.attrGet('href') ?? '';
  const ctx = (env as RenderEnv).ctx;
  const res = ctx.resolveLink(href);

  token.attrSet('data-flowmd-link', href);
  switch (res.kind) {
    case 'external':
      token.attrSet('href', res.url);
      token.attrSet('data-flowmd-kind', 'external');
      token.attrSet('title', token.attrGet('title') ?? res.url);
      break;
    case 'fragment':
      token.attrSet('href', `#${res.fragment}`);
      token.attrSet('data-flowmd-kind', 'fragment');
      token.attrSet('data-flowmd-fragment', res.fragment);
      break;
    case 'internal-md':
      token.attrSet('href', '#');
      token.attrSet('data-flowmd-kind', 'internal-md');
      token.attrSet('data-flowmd-entry', res.entry);
      if (res.fragment) token.attrSet('data-flowmd-fragment', res.fragment);
      break;
    case 'local-md':
      token.attrSet('href', '#');
      token.attrSet('data-flowmd-kind', 'local-md');
      token.attrSet('data-flowmd-entry', res.path);
      if (res.fragment) token.attrSet('data-flowmd-fragment', res.fragment);
      break;
    case 'ok':
      token.attrSet('href', res.url);
      token.attrSet('data-flowmd-kind', 'asset');
      break;
    case 'mdz-host':
      token.attrSet('href', '#');
      token.attrSet('data-flowmd-kind', 'mdz-host');
      token.attrSet('title', token.attrGet('title') ?? '归档外链接（点击时校验信任边界）');
      break;
    case 'mdz-archive':
      token.attrSet('href', '#');
      token.attrSet('data-flowmd-kind', 'mdz-archive');
      token.attrSet('title', token.attrGet('title') ?? '指向其他归档的链接（只读打开）');
      break;
    default: {
      const near = res.kind === 'broken' && res.nearMatch ? `（是否想引用 ${res.nearMatch}？）` : '';
      token.attrSet('href', '#');
      token.attrSet('data-flowmd-kind', 'broken');
      token.attrJoin('class', 'flowmd-broken-link');
      token.attrSet('title', `${res.kind === 'broken' ? res.reason : ''}${near}`);
      break;
    }
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

// --- Public API ---

export interface RenderResult {
  html: string;
  headings: Heading[];
  blockLines: { line: number; endLine: number }[];
}

/** Flatten inline markdown in a heading into plain text for the TOC. */
function plainInline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(\*|_)([^*_]+)\1/g, '$2');
}

/** Collect headings (id, level, text, line) from a parsed token stream. */
export function collectHeadings(tokens: MdToken[]): Heading[] {
  const headings: Heading[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'heading_open' && t.map) {
      const inline = tokens[i + 1];
      headings.push({
        level: Number(t.tag.slice(1)),
        text: inline ? inline.content : '',
        line: t.map[0] + 1,
        id: t.attrGet('id') ?? '',
      });
    }
  }
  return headings;
}

/** Build nested TOC markup (`<nav class="md-toc">`) from headings. */
export function buildTocHtml(headings: Heading[]): string {
  if (!headings.length) return '';
  const out: string[] = ['<nav class="md-toc" aria-label="目录"><ul class="md-toc-list">'];
  const stack: number[] = [];
  for (const h of headings) {
    const lvl = h.level;
    if (!stack.length) {
      stack.push(lvl);
    } else if (lvl > stack[stack.length - 1]) {
      out.push('<ul class="md-toc-list">');
      stack.push(lvl);
    } else {
      out.push('</li>');
      while (stack.length > 1 && lvl < stack[stack.length - 1]) {
        out.push('</ul></li>');
        stack.pop();
      }
    }
    const label = escapeHtml(plainInline(h.text || '（无标题）'));
    const href = `#${encodeURIComponent(h.id)}`;
    out.push(
      `<li class="md-toc-item md-toc-h${lvl}"><a class="md-toc-link" href="${href}" data-flowmd-toc="${escapeHtml(h.id)}">${label}</a>`,
    );
  }
  out.push('</li>');
  for (let k = 1; k < stack.length; k++) out.push('</ul></li>');
  out.push('</ul></nav>');
  return out.join('');
}

/** True when tokens contain raw HTML authored in the Markdown source. */
function hasRawHtmlTokens(tokens: MdToken[]): boolean {
  for (const t of tokens) {
    if (t.type === 'html_block' || t.type === 'html_inline') return true;
    if (t.children && hasRawHtmlTokens(t.children)) return true;
  }
  return false;
}

export function renderMarkdown(text: string, ctx: RenderContext): RenderResult {
  const env: RenderEnv = { ctx };
  let tokens: MdToken[] = [];
  try {
    tokens = md.parse(text, env);
  } catch {
    tokens = [];
  }
  const headings = collectHeadings(tokens);
  const blockLines: { line: number; endLine: number }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.map && t.level === 0 && (t.nesting === 1 || (t.nesting === 0 && t.type !== 'inline'))) {
      blockLines.push({ line: t.map[0] + 1, endLine: t.map[1] ?? t.map[0] + 1 });
    }
  }
  env.tocHtml = buildTocHtml(headings);
  let raw = '';
  try {
    raw = md.renderer.render(tokens, md.options, env);
  } catch {
    raw = '';
  }
  // Without raw HTML tokens the output is generated and escaped by markdown-it's
  // own renderers, so the expensive DOMPurify round-trip can be skipped safely.
  // Any raw HTML in the source still goes through the strict sanitizer.
  return { html: hasRawHtmlTokens(tokens) ? sanitize(raw) : raw, headings, blockLines };
}

/** Top-level blocks with their 0-based source line ranges (for live preview widgets). */
export function parseBlocks(text: string): SourceBlock[] {
  let tokens: MdToken[] = [];
  try {
    tokens = md.parse(text, {});
  } catch {
    return [];
  }
  const blocks: SourceBlock[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    const qualifies = !!t.map && t.level === 0 && (t.nesting === 1 || (t.nesting === 0 && t.type !== 'inline'));
    if (!qualifies) {
      i += 1;
      continue;
    }
    const startLine = t.map![0];
    const endLine = Math.max(t.map![1] ?? startLine + 1, startLine + 1);
    if (t.nesting === 0) {
      blocks.push({ startLine, endLine, tokens: [t] });
      i += 1;
      continue;
    }
    let depth = 0;
    const group: MdToken[] = [];
    let closed = false;
    for (let j = i; j < tokens.length; j++) {
      const tj = tokens[j];
      group.push(tj);
      if (tj.nesting === 1) depth += 1;
      else if (tj.nesting === -1) {
        depth -= 1;
        if (depth === 0) {
          i = j + 1;
          closed = true;
          break;
        }
      }
    }
    if (!closed) i = tokens.length;
    blocks.push({ startLine, endLine, tokens: group });
  }
  return blocks;
}

export function renderTokens(tokens: MdToken[], ctx: RenderContext, opts?: { tocHtml?: string }): string {
  const env: RenderEnv = { ctx, tocHtml: opts?.tocHtml };
  try {
    const raw = md.renderer.render(tokens, md.options, env);
    return hasRawHtmlTokens(tokens) ? sanitize(raw) : raw;
  } catch {
    return '';
  }
}

/** Attach data-src-line / data-src-line-end attributes to top-level children of a rendered container. */
export function applyBlockLines(container: HTMLElement, blockLines: { line: number; endLine: number }[]): void {
  const children = Array.from(container.children) as HTMLElement[];
  for (let i = 0; i < children.length && i < blockLines.length; i++) {
    children[i].setAttribute('data-src-line', String(blockLines[i].line));
    children[i].setAttribute('data-src-line-end', String(blockLines[i].endLine));
  }
}

/** Replace images that fail to load with an inline "broken image" marker. */
export function attachImageFallbacks(root: HTMLElement): void {
  root.querySelectorAll('img').forEach((img) => {
    const handle = () => {
      if (!img.isConnected) return;
      const span = document.createElement('span');
      span.className = 'flowmd-broken-image';
      span.textContent = img.getAttribute('alt') || '图片无法显示';
      span.title = `图片无法显示：${img.getAttribute('src') || ''}`;
      img.replaceWith(span);
    };
    img.addEventListener('error', handle, { once: true });
    // Covers failures that happened before the listener was attached.
    window.setTimeout(() => {
      if (img.isConnected && img.complete && img.naturalWidth === 0) handle();
    }, 0);
  });
}

/** Find an anchor element by fragment (tries the raw fragment and its percent-decoded form). */
export function findAnchor(container: HTMLElement, fragment: string): HTMLElement | null {
  const candidates = [fragment];
  try {
    const decoded = decodeURIComponent(fragment);
    if (decoded !== fragment) candidates.push(decoded);
  } catch {
    /* ignore */
  }
  for (const c of candidates) {
    if (!c) continue;
    const el = container.querySelector(`[id="${CSS.escape(c)}"]`) as HTMLElement | null;
    if (el) return el;
    const escaped = slugify(c);
    if (escaped) {
      const el2 = container.querySelector(`[id="${CSS.escape(escaped)}"]`) as HTMLElement | null;
      if (el2) return el2;
    }
  }
  return null;
}