import type { EditorState, Text } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';

export interface TyporaEdit {
  from: number;
  to: number;
  insert: string;
  /** Absolute cursor position after the edit is applied. */
  cursor: number;
}

type EnterContext = 'paragraph' | 'heading' | null;

const BLOCKED_ANCESTORS = new Set([
  'FencedCode',
  'CodeBlock',
  'Blockquote',
  'BulletList',
  'OrderedList',
  'ListItem',
  'Table',
  'TableHeader',
  'TableBody',
  'TableRow',
  'HTMLBlock',
]);

/** YAML front matter at the very top of the document. */
function isInFrontMatter(doc: Text, lineNo: number): boolean {
  if (doc.lines < 2 || !/^---\s*$/.test(doc.line(1).text)) return false;
  let end = -1;
  for (let i = 2; i <= doc.lines; i++) {
    if (/^(---|\.\.\.)\s*$/.test(doc.line(i).text)) {
      end = i;
      break;
    }
  }
  return end > 0 && lineNo <= end;
}

/** Flowmd's $$...$$ math block extension (not known to the Lezer parser). */
function isInMathBlock(doc: Text, lineNo: number): boolean {
  let open = false;
  for (let i = 1; i <= lineNo; i++) {
    const text = doc.line(i).text.trim();
    if (!open) {
      if (!text.startsWith('$$')) continue;
      if (text.length > 4 && text.endsWith('$$')) {
        if (i === lineNo) return true;
        continue;
      }
      open = true;
      if (i === lineNo) return true;
    } else {
      if (i === lineNo) return true;
      if (text.endsWith('$$')) open = false;
    }
  }
  return false;
}

function treeAt(state: EditorState, pos: number) {
  const upto = Math.min(state.doc.length, Math.max(0, pos) + 1);
  return ensureSyntaxTree(state, upto, 100) ?? syntaxTree(state);
}

function enterContext(state: EditorState, pos: number): EnterContext {
  const doc = state.doc;
  const clamped = Math.max(0, Math.min(pos, doc.length));
  const line = doc.lineAt(clamped);
  const trimmed = line.text.trim();
  if (!trimmed) return null;

  // Table rows (including a header row that has no delimiter row yet).
  if (/^\s*\|/.test(line.text)) return null;
  if (isInFrontMatter(doc, line.number) || isInMathBlock(doc, line.number)) return null;

  const tree = treeAt(state, clamped);
  let isParagraph = false;
  let isHeading = false;
  let blocked = false;
  let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(clamped, -1);
  while (node) {
    const name = node.name;
    if (BLOCKED_ANCESTORS.has(name)) {
      blocked = true;
      break;
    }
    if (name === 'Paragraph') isParagraph = true;
    if (name.startsWith('ATXHeading') || name.startsWith('SetextHeading')) isHeading = true;
    node = node.parent;
  }
  if (blocked) return null;

  if (isHeading) {
    // Don't split the heading marker itself or a Setext underline.
    if (/^\s*(=+|-+)\s*$/.test(line.text)) return null;
    const marker = /^( {0,3}#{1,6})(?=\s|$)/.exec(line.text);
    if (marker && clamped - line.from <= marker[1].length) return null;
    return 'heading';
  }
  return isParagraph ? 'paragraph' : null;
}

/**
 * Whether a pasted image should be inserted as a standalone Markdown block
 * (top-level paragraph or blank line), rather than inline inside a heading or
 * container (list, quote, table, code, math, front matter).
 */
export function allowsBlockImagePaste(state: EditorState, pos: number): boolean {
  const doc = state.doc;
  const clamped = Math.max(0, Math.min(pos, doc.length));
  const line = doc.lineAt(clamped);
  if (isInFrontMatter(doc, line.number) || isInMathBlock(doc, line.number)) return false;
  if (/^\s*\|/.test(line.text)) return false;

  const tree = treeAt(state, clamped);
  let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(clamped, -1);
  while (node) {
    if (BLOCKED_ANCESTORS.has(node.name)) return false;
    node = node.parent;
  }
  if (!line.text.trim()) return true;
  return enterContext(state, clamped) === 'paragraph';
}

/**
 * Typora-style Enter: split a top-level paragraph/heading with a blank line so
 * the Markdown source remains standard. Containers (lists, quotes, code,
 * tables, math, front matter) return null so the existing keymap handles them.
 */
export function paragraphBreakEdit(state: EditorState, pos: number): TyporaEdit | null {
  const context = enterContext(state, pos);
  if (!context) return null;

  const doc = state.doc;
  const line = doc.lineAt(pos);

  // Cursor is inside the line or at its start: split directly.
  if (pos < line.to) {
    return { from: pos, to: pos, insert: '\n\n', cursor: pos + 2 };
  }

  // At the end of the final line: add a blank line below and move to the new paragraph.
  if (line.number === doc.lines) {
    return { from: pos, to: pos, insert: '\n\n', cursor: pos + 2 };
  }

  const next = doc.line(line.number + 1);
  if (next.text.trim() === '') {
    // A blank line already follows; leave it as the separator after the new
    // paragraph and put the cursor on the fresh empty paragraph above it.
    return { from: pos, to: pos, insert: '\n\n', cursor: pos + 2 };
  }

  // Next line is immediate text (soft break): turn the existing newline into a
  // paragraph separator and land at the start of that next paragraph.
  return { from: pos, to: pos, insert: '\n', cursor: pos + 2 };
}

/**
 * Typora-style Shift+Enter: insert a visible hard line break inside a top-level
 * paragraph, represented as <br/> so it survives Flowmd's CommonMark rendering.
 */
export function hardBreakEdit(state: EditorState, pos: number): TyporaEdit | null {
  if (enterContext(state, pos) !== 'paragraph') return null;

  const tree = treeAt(state, pos);
  const clamped = Math.max(0, Math.min(pos, state.doc.length));
  let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(clamped, -1);
  while (node) {
    if (node.name === 'InlineCode' || node.name === 'FencedCode' || node.name === 'CodeBlock') return null;
    node = node.parent;
  }

  const insert = '<br/>\n';
  return { from: pos, to: pos, insert, cursor: pos + insert.length };
}