/**
 * Pure helpers for clipboard-image pasting and pending-asset references.
 *
 * Unsaved local tabs reference pasted images through a stable placeholder:
 *   `./.flowmd-pending/<pendingId>/<fileName>`
 * On first save the Rust side moves those files into `<doc>.assets/` and
 * returns rename mappings; `rewritePendingRefs` updates the Markdown.
 */

export const PENDING_REF_ROOT = '.flowmd-pending';

export function imageExtFromMime(mime: string): string | null {
  switch (mime.toLowerCase().split(';')[0].trim()) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    case 'image/bmp':
    case 'image/x-ms-bmp':
      return 'bmp';
    case 'image/avif':
      return 'avif';
    default:
      return null;
  }
}

/** Reserved characters are percent-encoded; CJK stays human-readable like Typora. */
export function encodeMarkdownSegment(seg: string): string {
  return seg
    .replace(/%/g, '%25')
    .replace(/ /g, '%20')
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
}

export function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function pendingAssetRef(pendingId: string, fileName: string): string {
  return `./${PENDING_REF_ROOT}/${pendingId}/${encodeMarkdownSegment(fileName)}`;
}

export interface PendingRefParts {
  pendingId: string;
  fileName: string;
}

export function parsePendingAssetRef(dest: string): PendingRefParts | null {
  let raw = dest.trim().replace(/\\/g, '/');
  const cut = raw.search(/[?#]/);
  if (cut >= 0) raw = raw.slice(0, cut);
  while (raw.startsWith('./')) raw = raw.slice(2);
  if (raw.startsWith('/')) return null;
  const segs = raw.split('/');
  if (segs.length !== 3) return null;
  if (segs[0] !== PENDING_REF_ROOT) return null;
  const pendingId = decodeSegment(segs[1]);
  const fileName = decodeSegment(segs[2]);
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(pendingId)) return null;
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName === '.' || fileName === '..') return null;
  return { pendingId, fileName };
}

