/**
 * Sync resolution of link destinations inside an .mdz archive, following MDZip spec §9.3:
 *  - split off the fragment at the first `#` (the fragment may contain `?`)
 *  - remove a `?query` from the part before `#`
 *  - a destination with a URL scheme is an external URL
 *  - `/` leading or `\` anywhere: not a valid relative link
 *  - split into segments on `/`, percent-decode each segment exactly once as UTF-8;
 *    a decoded `/`, `\` or control character makes the link unresolved
 *  - walk from the referencing file's directory; `..` above the archive root leaves the archive
 *  - match against archive entries: NFC-normalized, case-sensitive
 */

export type MdzResolution =
  | { kind: 'fragment'; fragment: string }
  | { kind: 'internal'; entry: string; fragment?: string; isMarkdown: boolean }
  | { kind: 'external'; url: string }
  | { kind: 'unresolved'; reason: string; nearMatch?: string }
  | { kind: 'outside'; path?: string; fragment?: string }
  | { kind: 'into-archive'; archive?: string; entry?: string; fragment?: string };

export interface MdzIndex {
  /** NFC-normalized entry path -> stored entry path */
  files: Map<string, string>;
  /** lower-cased NFC path -> stored entry path (for near-match hints only) */
  lower: Map<string, string>;
}

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MD_EXT_RE = /\.(md|markdown)$/i;

export function isMarkdownEntry(path: string): boolean {
  return MD_EXT_RE.test(path);
}

export function buildMdzIndex(paths: string[]): MdzIndex {
  const files = new Map<string, string>();
  const lower = new Map<string, string>();
  for (const p of paths) {
    const norm = p.normalize('NFC');
    files.set(norm, p);
    const low = norm.toLowerCase();
    if (!lower.has(low)) lower.set(low, p);
  }
  return { files, lower };
}

function decodeSegment(seg: string): string | null {
  let rebuilt = '';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === '%') {
      const hex = seg.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      rebuilt += '%' + hex;
      i += 2;
    } else {
      rebuilt += ch;
    }
  }
  try {
    const decoded = decodeURIComponent(rebuilt);
    // Decoded separators or control characters make the link unresolved.
    if (/[\/\\\u0000-\u001f\u007f]/.test(decoded)) return null;
    return decoded;
  } catch {
    return null; // invalid UTF-8 in percent-encoding
  }
}

function normalizeAbs(p: string): string {
  let s = p.replace(/\\/g, '/');
  if (s.startsWith('//?/')) s = s.slice(4);
  return s;
}

function splitSlash(p: string): string[] {
  return normalizeAbs(p).split('/').filter(Boolean);
}

function joinSlash(parts: string[]): string {
  if (!parts.length) return '';
  if (parts.length === 1 && /^[a-zA-Z]:$/.test(parts[0])) return `${parts[0]}/`;
  return parts.join('/');
}

function isArchiveName(seg: string): boolean {
  return /\.mdz$/i.test(seg);
}

export function resolveMdzDest(
  sourceEntry: string,
  dest: string,
  index: MdzIndex,
  archivePath?: string,
): MdzResolution {
  const raw = dest.trim();
  if (SCHEME_RE.test(raw)) return { kind: 'external', url: raw };

  const hashIdx = raw.indexOf('#');
  const fragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : undefined;
  let rest = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const qIdx = rest.indexOf('?');
  if (qIdx >= 0) rest = rest.slice(0, qIdx);

  if (rest === '') return { kind: 'fragment', fragment: fragment ?? '' };
  if (rest.startsWith('/') || rest.includes('\\')) {
    return { kind: 'unresolved', reason: '链接不是合法的相对路径（不能以 / 开头或包含 \\）' };
  }

  const decoded: string[] = [];
  for (const seg of rest.split('/')) {
    const d = decodeSegment(seg);
    if (d === null) return { kind: 'unresolved', reason: '链接包含无效的百分号编码' };
    decoded.push(d);
  }
  const trailingSlash = rest.endsWith('/');

  const stack = sourceEntry.split('/').slice(0, -1);
  let i = 0;
  let left = false;
  while (i < decoded.length) {
    const seg = decoded[i];
    i += 1;
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) {
        left = true;
        break;
      }
      stack.pop();
      continue;
    }
    stack.push(seg);
  }

  if (!left) {
    if (trailingSlash) {
      return { kind: 'unresolved', reason: '链接指向归档内的目录，而不是文件' };
    }
    const candidate = stack.join('/').normalize('NFC');
    const stored = index.files.get(candidate);
    if (stored !== undefined) {
      return { kind: 'internal', entry: stored, fragment, isMarkdown: isMarkdownEntry(stored) };
    }
    const near = index.lower.get(candidate.toLowerCase());
    return { kind: 'unresolved', reason: '归档中没有这个文件', nearMatch: near };
  }

  // The link climbed above the archive root (M4.3). Resolve against the archive's
  // containing directory when we know the archive's host path.
  if (!archivePath) return { kind: 'outside' };

  const hostStack = splitSlash(archivePath);
  hostStack.pop();
  while (i < decoded.length) {
    const seg = decoded[i];
    i += 1;
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (hostStack.length > 1 || (hostStack.length === 1 && !/^[a-zA-Z]:$/.test(hostStack[0]))) {
        hostStack.pop();
        continue;
      }
      return { kind: 'unresolved', reason: '链接越过了磁盘根目录' };
    }
    hostStack.push(seg);
    if (isArchiveName(seg)) {
      const archive = joinSlash(hostStack.slice());
      if (i >= decoded.length) {
        if (trailingSlash) return { kind: 'unresolved', reason: '链接指向归档目录，而不是文件' };
        return { kind: 'into-archive', archive, entry: '', fragment };
      }
      const inner: string[] = [];
      while (i < decoded.length) {
        const s = decoded[i];
        i += 1;
        if (s === '' || s === '.') continue;
        if (s === '..') {
          if (inner.length === 0) return { kind: 'unresolved', reason: '链接不是合法的归档内路径' };
          inner.pop();
          continue;
        }
        if (isArchiveName(s) && i < decoded.length) {
          return { kind: 'unresolved', reason: '不支持链接到嵌套归档内部' };
        }
        inner.push(s);
      }
      if (trailingSlash) return { kind: 'unresolved', reason: '链接指向归档目录，而不是文件' };
      return { kind: 'into-archive', archive, entry: inner.join('/'), fragment };
    }
  }
  if (trailingSlash) return { kind: 'unresolved', reason: '链接指向目录，而不是文件' };
  return { kind: 'outside', path: joinSlash(hostStack), fragment };
}