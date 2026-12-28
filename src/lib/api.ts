import { invoke, convertFileSrc } from '@tauri-apps/api/core';

export interface AppError {
  code: string;
  message: string;
}

export interface ReadTextResult {
  text: string;
  encoding: string;
  eol: 'lf' | 'crlf';
  bom: boolean;
}

export interface FileStamp {
  exists: boolean;
  size: number;
  modifiedMs: number;
}

export interface Diagnostic {
  level: 'error' | 'warning' | 'info' | string;
  code: string;
  message: string;
}

export interface MdzEntry {
  path: string;
  size: number;
  compressedSize: number;
  method: number;
  kind: string;
  isMarkdown: boolean;
}

export interface MdzWorkspace {
  archiveId: string;
  hostPath: string;
  title: string;
  titleSource: string;
  mode: 'document' | 'project';
  entryPoint: string;
  specVersion: string | null;
  entries: MdzEntry[];
  documents: string[];
  diagnostics: Diagnostic[];
  conformance: 'conforming' | 'recovered';
  recoveryNote: string | null;
  archiveVersion: number;
  /** True when opened through an external / into-archive link (read-only). */
  readOnly: boolean;
}

export interface WorkspaceEntry {
  path: string;
  rel: string;
  name: string;
  kind: 'dir' | 'markdown' | 'mdz';
}

export interface WorkspaceInfo {
  path: string;
  name: string;
  markdownCount: number;
  mdzCount: number;
  entries: WorkspaceEntry[];
}

export interface FsChangedPayload {
  files: string[];
  workspaceChanged: boolean;
}

export interface ResolvedHostLink {
  kind: 'host' | 'archive' | 'confirm' | 'url' | 'internal' | 'unresolved';
  path: string | null;
  entry: string | null;
  fragment: string | null;
  trusted: boolean;
  reason: string | null;
  message: string | null;
}

export type MdzOpenOutcome =
  | { status: 'ok'; workspace: MdzWorkspace }
  | { status: 'needChoice'; path: string; code: string; message: string; candidates: string[] };

export interface MdzSaveResult {
  workspace: MdzWorkspace;
}

export interface Base64Asset {
  mime: string;
  base64: string;
  size: number;
}

export interface PandocStatus {
  available: boolean;
  path: string | null;
  version: string | null;
}

export interface PandocExportResult {
  destPath: string;
  format: string;
  bytes: number;
  pandocVersion: string | null;
}

export interface PendingAssetInfo {
  pendingId: string;
  dir: string;
  fileName: string;
  path: string;
}

export interface AssetRename {
  from: string;
  to: string;
}

export interface PendingCommitResult {
  assetsDirName: string;
  assetsDir: string;
  renames: AssetRename[];
}

export interface LocalAssetResult {
  assetsDirName: string;
  fileName: string;
  path: string;
}

export interface AssetCleanupInfo {
  assetsPath: string | null;
  assetsExists: boolean;
  fileCount: number;
  referencedBy: string[];
}

export const fsReadText = (path: string) => invoke<ReadTextResult>('fs_read_text', { path });
export const fsWriteText = (path: string, text: string, eol: 'lf' | 'crlf', encoding: string) =>
  invoke<void>('fs_write_text', { path, text, eol, encoding });
export const fsStat = (path: string) => invoke<FileStamp>('fs_stat', { path });
export const openExternalUrl = (url: string) => invoke<void>('open_external_url', { url });
export const fsOpenWithSystem = (path: string) => invoke<void>('fs_open_with_system', { path });

/** List Markdown / .mdz files recursively under a folder workspace (max depth/size guarded). */
export const fsListWorkspace = (folder: string) => invoke<WorkspaceInfo>('fs_list_workspace', { folder });
/** Configure the metadata poller that emits `fs:changed` events for open files and the folder workspace. */
export const fsWatchSet = (files: string[], folder: string | null) =>
  invoke<void>('fs_watch_set', { files, folder });
/** Resolve an out-of-archive / into-archive link inside a `.mdz` document. */
export const mdzResolveHostLink = (
  archivePath: string,
  sourceEntry: string,
  dest: string,
  workspaceRoot: string | null,
  confirmedOutside = false,
) =>
  invoke<ResolvedHostLink>('mdz_resolve_host_link', {
    archivePath,
    sourceEntry,
    dest,
    workspaceRoot,
    confirmedOutside,
  });
