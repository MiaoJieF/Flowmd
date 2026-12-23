import { forwardRef, useEffect, useImperativeHandle, useRef, type MouseEvent as ReactMouseEvent } from 'react';
import { applyBlockLines, attachImageFallbacks, findAnchor, renderMarkdown, type Heading, type RenderContext } from '../lib/markdown';
import { hydrateRichContent } from '../lib/rich';

export interface PreviewHandle {
  scrollToLine(line: number, frac?: number): void;
  scrollToAnchor(fragment: string): boolean;
  getContainer(): HTMLElement | null;
}

interface PreviewProps {
  text: string;
  /** Changes whenever the render context changes (tab, archive version, remote image setting). */
  ctxKey: string;
  getRenderContext: () => RenderContext;
  onHeadings: (headings: Heading[]) => void;
  onJumpLine: (line: number) => void;
  onOpenLink: (dest: string, kind: string, entry?: string, fragment?: string, title?: string) => void;
  onScrollLine: (line: number, frac: number) => void;
}

function topAnchor(el: HTMLElement): { line: number; delta: number } | null {
  const top = el.scrollTop;
  // At the very top there is nothing to restore; skipping avoids forcing a
  // synchronous layout just to read offsetTop on every update.
  if (top <= 0) return null;
  let found: { line: number; delta: number } | null = null;
  for (const child of Array.from(el.children) as HTMLElement[]) {
    const s = child.getAttribute('data-src-line');
    if (!s) continue;
    if (child.offsetTop <= top + 2) found = { line: Number(s), delta: top - child.offsetTop };
    else break;
  }
  return found;
}

function restoreAnchor(el: HTMLElement, anchor: { line: number; delta: number } | null): void {
  if (!anchor) return;
  const children = Array.from(el.children) as HTMLElement[];
  const target = children.find((c) => Number(c.getAttribute('data-src-line') || 0) >= anchor.line) ?? children[children.length - 1];
  if (target) el.scrollTop = Math.max(0, target.offsetTop + anchor.delta);
}

export const Preview = forwardRef<PreviewHandle, PreviewProps>(function Preview(props, ref) {
  const { text, ctxKey } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  useImperativeHandle(
    ref,
    () => ({
      scrollToLine(line: number, frac = 0) {
        const el = containerRef.current;
        if (!el) return;
        const children = Array.from(el.children) as HTMLElement[];
        let target: HTMLElement | null = null;
        let inner = 0;
        for (const child of children) {
          const s = Number(child.getAttribute('data-src-line') || 0);
          if (!s) continue;
          const e = Number(child.getAttribute('data-src-line-end') || s);
          if (s <= line) {
            target = child;
            const span = Math.max(1, e - s);
            inner = Math.min(1, Math.max(0, (line - s + frac) / span));
          } else break;
        }
        if (target) {
          el.scrollTop = Math.max(0, target.offsetTop + inner * target.offsetHeight - 12);
        }
      },
      scrollToAnchor(fragment: string) {
        const el = containerRef.current;
        if (!el) return false;
        const anchorEl = findAnchor(el, fragment);
        if (anchorEl) {
          el.scrollTop = Math.max(0, anchorEl.offsetTop - 12);
          return true;
        }
        return false;
      },
      getContainer() {
        return containerRef.current;
      },
    }),
    [],
  );

  useEffect(() => {
    // Short debounce keeps split-view updates under 100ms for ~100KB docs while
    // still coalescing bursts of keystrokes; very large docs wait longer so
    // typing stays responsive.
    const delay = text.length > 400_000 ? 180 : text.length > 60_000 ? 20 : 16;
    const timer = window.setTimeout(() => {
      const el = containerRef.current;
      if (!el) return;
      const anchor = topAnchor(el);
      const ctx = propsRef.current.getRenderContext();
      const { html, headings, blockLines } = renderMarkdown(text, ctx);
      el.innerHTML = html;
      applyBlockLines(el, blockLines);
      attachImageFallbacks(el);
      hydrateRichContent(el);
      propsRef.current.onHeadings(headings);
      restoreAnchor(el, anchor);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [text, ctxKey]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const top = el.scrollTop;
    let line = 1;
    for (const child of Array.from(el.children) as HTMLElement[]) {
      const s = Number(child.getAttribute('data-src-line') || 0);
      if (!s) continue;
      const e = Number(child.getAttribute('data-src-line-end') || s);
      if (child.offsetTop <= top + 2) {
        const h = Math.max(1, child.offsetHeight);
        const span = Math.max(1, e - s);
        line = s + Math.min(span - 1, Math.floor(((top - child.offsetTop) / h) * span));
      } else break;
    }
    propsRef.current.onScrollLine(line, 0);
  };

  const handleClick = (ev: ReactMouseEvent) => {
    const target = ev.target as HTMLElement;
    if (!target || typeof target.closest !== 'function') return;
    const a = target.closest('a[data-flowmd-link]') as HTMLAnchorElement | null;
    if (a) {
      ev.preventDefault();
      const dest = a.getAttribute('data-flowmd-link') || '';
      const kind = a.getAttribute('data-flowmd-kind') || '';
      const entry = a.getAttribute('data-flowmd-entry') || undefined;
      const fragment = a.getAttribute('data-flowmd-fragment') || undefined;
      const title = a.getAttribute('title') || undefined;
      if (kind === 'fragment') {
        const el = containerRef.current;
        if (el) {
          const anchorEl = findAnchor(el, fragment ?? '');
          if (anchorEl) el.scrollTop = Math.max(0, anchorEl.offsetTop - 12);
        }
        return;
      }
      propsRef.current.onOpenLink(dest, kind, entry, fragment, title);
      return;
    }
    // Plain anchors (footnote references etc.) never navigate the webview.
    const plainAnchor = target.closest('a[href]') as HTMLAnchorElement | null;
    if (plainAnchor) {
      ev.preventDefault();
      const href = plainAnchor.getAttribute('href') || '';
      const el = containerRef.current;
      if (el && href.startsWith('#')) {
        let id = href.slice(1);
        try {
          id = decodeURIComponent(id);
        } catch {
          /* keep raw */
        }
        const destEl = id ? (el.querySelector(`[id="${CSS.escape(id)}"]`) as HTMLElement | null) : null;
        if (destEl) el.scrollTop = Math.max(0, destEl.offsetTop - 12);
      }
      return;
    }
    const broken = target.closest('.flowmd-broken-link, .flowmd-broken-image') as HTMLElement | null;
    if (broken) {
      ev.preventDefault();
      return;
    }
    const container = containerRef.current;
    const block = target.closest('[data-src-line]') as HTMLElement | null;
    if (block && container) {
      const s = Number(block.getAttribute('data-src-line'));
      const e = Number(block.getAttribute('data-src-line-end') || s);
      const rect = block.getBoundingClientRect();
      const frac = Math.min(0.999, Math.max(0, (ev.clientY - rect.top) / Math.max(1, rect.height)));
      const line = s + Math.floor(frac * Math.max(1, e - s));
      propsRef.current.onJumpLine(line);
    }
  };

  return <div className="preview-scroll" ref={containerRef} onScroll={handleScroll} onClick={handleClick} />;
});