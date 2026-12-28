import { Compartment, EditorState, Prec, StateField, type Extension, type Range, type Text } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { tags as t } from '@lezer/highlight';
import { attachImageFallbacks, buildTocHtml, collectHeadings, parseBlocks, renderTokens, type RenderContext } from './markdown';
import { hydrateRichContent } from './rich';
import { imagePasteEdit } from './imagePaste';
import {
  allowsBlockImagePaste,
  hardBreakEdit,
  paragraphBreakEdit,
  type TyporaEdit,
} from './typoraEnter';

export interface EditorCallbacks {
  onChange(text: string): void;
  onCursor(line: number, col: number): void;
  onScroll(): void;
  onOpenLink(anchor: HTMLAnchorElement): void;
  getRenderContext(): RenderContext;
  /** Save pasted clipboard image(s) and return Markdown image tokens to insert (null = nothing inserted). */
  onPasteImages(files: File[]): Promise<string[] | null>;
}

// Only one editor view exists at a time (one active tab), so a module-level registry is enough.
let activeCallbacks: EditorCallbacks | null = null;

export function setEditorCallbacks(cb: EditorCallbacks): void {
  activeCallbacks = cb;
}

// Syntax colours come from CSS custom properties (see styles.css) so editor
// highlighting follows the active theme without rebuilding the extension.
const mdHighlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: '1.9em', fontWeight: '700', lineHeight: '1.35' },
  { tag: t.heading2, fontSize: '1.55em', fontWeight: '700', lineHeight: '1.35' },
  { tag: t.heading3, fontSize: '1.3em', fontWeight: '600' },
  { tag: t.heading4, fontSize: '1.15em', fontWeight: '600' },
  { tag: [t.heading5, t.heading6], fontWeight: '600' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.link, color: 'var(--cm-link)' },
  { tag: t.url, color: 'var(--cm-url)' },
  { tag: t.monospace, fontFamily: 'var(--font-mono)', background: 'var(--cm-code-bg)', borderRadius: '3px' },
  { tag: t.quote, color: 'var(--cm-quote)' },
  { tag: [t.meta, t.processingInstruction], color: 'var(--cm-meta)' },
  { tag: [t.keyword, t.operatorKeyword], color: 'var(--cm-keyword)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--cm-string)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--cm-number)' },
  { tag: t.comment, color: 'var(--cm-comment)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.labelName], color: 'var(--cm-fn)' },
  { tag: [t.typeName, t.className], color: 'var(--cm-type)' },
]);

// ---------------- Live preview: render inactive top-level blocks as HTML widgets ----------------

interface BlockPayload {
  html: string;
  startLine: number; // 1-based
  endLine: number;
  key: string;
  /** Rendered while focus mode is on: block widgets are never the cursor block, so they always dim. */
  dim: boolean;
}

