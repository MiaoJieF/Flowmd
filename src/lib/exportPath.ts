/** Pure helpers for export file names and link rewriting (unit-tested). */
import { baseName, dirName, stripExt } from './paths.ts';

function driveOf(path: string): string | null {
  const m = /^([A-Za-z]:)(?:\/|$)/.exec(path);
  return m ? m[1].toLowerCase() : null;
}

function encodeSeg(seg: string): string {
  // `..` must stay verbatim; everything else is percent-encoded so spaces, `#`, `?` work in browsers.
  return seg === '..' || seg === '.' ? seg : encodeURIComponent(seg);
}

function toFileUrl(absPath: string): string {
  const segs = absPath.replace(/\\/g, '/').split('/').filter(Boolean);
  const encoded = segs.map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/');
  return `file:///${encoded}`;
}

/**
 * Build an `href` from an exported HTML file to a local target file.
 * Same drive → relative path (`../notes/a.md`); different drive → `file:///…`.
 * Works with forward-slash absolute paths (e.g. `E:/docs/a.html`).
 */
export function relativeFileHref(fromFile: string, toPath: string, fragment?: string): string {
  const from = fromFile.replace(/\\/g, '/');
  const to = toPath.replace(/\\/g, '/');
  const fromDir = dirName(from);
  const toDrive = driveOf(to);
  const fromDrive = driveOf(fromDir);
  let rel: string;
  if (toDrive && fromDrive && toDrive === fromDrive) {
    const a = fromDir.split('/').filter(Boolean);
    const b = to.split('/').filter(Boolean);
    let common = 0;
    while (common < a.length && common < b.length && a[common].toLowerCase() === b[common].toLowerCase()) {
      common++;
    }
    const parts: string[] = [];
    for (let i = common; i < a.length; i++) parts.push('..');
    for (let i = common; i < b.length; i++) parts.push(b[i]);
    rel = parts.length ? parts.map(encodeSeg).join('/') : '.';
  } else {
    rel = toFileUrl(to);
  }
  if (fragment) rel += `#${encodeURI(fragment).replace(/#/g, '%23')}`;
  return rel;
}

/** Default file name offered in the HTML export save dialog. */
export function suggestHtmlFileName(info: {
  kind: 'local' | 'mdz';
  path: string;
  entry: string;
  title: string;
}): string {
  let base = '';
  if (info.kind === 'mdz' && info.entry) base = stripExt(baseName(info.entry));
  else if (info.path) base = stripExt(baseName(info.path));
  if (!base) base = stripExt((info.title || '').replace(/ · .*$/, '')) || '未命名';
  return `${base}.html`;
}