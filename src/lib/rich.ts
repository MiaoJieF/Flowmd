import katex from 'katex';

// ---------------------------------------------------------------------------
// Post-sanitize hydration for rich content.
// markdown.ts emits `<span|div class="md-math" data-math="…">` placeholders and
// `<div class="md-mermaid" data-mermaid="(uri-encoded source)">` placeholders.
// DOMPurify never sees KaTeX / Mermaid output: we render into live DOM nodes
// here, after sanitization.
// ---------------------------------------------------------------------------

type MermaidApi = (typeof import('mermaid'))['default'];

let mermaidPromise: Promise<MermaidApi> | null = null;

function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then((mod) => {
        const api = (mod.default ?? mod) as MermaidApi;
        api.initialize({ startOnLoad: false, securityLevel: 'strict' });
        return api;
      })
      .catch((err) => {
        mermaidPromise = null;
        throw err;
      });
  }
  return mermaidPromise;
}

function hydrateMath(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('.md-math').forEach((el) => {
    if (el.dataset.mathReady === '1') return;
    el.dataset.mathReady = '1';
    const tex = el.getAttribute('data-math') ?? '';
    const displayMode = el.hasAttribute('data-math-display');
    try {
      katex.render(tex, el, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        errorColor: '#dc2626',
      });
      el.classList.add('math-ready');
    } catch {
      el.classList.add('math-error');
      el.textContent = tex;
    }
  });
}

interface MermaidResult {
  svg?: string;
  error?: string;
}

const MERMAID_CACHE_LIMIT = 64;
const mermaidCache = new Map<string, MermaidResult>();
const mermaidPending = new Map<string, Set<HTMLElement>>();
let mermaidSeq = 0;
let mermaidDark = false;

/** Switch mermaid diagrams between light/dark themes; re-renders diagrams already on screen. */
export function applyRichTheme(isDark: boolean): void {
  if (mermaidDark === isDark) return;
  mermaidDark = isDark;
  mermaidCache.clear();
  const nodes = Array.from(document.querySelectorAll<HTMLElement>('.md-mermaid'));
  for (const el of nodes) {
    delete el.dataset.mermaidState;
    delete el.dataset.mermaidKey;
    el.innerHTML = '<div class="md-mermaid-status">正在渲染图表…</div>';
  }
  for (const el of nodes) hydrateMermaidEl(el);
}

function cacheMermaid(key: string, value: MermaidResult): void {
  if (mermaidCache.size >= MERMAID_CACHE_LIMIT) {
    const oldest = mermaidCache.keys().next().value;
    if (oldest !== undefined) mermaidCache.delete(oldest);
  }
  mermaidCache.set(key, value);
}

function paintMermaidError(el: HTMLElement, code: string, message: string): void {
  el.dataset.mermaidState = 'error';
  const box = document.createElement('div');
  box.className = 'md-mermaid-error';
  const title = document.createElement('div');
  title.className = 'md-mermaid-error-title';
  title.textContent = 'Mermaid 图表渲染失败';
  const msg = document.createElement('div');
  msg.className = 'md-mermaid-error-msg';
  msg.textContent = message || '未知错误';
  const pre = document.createElement('pre');
  pre.className = 'md-mermaid-error-src';
  pre.textContent = code;
  box.append(title, msg, pre);
  el.replaceChildren(box);
}

function mermaidErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return (
    raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(' ')
      .slice(0, 300) || '未知错误'
  );
}