class BlockHtmlWidget extends WidgetType {
  constructor(readonly payload: BlockPayload) {
    super();
  }
  eq(other: BlockHtmlWidget): boolean {
    return other.payload.key === this.payload.key && other.payload.dim === this.payload.dim;
  }
  toDOM(): HTMLElement {
    const div = document.createElement('div');
    div.className = this.payload.dim ? 'cm-lp-block cm-dim-block' : 'cm-lp-block';
    div.setAttribute('data-src-line', String(this.payload.startLine));
    div.setAttribute('data-src-line-end', String(this.payload.endLine));
    div.innerHTML = this.payload.html;
    attachImageFallbacks(div);
    hydrateRichContent(div);
    return div;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

function buildLiveDecorations(state: EditorState, getCtx: () => RenderContext): DecorationSet {
  const doc = state.doc;
  // Large documents stay in plain source mode to keep typing responsive.
  if (doc.length > 600_000) return Decoration.none;

  let ctx: RenderContext;
  try {
    ctx = getCtx();
  } catch {
    return Decoration.none;
  }
  const text = doc.toString();
  const blocks = parseBlocks(text);
  if (!blocks.length) return Decoration.none;

  // Lines touched by any selection stay as editable raw source.
  const active = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = doc.lineAt(r.from).number;
    const b = doc.lineAt(r.to).number;
    for (let ln = a; ln <= b; ln++) active.add(ln);
  }

  // [toc] needs the document's headings, which live in other blocks.
  let tocHtml = '';
  if (blocks.some((b) => b.tokens.some((tk) => tk.type === 'flowmd_toc'))) {
    tocHtml = buildTocHtml(collectHeadings(blocks.flatMap((b) => b.tokens)));
  }

  const decos: Range<Decoration>[] = [];
  for (const block of blocks) {
    const start1 = block.startLine + 1;
    const end1 = Math.min(block.endLine, doc.lines);
    if (end1 < start1) continue;

    let isActive = false;
    for (let ln = start1; ln <= end1; ln++) {
      if (active.has(ln)) {
        isActive = true;
        break;
      }
    }
    if (isActive) continue;

    const html = renderTokens(block.tokens, ctx, { tocHtml });
    if (!html.trim()) continue;

    const from = doc.line(start1).from;
    const to = doc.line(end1).to;
    decos.push(
      Decoration.replace({
        block: true,
        widget: new BlockHtmlWidget({
          html,
          startLine: start1,
          endLine: end1,
          key: `${start1}:${html}`,
          dim: focusModeOn,
        }),
      }).range(from, to),
    );
  }
  return decos.length ? Decoration.set(decos, true) : Decoration.none;
}

/**
 * Block-level replace decorations must come from a StateField (CodeMirror forbids
 * block decorations from plugins), so the whole document is rendered here and
 * recomputed whenever the document or the selection changes.
 */
function livePreviewField(getCtx: () => RenderContext) {
  return StateField.define<DecorationSet>({
    create(state) {
      return buildLiveDecorations(state, getCtx);
    },
    update(decos, tr) {
      if (tr.docChanged || tr.selection) return buildLiveDecorations(tr.state, getCtx);
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

// ---------------- Focus mode (dim everything outside the current block) ----------------

/** Mirrors the focusMode setting for extensions that cannot read React props. */
let focusModeOn = false;

const dimLineDeco = Decoration.line({ class: 'cm-dim-line' });

interface FenceRange {
  start: number;
  end: number;
}

/** Lines that always form a single-line block on their own (headings, list items, fences, rules, table rows). */
const SELF_CONTAINED_RE =
  /^(?: {0,3}#{1,6}(?:\s|$)| {0,3}(?:[-*+]|\d+[.)])\s| {0,3}(?:`{3,}|~{3,})| {0,3}(?:[-*_]\s*){3,}$|\s*\|)/;

/** Ranges of fenced code blocks (including both fence lines). */
function fencedRanges(doc: Text): FenceRange[] {
  const out: FenceRange[] = [];
  let open: { start: number; ch: string; len: number } | null = null;
  for (let i = 1; i <= doc.lines; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(doc.line(i).text);
    if (!m) continue;
    if (!open) {
      open = { start: i, ch: m[1][0], len: m[1].length };
      continue;
    }
    const rest = doc.line(i).text.trim();
    if (m[1][0] === open.ch && m[1].length >= open.len && rest.length === m[1].length) {
      out.push({ start: open.start, end: i });
      open = null;
    }
  }
  if (open) out.push({ start: open.start, end: doc.lines });
  return out;
}

function blockRangeForLine(doc: Text, fences: FenceRange[], lineNo: number): FenceRange {
  const fence = fences.find((f) => lineNo >= f.start && lineNo <= f.end);
  if (fence) return fence;
  const isBlank = (n: number) => doc.line(n).text.trim() === '';
  if (isBlank(lineNo) || SELF_CONTAINED_RE.test(doc.line(lineNo).text)) {
    return { start: lineNo, end: lineNo };
  }
  let start = lineNo;
  while (start > 1 && !isBlank(start - 1) && !SELF_CONTAINED_RE.test(doc.line(start - 1).text)) start--;
  let end = lineNo;
  while (end < doc.lines && !isBlank(end + 1) && !SELF_CONTAINED_RE.test(doc.line(end + 1).text)) end++;
  return { start, end };
}

/** The paragraph / block range that stays bright around the current selection. */
function activeBlockRange(state: EditorState): FenceRange {
  const doc = state.doc;
  const sel = state.selection.main;
  const fences = fencedRanges(doc);
  const a = blockRangeForLine(doc, fences, doc.lineAt(sel.from).number);
  const b = blockRangeForLine(doc, fences, doc.lineAt(sel.to).number);
  return { start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) };
}

function buildFocusDecorations(state: EditorState): DecorationSet {
  const doc = state.doc;
  const { start, end } = activeBlockRange(state);
  const decos: Range<Decoration>[] = [];
  for (let i = 1; i <= doc.lines; i++) {
    if (i >= start && i <= end) continue;
    decos.push(dimLineDeco.range(doc.line(i).from));
  }
  return decos.length ? Decoration.set(decos, true) : Decoration.none;
}

const focusField = StateField.define<DecorationSet>({
  create(state) {
    return buildFocusDecorations(state);
  },
  update(decos, tr) {
    if (tr.docChanged || tr.selection) return buildFocusDecorations(tr.state);
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

function focusExt(on: boolean): Extension[] {
  return on ? [focusField] : [];
}

// ---------------- Typewriter mode (keep the cursor line vertically centred) ----------------

export function centerEditorOnCursor(view: EditorView): void {
  const scroller = view.scrollDOM;
  if (!scroller || scroller.clientHeight <= 0) return;
  const head = view.state.selection.main.head;
  const sRect = scroller.getBoundingClientRect();
  const coords = view.coordsAtPos(head);
  let delta: number;
  if (coords) {
    // Visual distance between the caret and the scroller's vertical centre.
    delta = (coords.top + coords.bottom) / 2 - (sRect.top + scroller.clientHeight / 2);
  } else {
    const block = view.lineBlockAt(head);
    delta = block.top + block.height / 2 - scroller.scrollTop - scroller.clientHeight / 2;
  }
  const target = scroller.scrollTop + delta;
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const clamped = Math.min(max, Math.max(0, target));
  if (Math.abs(scroller.scrollTop - clamped) > 0.5) scroller.scrollTop = clamped;
}

let typewriterRaf: number | null = null;

/**
 * Re-centre on the next animation frame. CodeMirror applies its own scrollIntoView
 * after plugin updates, so scrolling synchronously inside update() would be overridden.
 */
function scheduleTypewriterCenter(view: EditorView): void {
  if (typewriterRaf !== null) window.cancelAnimationFrame(typewriterRaf);
  typewriterRaf = window.requestAnimationFrame(() => {
    typewriterRaf = null;
    try {
      centerEditorOnCursor(view);
    } catch {
      /* view was destroyed before the frame fired */
    }
  });
}

const typewriterPlugin = ViewPlugin.fromClass(
  class {
    constructor(private view: EditorView) {}
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet) scheduleTypewriterCenter(u.view);
    }
  },
);

function typewriterExt(on: boolean): Extension[] {
  return on ? [typewriterPlugin] : [];
}

// ---------------- Mode compartments ----------------

const modeCompartment = new Compartment();
const chromeCompartment = new Compartment();
const focusCompartment = new Compartment();
const typewriterCompartment = new Compartment();
const readOnlyCompartment = new Compartment();

function readOnlyExt(readOnly: boolean): Extension[] {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

function applyTyporaEdit(view: EditorView, edit: TyporaEdit | null): boolean {
  if (!edit || view.state.readOnly) return false;
  view.dispatch({
    changes: { from: edit.from, to: edit.to, insert: edit.insert },
    selection: { anchor: edit.cursor },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
}

function typoraEnter(view: EditorView): boolean {
  const selection = view.state.selection;
  if (selection.ranges.length !== 1 || !selection.main.empty) return false;
  return applyTyporaEdit(view, paragraphBreakEdit(view.state, selection.main.head));
}

function typoraShiftEnter(view: EditorView): boolean {
  const selection = view.state.selection;
  if (selection.ranges.length !== 1 || !selection.main.empty) return false;
  return applyTyporaEdit(view, hardBreakEdit(view.state, selection.main.head));
}

function liveExt(): Extension[] {
  return [
    livePreviewField(() => activeCallbacks!.getRenderContext()),
    Prec.highest(
      keymap.of([
        { key: 'Enter', run: typoraEnter },
        { key: 'Shift-Enter', run: typoraShiftEnter },
      ]),
    ),
  ];
}

function chromeExt(lineNumbersOn: boolean): Extension[] {
  return lineNumbersOn ? [lineNumbers(), highlightActiveLineGutter(), highlightActiveLine()] : [];
}

// ---------------- Editor factory ----------------

export interface CreateEditorOptions {
  text: string;
  live: boolean;
  lineNumbers: boolean;
  focusMode: boolean;
  typewriterMode: boolean;
  readOnly?: boolean;
  callbacks: EditorCallbacks;
  selection?: { anchor: number; head?: number };
}

function handleEditorClick(event: MouseEvent, view: EditorView): void {
  const target = event.target as HTMLElement | null;
  if (!target || typeof target.closest !== 'function') return;
  const anchor = target.closest('a[data-flowmd-link]') as HTMLAnchorElement | null;
  if (anchor) {
    event.preventDefault();
    event.stopPropagation();
    activeCallbacks?.onOpenLink(anchor);
    return;
  }
  // Plain anchors (e.g. footnote references added by the footnote plugin) must not
  // navigate the webview; hash links scroll within the editor content instead.
  const plainAnchor = target.closest('a[href]') as HTMLAnchorElement | null;
  if (plainAnchor) {
    event.preventDefault();
    event.stopPropagation();
    const href = plainAnchor.getAttribute('href') || '';
    if (href.startsWith('#')) {
      let id = href.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch {
        /* keep raw */
      }
      if (id) {
        const el = view.contentDOM.querySelector(`[id="${CSS.escape(id)}"]`);
        el?.scrollIntoView({ block: 'center' });
      }
    }
    return;
  }
  if (target.closest('.flowmd-broken-link, .flowmd-broken-image')) {
    event.preventDefault();
    return;
  }
  const block = target.closest('.cm-lp-block') as HTMLElement | null;
  if (block) {
    const lineStr = block.getAttribute('data-src-line');
    if (lineStr) {
      const ln = Math.max(1, Math.min(parseInt(lineStr, 10), view.state.doc.lines));
      const pos = view.state.doc.line(ln).from;
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
    }
  }
}

function clipboardImageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const out: File[] = [];
  const seen = new Set<string>();
  const add = (f: File | null | undefined) => {
    if (!f) return;
    if (!f.type.toLowerCase().startsWith('image/')) return;
    const key = `${f.name}:${f.size}:${f.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(f);
  };
  if (data.items) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (item.kind === 'file' && item.type.toLowerCase().startsWith('image/')) {
        add(item.getAsFile());
      }
    }
  }
  if (!out.length && data.files) {
    for (let i = 0; i < data.files.length; i++) add(data.files[i]);
  }
  return out;
}

export function createEditor(parent: HTMLElement, opts: CreateEditorOptions): EditorView {
  activeCallbacks = opts.callbacks;
  focusModeOn = opts.focusMode;
  const state = EditorState.create({
    doc: opts.text,
    selection: opts.selection,
    extensions: [
      history(),
      drawSelection(),
      dropCursor(),
      highlightSpecialChars(),
      EditorState.allowMultipleSelections.of(true),
      markdown({ base: markdownLanguage }),
      syntaxHighlighting(mdHighlight, { fallback: true }),
      bracketMatching(),
      indentOnInput(),
      highlightSelectionMatches(),
      EditorView.lineWrapping,
      search({ top: true }),
      placeholder('开始输入 Markdown…'),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      EditorView.theme({ '&': { height: '100%' }, '.cm-scroller': { overflow: 'auto' } }),
      chromeCompartment.of(chromeExt(opts.lineNumbers)),
      modeCompartment.of(opts.live ? liveExt() : []),
      focusCompartment.of(focusExt(opts.focusMode)),
      typewriterCompartment.of(typewriterExt(opts.typewriterMode)),
      readOnlyCompartment.of(readOnlyExt(opts.readOnly === true)),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) activeCallbacks?.onChange(u.state.doc.toString());
        if (u.docChanged || u.selectionSet) {
          const head = u.state.selection.main.head;
          const line = u.state.doc.lineAt(head);
          activeCallbacks?.onCursor(line.number, head - line.from + 1);
        }
      }),
      EditorView.domEventHandlers({
        click(event, view) {
          handleEditorClick(event, view);
          return false;
        },
        paste(event, view) {
          if (view.state.readOnly) return false;
          const files = clipboardImageFiles(event.clipboardData);
          if (!files.length) return false;
          // Claim the paste synchronously so the browser never injects a file name/path
          // as plain text while the image is being written to disk in the background.
          event.preventDefault();
          const sel = view.state.selection.main;
          const from = sel.from;
          const to = sel.to;
          const cb = activeCallbacks;
          void (async () => {
            try {
              const tokens = await cb?.onPasteImages(files);
              if (!tokens || !tokens.length || !view.dom.isConnected) return;
              const len = view.state.doc.length;
              const a = Math.min(from, len);
              const b = Math.min(Math.max(to, a), len);
              const docText = view.state.doc.toString();
              const edit = imagePasteEdit(
                docText,
                a,
                b,
                tokens,
                allowsBlockImagePaste(view.state, a),
              );
              view.dispatch({
                changes: { from: edit.from, to: edit.to, insert: edit.insert },
                selection: { anchor: edit.cursor },
                scrollIntoView: true,
              });
              view.focus();
            } catch {
              /* the callback reports errors to the user; keep the editor usable */
            }
          })();
          return true;
        },
      }),
    ],
  });
  const view = new EditorView({ state, parent });
  view.scrollDOM.addEventListener(
    'scroll',
    () => {
      activeCallbacks?.onScroll();
    },
    { passive: true },
  );
  if (opts.typewriterMode) {
    window.requestAnimationFrame(() => {
      try {
        centerEditorOnCursor(view);
      } catch {
        /* view may have been destroyed before the frame fired */
      }
    });
  }
  return view;
}

export interface EditorModeOptions {
  live: boolean;
  lineNumbers: boolean;
  focusMode: boolean;
  typewriterMode: boolean;
  readOnly?: boolean;
}

export function applyEditorModes(view: EditorView, opts: EditorModeOptions): void {
  focusModeOn = opts.focusMode;
  view.dispatch({
    effects: [
      modeCompartment.reconfigure(opts.live ? liveExt() : []),
      chromeCompartment.reconfigure(chromeExt(opts.lineNumbers)),
      focusCompartment.reconfigure(focusExt(opts.focusMode)),
      typewriterCompartment.reconfigure(typewriterExt(opts.typewriterMode)),
      readOnlyCompartment.reconfigure(readOnlyExt(opts.readOnly === true)),
    ],
  });
  if (opts.typewriterMode) centerEditorOnCursor(view);
}

/** Recompute live-preview widgets (e.g. after archive version or remote-image setting changed). */
export function refreshLivePreview(view: EditorView): void {
  view.dispatch({ effects: modeCompartment.reconfigure(liveExt()) });
}

export function getEditorText(view: EditorView): string {
  return view.state.doc.toString();
}

/** Top visible source line (1-based) and the fraction of that line block scrolled past. */
export function getTopVisibleLine(view: EditorView): { line: number; frac: number } {
  const doc = view.state.doc;
  const top = view.scrollDOM.scrollTop;
  const block = view.lineBlockAtHeight(top);
  const lineNo = doc.lineAt(block.from).number;
  const height = Math.max(1, block.height);
  const frac = Math.min(1, Math.max(0, (top - block.top) / height));
  return { line: lineNo, frac };
}

export function scrollEditorToLine(view: EditorView, line: number, frac = 0): void {
  const doc = view.state.doc;
  const ln = Math.max(1, Math.min(line, doc.lines));
  const block = view.lineBlockAt(doc.line(ln).from);
  view.scrollDOM.scrollTop = Math.max(0, block.top + frac * Math.max(1, block.height) - 8);
}

/** Scroll the editor to a source line and put the cursor at its start (preview click). */
export function revealLineInEditor(view: EditorView, line: number): void {
  const doc = view.state.doc;
  const ln = Math.max(1, Math.min(line, doc.lines));
  const pos = doc.line(ln).from;
  view.dispatch({
    selection: { anchor: pos },
    effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 24 }),
  });
  view.focus();
}

export function focusEditor(view: EditorView): void {
  view.focus();
}

export function getLineStartOffset(view: EditorView, line: number): number {
  const doc = view.state.doc;
  const ln = Math.max(1, Math.min(line, doc.lines));
  return doc.line(ln).from;
}