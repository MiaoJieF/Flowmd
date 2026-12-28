/**
 * Shared render context builder: resolves relative images and links for a tab
 * (local Markdown file or `.mdz` archive document). Used by the live preview
 * and by the export pipeline so exported HTML resolves resources exactly like
 * the editor did.
 */
import { localAssetUrl, mdzAssetUrl, type MdzWorkspace } from './api';
import type { AssetResolution, RenderContext } from './markdown';
import { parsePendingAssetRef } from './imagePaste';
import { buildMdzIndex, resolveMdzDest } from './mdzLinks';
import { dirName, normPath, resolveLocalDest } from './paths';

export interface RenderTabLike {
  kind: 'local' | 'mdz';
  path: string;
  entry: string;
  workspace?: MdzWorkspace | null;
  /** Absolute directory holding images pasted before this local document was saved. */
  pendingDir?: string;
}

export function buildRenderContext(tab: RenderTabLike, loadRemoteImages: boolean): RenderContext {
  if (tab.kind === 'mdz' && tab.workspace) {
    const ws = tab.workspace;
    const index = buildMdzIndex(ws.entries.map((e) => e.path));
    const assetUrl = (entry: string) => mdzAssetUrl(ws.archiveId, entry, ws.archiveVersion);
    const resolveImage = (dest: string): AssetResolution => {
      const r = resolveMdzDest(tab.entry, dest, index, ws.hostPath);
      switch (r.kind) {
        case 'external':
          return { kind: 'external', url: r.url };
        case 'internal':
          return r.isMarkdown
            ? { kind: 'broken', reason: '链接指向 Markdown 文档，不是图片' }
            : { kind: 'ok', url: assetUrl(r.entry) };
        case 'unresolved':
          return { kind: 'broken', reason: r.reason, nearMatch: r.nearMatch };
        case 'outside':
        case 'into-archive':
          // Cross-archive resources are never auto-loaded (MDZip §9.6 default).
          return { kind: 'broken', reason: '跨出归档的图片默认不自动加载' };
        case 'fragment':
          return { kind: 'broken', reason: '图片地址为空' };
      }
    };
    const resolveLink = (dest: string): AssetResolution => {
      const r = resolveMdzDest(tab.entry, dest, index, ws.hostPath);
      switch (r.kind) {
        case 'external':
          return { kind: 'external', url: r.url };
        case 'fragment':
          return { kind: 'fragment', fragment: r.fragment };
        case 'internal':
          return r.isMarkdown
            ? { kind: 'internal-md', entry: r.entry, fragment: r.fragment }
            : { kind: 'ok', url: assetUrl(r.entry) };
        case 'unresolved':
          return { kind: 'broken', reason: r.reason, nearMatch: r.nearMatch };
        case 'outside':
          return { kind: 'mdz-host' };
        case 'into-archive':
          return { kind: 'mdz-archive' };
      }
    };
    return { resolveImage, resolveLink, loadRemoteImages };
  }

  const baseDir = tab.path ? dirName(tab.path) : '';
  const resolveImage = (dest: string): AssetResolution => {
    const pending = parsePendingAssetRef(dest);
    if (pending) {
      if (!tab.pendingDir) {
        return { kind: 'broken', reason: '临时图片目录不可用，请重新粘贴图片' };
      }
      return { kind: 'ok', url: localAssetUrl(`${normPath(tab.pendingDir).replace(/\/$/, '')}/${pending.fileName}`) };
    }
    const r = resolveLocalDest(baseDir, dest);
    switch (r.kind) {
      case 'external':
        return { kind: 'external', url: r.url };
      case 'file':
        return { kind: 'ok', url: localAssetUrl(r.path) };
      case 'fragment':
        return { kind: 'broken', reason: '图片地址为空' };
      case 'invalid':
        return { kind: 'broken', reason: r.reason };
    }
  };
  const resolveLink = (dest: string): AssetResolution => {
    const r = resolveLocalDest(baseDir, dest);
    switch (r.kind) {
      case 'external':
        return { kind: 'external', url: r.url };
      case 'fragment':
        return { kind: 'fragment', fragment: r.fragment };
      case 'file':
        return /\.(md|markdown)$/i.test(r.path)
          ? { kind: 'local-md', path: r.path, fragment: r.fragment }
          : { kind: 'ok', url: localAssetUrl(r.path) };
      case 'invalid':
        return { kind: 'broken', reason: r.reason };
    }
  };
  return { resolveImage, resolveLink, loadRemoteImages };
}