function decodeMermaidSource(el: HTMLElement): string {
  const encoded = el.getAttribute('data-mermaid') || '';
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function paintMermaid(el: HTMLElement, code: string, result: MermaidResult): void {
  if (result.svg) {
    el.dataset.mermaidState = 'ready';
    el.innerHTML = result.svg;
    return;
  }
  paintMermaidError(el, code, result.error || '未知错误');
}

function startMermaidRender(key: string, code: string, dark: boolean, waiting: Set<HTMLElement>): void {
  const id = `flowmd-mermaid-${++mermaidSeq}`;
  const finish = (value: MermaidResult) => {
    cacheMermaid(key, value);
    mermaidPending.delete(key);
    waiting.forEach((el) => {
      // Skip nodes removed by a re-render and nodes re-queued for another theme.
      if (el.isConnected && el.dataset.mermaidKey === key) paintMermaid(el, code, value);
    });
  };
  loadMermaid()
    .then((api) => api.render(id, code, { format: 'svg', config: { theme: dark ? 'dark' : 'default' } }))
    .then((res) => {
      const svg = res && typeof res === 'object' && 'svg' in res ? res.svg : '';
      if (!svg) throw new Error('未生成 SVG');
      finish({ svg });
    })
    .catch((err: unknown) => {
      // Mermaid can leave its temporary measurement node behind on a parse error.
      try {
        document.getElementById(id)?.remove();
        document.getElementById(`d${id}`)?.remove();
      } catch {
        /* ignore */
      }
      const message = mermaidErrorMessage(err);
      finish({ error: message || '未知错误' });
    });
}

function hydrateMermaidEl(el: HTMLElement): void {
  if (el.dataset.mermaidState) return;
  const code = decodeMermaidSource(el);
  const key = `${mermaidDark ? 'dark' : 'light'}:${code}`;
  el.dataset.mermaidKey = key;
  const cached = mermaidCache.get(key);
  if (cached) {
    paintMermaid(el, code, cached);
    return;
  }
  el.dataset.mermaidState = 'loading';
  let waiting = mermaidPending.get(key);
  if (!waiting) {
    waiting = new Set<HTMLElement>();
    mermaidPending.set(key, waiting);
    startMermaidRender(key, code, mermaidDark, waiting);
  }
  waiting.add(el);
}

function hydrateMermaid(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('.md-mermaid').forEach(hydrateMermaidEl);
}

/** Render math (KaTeX) and mermaid diagrams inside `root`. Safe to call repeatedly. */
export function hydrateRichContent(root: HTMLElement): void {
  hydrateMath(root);
  hydrateMermaid(root);
}

/**
 * Awaitable hydration for exported / printed content: renders KaTeX synchronously
 * and waits for every Mermaid diagram to finish as inline SVG. Uses its own
 * render pass (does not read or pollute the live-preview Mermaid cache).
 */
export async function hydrateRichForExport(
  root: HTMLElement,
  isDark: boolean,
): Promise<{ mermaidErrors: number }> {
  hydrateMath(root);
  const nodes = Array.from(root.querySelectorAll<HTMLElement>('.md-mermaid'));
  if (nodes.length === 0) return { mermaidErrors: 0 };

  let api: MermaidApi;
  try {
    api = await loadMermaid();
  } catch (err) {
    const message = `Mermaid 加载失败：${mermaidErrorMessage(err)}`;
    nodes.forEach((el) => paintMermaidError(el, decodeMermaidSource(el), message));
    return { mermaidErrors: nodes.length };
  }

  let mermaidErrors = 0;
  await Promise.all(
    nodes.map(async (el) => {
      const code = decodeMermaidSource(el);
      const id = `flowmd-export-mermaid-${++mermaidSeq}`;
      try {
        const res = await api.render(id, code, {
          format: 'svg',
          config: { theme: isDark ? 'dark' : 'default' },
        });
        const svg = res && typeof res === 'object' && 'svg' in res ? res.svg : '';
        if (!svg) throw new Error('未生成 SVG');
        el.dataset.mermaidState = 'ready';
        el.innerHTML = svg;
      } catch (err) {
        mermaidErrors++;
        paintMermaidError(el, code, mermaidErrorMessage(err));
      } finally {
        // Clean up any temporary measurement nodes Mermaid may have left behind.
        try {
          document.getElementById(id)?.remove();
          document.getElementById(`d${id}`)?.remove();
        } catch {
          /* ignore */
        }
      }
    }),
  );
  return { mermaidErrors };
}