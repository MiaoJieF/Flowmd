/** Normalize a local path to forward slashes so tab identity comparisons are stable. */
export function normPath(p: string): string {
  return p.replace(/\\/g, '/');
}

export function baseName(p: string): string {
  const n = p.replace(/\\/g, '/');
  return n.slice(n.lastIndexOf('/') + 1) || n;
}

export function stripExt(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(0, i) : name;
}

export function dirName(p: string): string {
  const n = p.replace(/\\/g, '/');
  const i = n.lastIndexOf('/');
  return i >= 0 ? n.slice(0, i) : '';
}

function decodeSeg(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export type LocalDest =
  | { kind: 'external'; url: string }
  | { kind: 'fragment'; fragment: string }
  | { kind: 'file'; path: string; fragment?: string }
  | { kind: 'invalid'; reason: string };

/**
 * Resolve a Markdown link/image destination relative to a local file's directory.
 * Returns paths using forward slashes, e.g. `E:/docs/img/a.png`.
 */
export function resolveLocalDest(baseDir: string, dest: string): LocalDest {
  const raw = dest.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) {
    return { kind: 'external', url: raw };
  }
  const hashIdx = raw.indexOf('#');
  const fragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : undefined;
  let rest = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const q = rest.indexOf('?');
  if (q >= 0) rest = rest.slice(0, q);
  if (!rest) return { kind: 'fragment', fragment: fragment ?? '' };

  rest = rest.replace(/\\/g, '/');
  const abs = rest.startsWith('/') || /^[a-zA-Z]:\//.test(rest);
  let stack: string[];
  if (abs) {
    stack = [];
  } else {
    stack = baseDir.replace(/\\/g, '/').split('/').filter(Boolean);
    if (!stack.length) return { kind: 'invalid', reason: '无法解析相对路径' };
  }
  const baseDrive = stack.length && /^[a-zA-Z]:$/.test(stack[0]) ? stack[0] : '';
  if (abs && !/^[a-zA-Z]:/.test(rest) && baseDrive) stack = [baseDrive];

  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (/^[a-zA-Z]:$/.test(seg)) {
      if (abs) stack = [seg];
      continue;
    }
    const dec = decodeSeg(seg).replace(/[\\/]/g, '');
    if (dec === '..') {
      if (stack.length > 1 || (stack.length === 1 && !/^[a-zA-Z]:$/.test(stack[0]))) stack.pop();
      continue;
    }
    if (dec) stack.push(dec);
  }
  if (!stack.length) return { kind: 'invalid', reason: '链接不是有效路径' };
  return { kind: 'file', path: stack.join('/'), fragment };
}