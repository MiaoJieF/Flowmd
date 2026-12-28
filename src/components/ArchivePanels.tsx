import { useMemo, type ReactElement } from 'react';
import { Icon, type IconName } from './Icon';
import { mdzAssetUrl, type MdzEntry, type MdzWorkspace, type WorkspaceEntry, type WorkspaceInfo } from '../lib/api';

/** Human-readable byte size. */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function methodLabel(method: number): string {
  if (method === 0) return '存储';
  if (method === 8) return 'DEFLATE';
  return `方法 ${method}`;
}

// ---------------------------------------------------------------------------
// File tree (documents of an archive, grouped by directory)
// ---------------------------------------------------------------------------

interface DirNode {
  name: string;
  /** Full archive-relative path of this directory ('' for the root). */
  path: string;
  dirs: Map<string, DirNode>;
  docs: string[];
}

function buildTree(docs: string[]): DirNode {
  const root: DirNode = { name: '', path: '', dirs: new Map(), docs: [] };
  for (const doc of docs) {
    const segs = doc.split('/');
    let node = root;
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i];
      let child = node.dirs.get(seg);
      if (!child) {
        child = { name: seg, path: node.path ? `${node.path}/${seg}` : seg, dirs: new Map(), docs: [] };
        node.dirs.set(seg, child);
      }
      node = child;
    }
    node.docs.push(doc);
  }
  return root;
}

interface FileTreePanelProps {
  workspace: MdzWorkspace;
  /** Entry of the document shown in the active tab. */
  activeEntry: string;
  /** Directory keys (`archiveId:dirPath`) that are collapsed. */
  collapsed: ReadonlySet<string>;
  onToggleDir: (key: string) => void;
  onOpenDoc: (entry: string) => void;
  /** Create a new Markdown document inside the archive (asks for the path). */
  onNewDoc: () => void;
  /** Rename a document or move it to another directory (asks for the new path). */
  onRenameDoc: (entry: string) => void;
  /** Make a document the archive's entry point. */
  onSetEntry: (entry: string) => void;
  /** Delete a document from the archive (asks for confirmation). */
  onDeleteDoc: (entry: string) => void;
}