/** Unique file names in `text` that point at this tab's pending-assets folder. */
export function referencedPendingFiles(text: string, pendingId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const escaped = pendingId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\.flowmd-pending/${escaped}/([^\\s)<>"'\`\\]]+)`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let raw = m[1];
    while (raw.endsWith('.') || raw.endsWith(',') || raw.endsWith('，') || raw.endsWith('。')) raw = raw.slice(0, -1);
    const name = decodeSegment(raw);
    if (!name || name.includes('/') || name.includes('\\')) continue;
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

export function markdownAssetRef(assetsDirName: string, fileName: string): string {
  return `./${encodeMarkdownSegment(assetsDirName)}/${encodeMarkdownSegment(fileName)}`;
}

/**
 * Rewrite `./.flowmd-pending/<pendingId>/<from>` references to
 * `./<assetsDirName>/<to>`, using the rename map returned by the backend.
 */
export function rewritePendingRefs(
  text: string,
  pendingId: string,
  assetsDirName: string,
  renames: { from: string; to: string }[],
): string {
  let next = text;
  // Longest names first so `image-1.png` never clobbers `image-1.png.png`-style prefixes.
  const ordered = [...renames].sort((a, b) => b.from.length - a.from.length);
  for (const r of ordered) {
    const fromRef = pendingAssetRef(pendingId, r.from);
    const toRef = markdownAssetRef(assetsDirName, r.to);
    next = next.split(fromRef).join(toRef);
    // Tolerate references without the leading `./` or with a backslash separator.
    const fromBare = `${PENDING_REF_ROOT}/${pendingId}/${r.from}`;
    const toBare = markdownAssetRef(assetsDirName, r.to).replace(/^\.\//, '');
    next = next.split(fromBare).join(toBare);
  }
  return next;
}

export interface MdzPasteTarget {
  /** Directory containing the current Markdown entry ('' for root). */
  docDir: string;
  /** Sibling asset directory name, e.g. `index.assets` or `指南.assets`. */
  assetsDirName: string;
  /** Markdown image path prefix relative to the current document, e.g. `./index.assets`. */
  markdownPrefix: string;
}

export function mdzPasteTarget(entry: string): MdzPasteTarget {
  const norm = entry.replace(/\\/g, '/').replace(/^\/+/, '');
  const slash = norm.lastIndexOf('/');
  const docDir = slash >= 0 ? norm.slice(0, slash) : '';
  const file = slash >= 0 ? norm.slice(slash + 1) : norm;
  const dot = file.lastIndexOf('.');
  const stem = dot > 0 ? file.slice(0, dot) : file || 'document';
  const assetsDirName = `${stem}.assets`;
  return { docDir, assetsDirName, markdownPrefix: `./${encodeMarkdownSegment(assetsDirName)}` };
}

export function mdzPasteEntry(target: MdzPasteTarget, fileName: string): string {
  return target.docDir
    ? `${target.docDir}/${target.assetsDirName}/${fileName}`
    : `${target.assetsDirName}/${fileName}`;
}

/** Choose a timestamped archive entry path that does not collide with existing entries. */
export function uniqueMdzPasteEntry(
  existingEntries: string[],
  target: MdzPasteTarget,
  ext: string,
  now = Date.now(),
  seq = 0,
): { entry: string; fileName: string } {
  const taken = new Set(existingEntries.map((e) => e.toLowerCase()));
  const base = `pasted-${now.toString(36)}-${seq}`;
  for (let n = 0; n < 10_000; n++) {
    const fileName = `${base}${n === 0 ? '' : `-${n}`}.${ext}`;
    const entry = mdzPasteEntry(target, fileName);
    if (!taken.has(entry.toLowerCase())) return { entry, fileName };
  }
  const fallback = `${base}-${Math.floor(Math.random() * 1_000_000)}.${ext}`;
  return { entry: mdzPasteEntry(target, fallback), fileName: fallback };
}

export function newPendingId(now = Date.now(), seq = 0): string {
  const rand = Math.floor(Math.random() * 0xffffff)
    .toString(36)
    .padStart(4, '0');
  return `p-${now.toString(36)}-${seq}-${rand}`;
}

export function imageToken(ref: { ref: string; alt?: string }): string {
  return `![${ref.alt || 'image'}](${ref.ref})`;
}

export function imageTokens(refs: { ref: string; alt?: string }[]): string[] {
  return refs.map(imageToken);
}

export function imageMarkdown(
  refs: { ref: string; alt?: string }[],
  separator = '\n\n',
): string {
  return imageTokens(refs).join(separator);
}

export interface ImagePasteEdit {
  from: number;
  to: number;
  insert: string;
  /** Cursor position in the document after applying the replacement. */
  cursor: number;
}

/**
 * Compute a single CodeMirror transaction for pasting image Markdown tokens.
 *
 * In `asBlock` mode every image becomes its own paragraph. Top-level pastes get
 * blank-line separators before/after and the cursor lands in the next paragraph
 * (existing following text if present, otherwise a fresh empty paragraph).
 * Non-block contexts (lists, quotes, tables, code, headings) keep the plain
 * inline insertion at the cursor.
 */
export function imagePasteEdit(
  doc: string,
  fromRaw: number,
  toRaw: number,
  tokens: string[],
  asBlock: boolean,
): ImagePasteEdit {
  const from = Math.max(0, Math.min(fromRaw, doc.length));
  const to = Math.max(from, Math.min(toRaw, doc.length));

  if (!asBlock || !tokens.length) {
    const insert = tokens.join('\n');
    return { from, to, insert, cursor: from + insert.length };
  }

  const block = tokens.join('\n\n');

  // ---- prefix: make sure the image block starts after a blank line ----
  const lineStartFrom = doc.lastIndexOf('\n', from - 1) + 1;
  const beforeOnLine = doc.slice(lineStartFrom, from);
  let prefix = '';
  if (beforeOnLine.trim() !== '') {
    // Mid-line paste: close the preceding paragraph, then a blank line.
    prefix = '\n\n';
  } else if (lineStartFrom > 0) {
    const prevLineStart = doc.lastIndexOf('\n', lineStartFrom - 2) + 1;
    const prevLineText = doc.slice(prevLineStart, Math.max(prevLineStart, lineStartFrom - 1));
    // If the previous line is already blank, reuse that separator.
    prefix = prevLineText.trim() === '' ? '' : '\n';
  }

  // ---- suffix + cursor: make sure the image block ends before a blank line ----
  const lineEndToRaw = doc.indexOf('\n', to);
  const lineEndTo = lineEndToRaw === -1 ? doc.length : lineEndToRaw;
  const rightOnLine = doc.slice(to, Math.max(to, lineEndTo));
  const hasRightText = rightOnLine.trim() !== '';
  const after = doc.slice(to);

  let suffix = '';
  let skipExisting = 0;
  if (hasRightText) {
    // Split the paragraph: image block, blank line, then remaining text.
    suffix = '\n\n';
  } else {
    const leadMatch = /^(?:[ \t]*\n)+/.exec(after);
    const leadBlank = leadMatch ? leadMatch[0] : '';
    const breaks = (leadBlank.match(/\n/g) || []).length;
    if (breaks >= 2) {
      // Existing blank-line separator(s) already follow the paste point.
      suffix = '';
      skipExisting = leadBlank.length;
    } else if (breaks === 1) {
      // One line break remains after the image; add a second for a blank line,
      // then move the cursor past the original break into the next paragraph.
      suffix = '\n';
      skipExisting = leadBlank.length;
    } else {
      // End of document: image + blank line + fresh paragraph for the cursor.
      suffix = '\n\n';
      skipExisting = 0;
    }
  }

  const insert = prefix + block + suffix;
  const base = from + insert.length;
  const cursor = hasRightText ? base : base + skipExisting;
  return { from, to, insert, cursor };
}