/** Open another archive through an external link in a strictly read-only session. */
export const mdzOpenLinked = (path: string, entry?: string | null) =>
  invoke<MdzWorkspace>('mdz_open_linked', { path, entry: entry ?? null });

export const mdzOpen = (path: string, entryOverride?: string | null) =>
  invoke<MdzOpenOutcome>('mdz_open', { path, entryOverride: entryOverride ?? null });
export const mdzReadText = (archiveId: string, entry: string) =>
  invoke<string>('mdz_read_text', { archiveId, entry });
export const mdzSave = (
  archiveId: string,
  docs: { entry: string; text: string }[],
  title?: string | null,
  entryPoint?: string | null,
) => invoke<MdzSaveResult>('mdz_save', { archiveId, docs, title: title ?? null, entryPoint: entryPoint ?? null });
export const mdzClose = (archiveId: string) => invoke<void>('mdz_close', { archiveId });
export const mdzSaveAs = (archiveId: string, destPath: string) =>
  invoke<MdzWorkspace>('mdz_save_as', { archiveId, destPath });
export const mdzExportEntry = (archiveId: string, entry: string, destPath: string) =>
  invoke<number>('mdz_export_entry', { archiveId, entry, destPath });
/** Create a new Markdown document inside an open archive; returns the refreshed workspace. */
export const mdzCreateDoc = (archiveId: string, entry: string, text: string) =>
  invoke<MdzWorkspace>('mdz_create_doc', { archiveId, entry, text });
/** Delete a document or resource entry (entry point document and manifest are protected). */
export const mdzDeleteEntry = (archiveId: string, entry: string) =>
  invoke<MdzWorkspace>('mdz_delete_entry', { archiveId, entry });
/** Rename or move a document / resource inside an open archive (the entry point follows its document). */
export const mdzRenameEntry = (archiveId: string, fromEntry: string, toEntry: string) =>
  invoke<MdzWorkspace>('mdz_rename_entry', { archiveId, fromEntry, toEntry });
/** Change which Markdown document is the archive's entry point. */
export const mdzSetEntryPoint = (archiveId: string, entry: string) =>
  invoke<MdzWorkspace>('mdz_set_entry_point', { archiveId, entry });
/** Copy host files (images, styles, data…) into an open archive under the given entry paths. */
export const mdzAddFiles = (archiveId: string, files: { sourcePath: string; entry: string }[]) =>
  invoke<MdzWorkspace>('mdz_add_files', { archiveId, files });
/** Add a clipboard image (base64) directly into an open archive under an entry path. */
export const mdzAddBinary = (archiveId: string, entry: string, base64: string) =>
  invoke<MdzWorkspace>('mdz_add_binary', { archiveId, entry, base64 });
/** Create a new project-mode `.mdz` archive at `destPath` and open it. */
export const mdzNewProject = (destPath: string, title?: string | null) =>
  invoke<MdzWorkspace>('mdz_new_project', { destPath, title: title ?? null });
export const mdzPackMarkdown = (mdPath: string, destPath: string, title?: string | null) =>
  invoke<MdzWorkspace>('mdz_pack_markdown', { mdPath, destPath, title: title ?? null });
export interface DraftRecord {
  key: string;
  payload: string;
}

export const draftWrite = (key: string, payload: string) => invoke<void>('draft_write', { key, payload });
export const draftList = () => invoke<DraftRecord[]>('draft_list');
export const draftRemove = (key: string) => invoke<void>('draft_remove', { key });
export const draftClear = () => invoke<void>('draft_clear');

/** Save a clipboard image into Flowmd's temporary pending-assets area (for unsaved tabs). */
export const pendingAssetWrite = (pendingId: string, ext: string, base64: string) =>
  invoke<PendingAssetInfo>('pending_asset_write', { pendingId, ext, base64 });
/** Absolute directory that backs a pending-assets id (used after crash recovery). */
export const pendingAssetDir = (pendingId: string) => invoke<string>('pending_asset_dir', { pendingId });
/** Move referenced pending images into `<doc>.assets/` on first save, returning rename mappings. */
export const pendingAssetCommit = (pendingId: string, mdPath: string, referenced: string[]) =>
  invoke<PendingCommitResult>('pending_asset_commit', { pendingId, mdPath, referenced });