export function FileTreePanel({
  workspace,
  activeEntry,
  collapsed,
  onToggleDir,
  onOpenDoc,
  onNewDoc,
  onRenameDoc,
  onSetEntry,
  onDeleteDoc,
}: FileTreePanelProps) {
  const tree = useMemo(() => buildTree(workspace.documents), [workspace.documents]);

  const renderNode = (node: DirNode, depth: number, out: ReactElement[]) => {
    const indent = 8 + depth * 14;
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const dir of dirs) {
      const key = `${workspace.archiveId}:${dir.path}`;
      const open = !collapsed.has(key);
      out.push(
        <button
          key={`d:${dir.path}`}
          type="button"
          className={`tree-dir ${open ? 'open' : ''}`}
          style={{ paddingLeft: `${indent}px` }}
          aria-expanded={open}
          title={dir.path}
          onClick={() => onToggleDir(key)}
        >
          <span className="tree-chev">
            <Icon name="chevron" size={12} />
          </span>
          <Icon name="folder" size={13} />
          <span className="tree-label">{dir.name}</span>
        </button>,
      );
      if (open) renderNode(dir, depth + 1, out);
    }
    const docs = [...node.docs].sort((a, b) => a.localeCompare(b));
    for (const doc of docs) {
      const name = doc.slice(doc.lastIndexOf('/') + 1);
      const isEntryPoint = doc === workspace.entryPoint;
      const isActive = doc === activeEntry;
      out.push(
        <div key={`f:${doc}`} className="tree-item" role="none">
          <button
            type="button"
            role="treeitem"
            className={`tree-doc ${isActive ? 'active' : ''} ${isEntryPoint ? 'is-entry' : ''}`}
            style={{ paddingLeft: `${indent + 2}px` }}
            aria-current={isActive ? 'page' : undefined}
            title={`${doc}${isEntryPoint ? ' · 入口文档' : ''}${isActive ? ' · 当前打开' : ''}`}
            onClick={() => onOpenDoc(doc)}
          >
            <Icon name="file" size={13} />
            <span className="tree-label">{name}</span>
            {isEntryPoint && (
              <span className="tree-star" aria-label="入口文档">
                <Icon name="star" size={11} />
              </span>
            )}
          </button>
          {!workspace.readOnly && (
            <span className={`tree-actions ${isEntryPoint ? 'single' : ''}`}>
              <button
                type="button"
                className="tree-act"
                title="重命名 / 移动…"
                aria-label={`重命名或移动 ${doc}`}
                onClick={() => onRenameDoc(doc)}
              >
                <Icon name="edit" size={12} />
              </button>
              {!isEntryPoint && (
                <button
                  type="button"
                  className="tree-act"
                  title="设为入口文档"
                  aria-label={`把 ${doc} 设为入口文档`}
                  onClick={() => onSetEntry(doc)}
                >
                  <Icon name="star" size={12} />
                </button>
              )}
              {!isEntryPoint && (
                <button
                  type="button"
                  className="tree-act danger"
                  title="从归档删除…"
                  aria-label={`从归档删除 ${doc}`}
                  onClick={() => onDeleteDoc(doc)}
                >
                  <Icon name="trash" size={12} />
                </button>
              )}
            </span>
          )}
        </div>,
      );
    }
  };

  const rows: ReactElement[] = [];
  renderNode(tree, 0, rows);

  return (
    <>
      {workspace.readOnly ? (
        <div className="panel-readonly-hint" title="通过 .mdz 外链打开的归档仅可阅读">
          <Icon name="info" size={12} />
          <span>只读归档 · 不可编辑条目</span>
        </div>
      ) : (
        <div className="panel-actions">
          <button type="button" className="panel-btn" title="在归档内新建一篇 Markdown 文档" onClick={onNewDoc}>
            <Icon name="file-plus" size={13} />
            <span>新建文档</span>
          </button>
        </div>
      )}
      <div className="side-panel" role="tree" aria-label="归档文档">
        {rows.length === 0 ? (
          <div className="outline-empty">这个归档里没有 Markdown 文档</div>
        ) : (
          rows
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Folder workspace tree (M4.2): local Markdown files and .mdz archives
// ---------------------------------------------------------------------------

interface FolderNode {
  name: string;
  rel: string;
  path: string;
  dirs: Map<string, FolderNode>;
  files: WorkspaceEntry[];
}

function buildFolderTree(entries: WorkspaceEntry[]): FolderNode {
  const root: FolderNode = { name: '', rel: '', path: '', dirs: new Map(), files: [] };
  const ensureDir = (rel: string, path: string): FolderNode => {
    const segs = rel.split('/').filter(Boolean);
    let node = root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const dirRel = segs.slice(0, i + 1).join('/');
      let child = node.dirs.get(seg);
      if (!child) {
        child = {
          name: seg,
          rel: dirRel,
          path: path || dirRel,
          dirs: new Map(),
          files: [],
        };
        node.dirs.set(seg, child);
      }
      node = child;
    }
    return node;
  };
  for (const e of entries) {
    if (e.kind === 'dir') {
      ensureDir(e.rel, e.path);
    } else {
      const slash = e.rel.lastIndexOf('/');
      const parentRel = slash >= 0 ? e.rel.slice(0, slash) : '';
      const parent = parentRel ? ensureDir(parentRel, '') : root;
      parent.files.push(e);
    }
  }
  return root;
}

interface FolderTreePanelProps {
  workspace: WorkspaceInfo;
  /** Absolute path of the active local / mdz tab. */
  activePath: string;
  /** Directory keys (`folder:<rel>`) that are collapsed. */
  collapsed: ReadonlySet<string>;
  onToggleDir: (key: string) => void;
  onOpenFile: (entry: WorkspaceEntry) => void;
  onDeleteFile: (entry: WorkspaceEntry) => void;
  onRefresh: () => void;
  onOpenFolder: () => void;
  onCloseFolder: () => void;
}

export function FolderTreePanel({
  workspace,
  activePath,
  collapsed,
  onToggleDir,
  onOpenFile,
  onDeleteFile,
  onRefresh,
  onOpenFolder,
  onCloseFolder,
}: FolderTreePanelProps) {
  const tree = useMemo(() => buildFolderTree(workspace.entries), [workspace.entries]);
  const activeNorm = activePath.replace(/\\/g, '/');

  const renderNode = (node: FolderNode, depth: number, out: ReactElement[]) => {
    const indent = 8 + depth * 14;
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const dir of dirs) {
      const key = `${workspace.path}:${dir.rel}`;
      const open = !collapsed.has(key);
      out.push(
        <button
          key={`d:${dir.rel}`}
          type="button"
          className={`tree-dir ${open ? 'open' : ''}`}
          style={{ paddingLeft: `${indent}px` }}
          aria-expanded={open}
          title={dir.path || dir.rel}
          onClick={() => onToggleDir(key)}
        >
          <span className="tree-chev">
            <Icon name="chevron" size={12} />
          </span>
          <Icon name="folder" size={13} />
          <span className="tree-label">{dir.name}</span>
        </button>,
      );
      if (open) renderNode(dir, depth + 1, out);
    }
    const files = [...node.files].sort((a, b) => a.name.localeCompare(b.name));
    for (const file of files) {
      const active = !!activeNorm && file.path.replace(/\\/g, '/') === activeNorm;
      out.push(
        <div key={`f:${file.rel}`} className="tree-item" role="none">
          <button
            type="button"
            role="treeitem"
            className={`tree-doc tree-doc-static ${active ? 'active' : ''}`}
            style={{ paddingLeft: `${indent + 2}px` }}
            aria-current={active ? 'page' : undefined}
            title={`${file.path}${file.kind === 'mdz' ? '（MDZip 归档）' : ''}${active ? ' · 当前打开' : ''}`}
            onClick={() => onOpenFile(file)}
          >
            {file.kind === 'mdz' ? <span className="tree-badge">mdz</span> : <Icon name="file" size={13} />}
            <span className="tree-label">{file.name}</span>
          </button>
          {file.kind === 'markdown' && (
            <span className="tree-actions single">
              <button
                type="button"
                className="tree-act danger"
                title="删除（移入回收站）…"
                aria-label={`删除 ${file.name}`}
                onClick={() => onDeleteFile(file)}
              >
                <Icon name="trash" size={12} />
              </button>
            </span>
          )}
        </div>,
      );
    }
  };

  const rows: ReactElement[] = [];
  renderNode(tree, 0, rows);

  return (
    <>
      <div className="folder-ws-head" title={workspace.path}>
        <Icon name="folder" size={13} />
        <span className="folder-ws-name">{workspace.name}</span>
        <span className="folder-ws-count">
          {workspace.markdownCount + workspace.mdzCount} 项
        </span>
        <button type="button" className="tree-act" title="刷新文件树" aria-label="刷新文件树" onClick={onRefresh}>
          <Icon name="refresh" size={12} />
        </button>
        <button
          type="button"
          className="tree-act"
          title="关闭文件夹工作区"
          aria-label="关闭文件夹工作区"
          onClick={onCloseFolder}
        >
          <Icon name="x" size={12} />
        </button>
      </div>
      <div className="panel-actions">
        <button type="button" className="panel-btn" title="选择其他文件夹作为工作区" onClick={onOpenFolder}>
          <Icon name="folder" size={13} />
          <span>打开其他文件夹…</span>
        </button>
      </div>
      <div className="side-panel" role="tree" aria-label="文件夹工作区">
        {rows.length === 0 ? (
          <div className="outline-empty">
            这个文件夹里还没有 .md 或 .mdz 文件
            <br />
            <span className="folder-ws-path">{workspace.path}</span>
          </div>
        ) : (
          rows
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Assets (non-Markdown entries: images, styles, data, …)
// ---------------------------------------------------------------------------

function assetIcon(kind: string): IconName {
  switch (kind) {
    case 'style':
      return 'code';
    case 'data':
      return 'hash';
    case 'font':
    case 'image':
      return 'file';
    default:
      return 'package';
  }
}

interface AssetsPanelProps {
  workspace: MdzWorkspace;
  onExport: (entry: string) => void;
  /** Entry currently being exported (shows a busy state on its button). */
  exportingEntry: string | null;
  /** Add local files (images, styles, data…) to the archive. */
  onAddFiles: () => void;
  /** Rename a resource or move it to another directory (asks for the new path). */
  onRenameAsset: (entry: string) => void;
  /** Delete a resource from the archive (asks for confirmation). */
  onDeleteAsset: (entry: string) => void;
}

export function AssetsPanel({
  workspace,
  onExport,
  exportingEntry,
  onAddFiles,
  onRenameAsset,
  onDeleteAsset,
}: AssetsPanelProps) {
  const assets = useMemo(
    () =>
      workspace.entries
        .filter((e) => e.kind !== 'markdown')
        .sort((a, b) => a.path.localeCompare(b.path)),
    [workspace.entries],
  );

  return (
    <>
      {workspace.readOnly ? (
        <div className="panel-readonly-hint" title="通过 .mdz 外链打开的归档仅可阅读">
          <Icon name="info" size={12} />
          <span>只读归档 · 可导出，不可增删改</span>
        </div>
      ) : (
        <div className="panel-actions">
          <button type="button" className="panel-btn" title="把本地图片或其他文件加入归档，并可指定归档内的子目录" onClick={onAddFiles}>
            <Icon name="plus" size={13} />
            <span>添加图片或文件…</span>
          </button>
        </div>
      )}
      <div className="side-panel" role="list" aria-label="归档资源">
        {assets.length === 0 ? (
          <div className="outline-empty">这个归档只包含 Markdown 文档，没有图片等资源条目</div>
        ) : (
          assets.map((e: MdzEntry) => {
            const name = e.path.slice(e.path.lastIndexOf('/') + 1);
            const dir = e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '';
            const isManifest = e.path === 'manifest.json';
            const busy = exportingEntry === e.path;
            return (
              <div
                key={`${e.path}:${workspace.archiveVersion}`}
                className="asset-row"
                role="listitem"
                title={`${e.path}\n${fmtBytes(e.size)}（压缩后 ${fmtBytes(e.compressedSize)} · ${methodLabel(e.method)}）`}
              >
                {e.kind === 'image' && !isManifest ? (
                  <img
                    className="asset-thumb"
                    src={mdzAssetUrl(workspace.archiveId, e.path, workspace.archiveVersion)}
                    alt=""
                    loading="lazy"
                    draggable={false}
                  />
                ) : (
                  <span className="asset-icon">
                    <Icon name={assetIcon(e.kind)} size={15} />
                  </span>
                )}
                <span className="asset-main">
                  <span className="asset-name">
                    {name}
                    {isManifest && <span className="asset-tag">清单</span>}
                  </span>
                  <span className="asset-sub">
                    {dir ? `${dir}/ · ` : ''}
                    {fmtBytes(e.size)}
                  </span>
                </span>
                <button
                  type="button"
                  className="asset-export"
                  disabled={busy}
                  title="导出到磁盘…"
                  aria-label={`导出 ${e.path}`}
                  onClick={() => onExport(e.path)}
                >
                  <Icon name="download" size={13} />
                </button>
                {!isManifest && !workspace.readOnly && (
                  <button
                    type="button"
                    className="asset-rename"
                    title="重命名 / 移动…"
                    aria-label={`重命名或移动 ${e.path}`}
                    onClick={() => onRenameAsset(e.path)}
                  >
                    <Icon name="edit" size={13} />
                  </button>
                )}
                {!isManifest && !workspace.readOnly && (
                  <button
                    type="button"
                    className="asset-delete"
                    title="从归档删除…"
                    aria-label={`从归档删除 ${e.path}`}
                    onClick={() => onDeleteAsset(e.path)}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </>
  );
}