export const pendingAssetDiscard = (pendingId: string) => invoke<void>('pending_asset_discard', { pendingId });
/** Delete every pending-assets folder not listed in `activeIds` (crash-recovery boot GC). */
export const pendingAssetGc = (activeIds: string[]) => invoke<string[]>('pending_asset_gc', { activeIds });
/** Save a clipboard image straight into an already-saved document's `<doc>.assets/` folder. */
export const localAssetWrite = (mdPath: string, ext: string, base64: string) =>
  invoke<LocalAssetResult>('local_asset_write', { mdPath, ext, base64 });
/** Inspect whether deleting a `.md` should also offer to remove its unreferenced `<doc>.assets/`. */
export const fsCheckAssetCleanup = (mdPath: string, workspaceRoot?: string | null) =>
  invoke<AssetCleanupInfo>('fs_check_asset_cleanup', { mdPath, workspaceRoot: workspaceRoot ?? null });
/** Move a Markdown document or its `.assets` folder to the OS recycle bin. */
export const fsTrashPath = (path: string) => invoke<void>('fs_trash_path', { path });

export const startupFile = () => invoke<string | null>('startup_file');
export const startupFiles = () => invoke<string[]>('startup_files');
/** Drain files forwarded by a second launch (opened through file association / argv). */
export const takePendingOpenFiles = () => invoke<string[]>('take_pending_open_files');

export interface AppInfo {
  name: string;
  version: string;
  identifier: string;
  portable: boolean;
  dataDir: string | null;
  updateEndpoint: string | null;
  updateConfigured: boolean;
}

export interface UpdateInfo {
  version: string;
  notes: string | null;
  /** Release timestamp in unix seconds. */
  date: number | null;
  downloadUrl: string;
}

export interface UpdateCheckResult {
  configured: boolean;
  currentVersion: string;
  endpoint: string | null;
  update: UpdateInfo | null;
}

export interface UpdateProgress {
  phase: 'downloading' | 'verifying' | 'installing' | string;
  downloaded: number;
  total: number | null;
}

export const appInfo = () => invoke<AppInfo>('app_info');
export const updateCheck = () => invoke<UpdateCheckResult>('update_check');
export const updateDownloadAndInstall = () => invoke<void>('update_download_and_install');

/** Read a local file as base64 (for inlining images in exported HTML). */
export const fsReadBase64 = (path: string) => invoke<Base64Asset>('fs_read_base64', { path });
/** Read an open .mdz archive entry as base64 (for inlining archive images in exported HTML). */
export const mdzReadBase64 = (archiveId: string, entry: string) =>
  invoke<Base64Asset>('mdz_read_base64', { archiveId, entry });
/** Check whether Pandoc is installed (for optional Word / LaTeX export). */
export const pandocStatus = () => invoke<PandocStatus>('pandoc_status');
/** Export Markdown text through Pandoc to `.docx` or `.tex`. */
export const pandocExport = (
  markdown: string,
  destPath: string,
  format: 'docx' | 'tex',
  baseDir?: string | null,
) => invoke<PandocExportResult>('pandoc_export', { markdown, destPath, format, baseDir: baseDir ?? null });

/** URL for a resource entry inside an opened .mdz session (served by the custom protocol). */
export function mdzAssetUrl(archiveId: string, entry: string, version: number): string {
  const encoded = entry.split('/').map(encodeURIComponent).join('/');
  return `http://flowmd-asset.localhost/${encodeURIComponent(archiveId)}/${encoded}?v=${version}`;
}

/** URL for a local file on disk (asset protocol). */
export function localAssetUrl(absPath: string): string {
  return convertFileSrc(absPath);
}

/** Extract a friendly message from an unknown thrown error (Tauri errors are plain objects). */
export function errorInfo(e: unknown): AppError {
  if (e && typeof e === 'object') {
    const anyE = e as Record<string, unknown>;
    if (typeof anyE.code === 'string' && typeof anyE.message === 'string') {
      return { code: anyE.code, message: anyE.message };
    }
    if (typeof anyE.message === 'string') return { code: 'ERR_UNKNOWN', message: anyE.message };
  }
  return { code: 'ERR_UNKNOWN', message: String(e) };
}