import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Icon } from './Icon';
import {
  appInfo,
  errorInfo,
  updateCheck,
  updateDownloadAndInstall,
  type AppInfo,
  type UpdateInfo,
  type UpdateProgress,
} from '../lib/api';
import {
  ACCENT_OPTIONS,
  EDITOR_FONT_OPTIONS,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  FONT_SIZE_STEP,
  PREVIEW_FONT_OPTIONS,
  THEME_OPTIONS,
  WIDTH_OPTIONS,
  clampFontSize,
  type Settings,
} from '../lib/settings';

type SettingsPatch = Partial<Settings> | ((prev: Settings) => Partial<Settings>);

interface Props {
  settings: Settings;
  onChange: (patch: SettingsPatch) => void;
  onReset: () => void;
  onClose: () => void;
  boxRef?: RefObject<HTMLDivElement | null>;
}

type UpdatePhase = 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'verifying' | 'installing' | 'error';

const UPDATE_PROGRESS_EVENT = 'flowmd://update-progress';

function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function fmtDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function SettingsDialog({ settings, onChange, onReset, onClose, boxRef }: Props) {
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => onChange({ [key]: value } as Partial<Settings>);
  // Relative steps use the functional form so rapid clicks never read a stale size.
  const stepFont = (delta: number) => onChange((prev) => ({ fontSize: clampFontSize(prev.fontSize + delta) }));

  const [info, setInfo] = useState<AppInfo | null>(null);
  const [phase, setPhase] = useState<UpdatePhase>('idle');
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [progress, setProgress] = useState<{ downloaded: number; total: number | null } | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'verifying' || phase === 'installing';

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    appInfo()
      .then((res) => {
        if (!cancelled) setInfo(res);
      })
      .catch(() => undefined);
    listen<UpdateProgress>(UPDATE_PROGRESS_EVENT, (ev) => {
      if (cancelled) return;
      const p = ev.payload;
      if (p.phase === 'downloading') {
        setProgress({ downloaded: p.downloaded, total: p.total });
        setPhase('downloading');
      } else if (p.phase === 'verifying') {
        setPhase('verifying');
      } else if (p.phase === 'installing') {
        setPhase('installing');
      }
    })
      .then((un) => {
        if (cancelled) un();
        else unlisten = un;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const handleCheck = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setPhase('checking');
    setUpdateError(null);
    setUpdate(null);
    setProgress(null);
    try {
      const res = await updateCheck();
      setInfo((prev) =>
        prev
          ? {
              ...prev,
              version: res.currentVersion,
              updateConfigured: res.configured,
              updateEndpoint: res.endpoint,
            }
          : prev,
      );
      if (res.update) {
        setUpdate(res.update);
        setPhase('available');
      } else {
        setPhase(res.configured ? 'latest' : 'idle');
      }
    } catch (e) {
      setUpdateError(errorInfo(e).message);
      setPhase('error');
    } finally {
      busyRef.current = false;
    }
  };

  const handleInstall = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setUpdateError(null);
    setProgress({ downloaded: 0, total: null });
    setPhase('downloading');
    try {
      await updateDownloadAndInstall();
      // On Windows the app exits while the installer runs; reaching here means
      // installation was handed off without the process closing.
      setPhase('installing');
    } catch (e) {
      setUpdateError(errorInfo(e).message);
      setPhase('error');
    } finally {
      busyRef.current = false;
    }
  };

  const percent =
    progress && progress.total && progress.total > 0
      ? Math.max(0, Math.min(100, Math.round((progress.downloaded / progress.total) * 100)))
      : null;

  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal settings" role="dialog" aria-modal="true" aria-label="设置" ref={boxRef}>
        <div className="modal-head">
          <span className="modal-icon info">
            <Icon name="settings" size={15} />
          </span>
          <h3>设置</h3>
          <button type="button" className="icon-btn" aria-label="关闭设置" title="关闭（Esc）" onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </div>

        <div className="modal-body settings-body">
          <section className="set-section">
            <div className="set-title">外观</div>
            <div className="theme-grid" role="group" aria-label="主题">
              {THEME_OPTIONS.map((opt) => {
                const active = settings.theme === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`theme-card${active ? ' on' : ''}`}
                    aria-pressed={active}
                    data-theme-option={opt.value}
                    onClick={() => set('theme', opt.value)}
                  >
                    <span className={`theme-preview tp-${opt.value}`} aria-hidden="true">
                      <i className="tp-side" />
                      <i className="tp-main" />
                      <i className="tp-line" />
                    </span>
                    <span className="theme-label">{opt.label}</span>
                    {active && (
                      <span className="set-check" aria-hidden="true">
                        <Icon name="check" size={11} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="set-row">
              <div className="set-label">
                强调色
                <span className="set-desc">按钮、链接与选中状态的着色</span>
              </div>
              <div className="accent-row" role="group" aria-label="强调色">
                {ACCENT_OPTIONS.map((a) => {
                  const active = settings.accent === a.value;
                  return (
                    <button
                      key={a.value}
                      type="button"
                      className={`accent-dot${active ? ' on' : ''}`}
                      style={{ background: a.color } as CSSProperties}
                      title={a.label}
                      aria-label={a.label}
                      aria-pressed={active}
                      data-accent-option={a.value}
                      onClick={() => set('accent', a.value)}
                    >
                      {active && <Icon name="check" size={11} />}
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="set-section">
            <div className="set-title">编辑器</div>
            <div className="set-row">
              <div className="set-label">
                字号
                <span className="set-desc">编辑区与预览共用 · {FONT_SIZE_MIN}–{FONT_SIZE_MAX}px</span>
              </div>
              <div className="size-ctl">
                <button
                  type="button"
                  className="step-btn"
                  aria-label="减小字号"
                  onClick={() => stepFont(-FONT_SIZE_STEP)}
                >
                  −
                </button>
                <input
                  type="range"
                  min={FONT_SIZE_MIN}
                  max={FONT_SIZE_MAX}
                  step={FONT_SIZE_STEP}
                  value={settings.fontSize}
                  aria-label="字号"
                  onChange={(e) => set('fontSize', clampFontSize(Number(e.target.value)))}
                />
                <button
                  type="button"
                  className="step-btn"
                  aria-label="增大字号"
                  onClick={() => stepFont(FONT_SIZE_STEP)}
                >
                  +
                </button>
                <span className="size-val">{settings.fontSize}px</span>
              </div>
            </div>
            <div className="set-row">
              <div className="set-label">编辑器字体</div>
              <select
                className="set-select"
                aria-label="编辑器字体"
                value={settings.editorFont}
                onChange={(e) => set('editorFont', e.target.value as Settings['editorFont'])}
              >
                {EDITOR_FONT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="set-row">
              <div className="set-label">
                显示行号
                <span className="set-desc">源码与分栏模式下显示行号</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.lineNumbers}
                aria-label="显示行号"
                className={`set-switch${settings.lineNumbers ? ' on' : ''}`}
                onClick={() => set('lineNumbers', !settings.lineNumbers)}
              >
                <span />
              </button>
            </div>
          </section>

          <section className="set-section">
            <div className="set-title">写作与保存</div>
            <div className="set-row">
              <div className="set-label">
                焦点模式
                <span className="set-desc">淡化当前段落以外的内容，专注正在写的那一段（F8）</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.focusMode}
                aria-label="焦点模式"
                data-setting="focusMode"
                className={`set-switch${settings.focusMode ? ' on' : ''}`}
                onClick={() => set('focusMode', !settings.focusMode)}
              >
                <span />
              </button>
            </div>
            <div className="set-row">
              <div className="set-label">
                打字机模式
                <span className="set-desc">光标所在行始终保持在编辑区垂直中央（F9）</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.typewriterMode}
                aria-label="打字机模式"
                data-setting="typewriterMode"
                className={`set-switch${settings.typewriterMode ? ' on' : ''}`}
                onClick={() => set('typewriterMode', !settings.typewriterMode)}
              >
                <span />
              </button>
            </div>
            <div className="set-row">
              <div className="set-label">
                自动保存
                <span className="set-desc">停止输入约 1.5 秒后自动保存已命名的 .md 文档；.mdz 归档与未命名草稿仍需手动保存</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.autoSave}
                aria-label="自动保存"
                data-setting="autoSave"
                className={`set-switch${settings.autoSave ? ' on' : ''}`}
                onClick={() => set('autoSave', !settings.autoSave)}
              >
                <span />
              </button>
            </div>
          </section>

          <section className="set-section">
            <div className="set-title">预览与内容</div>
            <div className="set-row">
              <div className="set-label">正文字体</div>
              <select
                className="set-select"
                aria-label="正文字体"
                value={settings.previewFont}
                onChange={(e) => set('previewFont', e.target.value as Settings['previewFont'])}
              >
                {PREVIEW_FONT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="set-row">
              <div className="set-label">
                内容宽度
                <span className="set-desc">宽屏下正文的最大宽度；分栏时自动适应面板</span>
              </div>
              <div className="seg settings-seg" role="group" aria-label="内容宽度">
                {WIDTH_OPTIONS.map((w) => (
                  <button
                    key={w.value}
                    type="button"
                    title={w.hint}
                    className={`seg-btn${settings.contentWidth === w.value ? ' on' : ''}`}
                    aria-pressed={settings.contentWidth === w.value}
                    data-width-option={w.value}
                    onClick={() => set('contentWidth', w.value)}
                  >
                    {w.label}
                  </button>
                ))}
              </div>
            </div>
          </section>

          <p className="set-foot-note">设置会立即生效并保存在本机，重启后保留。「恢复默认」只重置外观、排版与写作偏好，不影响文档内容。</p>

          <section className="set-section about-section">
            <div className="set-title">关于与更新</div>
            <div className="about-card">
              <span className="about-logo" aria-hidden="true">
                F
              </span>
              <div className="about-meta">
                <div className="about-name">
                  Flowmd
                  <span className="about-ver">{info ? `v${info.version}` : '读取中…'}</span>
                  {info?.portable && <span className="about-tag">便携版</span>}
                </div>
                <div className="set-desc about-path" title={info?.dataDir ?? undefined}>
                  {info?.portable
                    ? `便携模式 · 数据保存在程序目录（${info.dataDir ?? 'FlowmdData'}）`
                    : info?.dataDir
                      ? `安装版 · 数据目录：${info.dataDir}`
                      : '本地优先的 Markdown 编辑器'}
                </div>
              </div>
            </div>

            <div className="set-row update-row">
              <div className="set-label">
                软件更新
                <span className="set-desc" data-update-status={phase}>
                  {!info
                    ? '正在读取版本信息…'
                    : phase === 'idle'
                      ? info.updateConfigured
                        ? '点击检查是否有新版本'
                        : '当前构建未配置更新源'
                      : phase === 'checking'
                        ? '正在连接更新源检查新版本…'
                        : phase === 'latest'
                          ? '已是最新版本'
                          : phase === 'available'
                            ? `发现新版本 v${update?.version}（当前 v${info.version}）`
                            : phase === 'downloading'
                              ? progress
                                ? progress.total
                                  ? `正在下载 ${fmtSize(progress.downloaded)} / ${fmtSize(progress.total)}`
                                  : `正在下载 ${fmtSize(progress.downloaded)}`
                                : '正在下载更新包…'
                              : phase === 'verifying'
                                ? '下载完成，正在校验更新签名…'
                                : phase === 'installing'
                                  ? '已通过签名校验，正在启动安装程序…'
                                  : '检查或安装更新时出错，可重试'}
                </span>
              </div>
              <div className="update-actions">
                {phase === 'available' ? (
                  <button
                    type="button"
                    className="btn primary btn-sm"
                    data-update-action="install"
                    onClick={() => void handleInstall()}
                  >
                    <Icon name="download" size={13} />
                    下载并安装
                  </button>
                ) : busy ? (
                  <button type="button" className="btn btn-sm" disabled>
                    <Icon name="refresh" size={13} />
                    请稍候…
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-update-action="check"
                    disabled={!info || !info.updateConfigured}
                    onClick={() => void handleCheck()}
                  >
                    <Icon name="refresh" size={13} />
                    {phase === 'error' ? '重试' : '检查更新'}
                  </button>
                )}
              </div>
            </div>

            {update && (phase === 'available' || phase === 'downloading' || phase === 'verifying' || phase === 'installing') && (
              <div className="update-card">
                <div className="update-card-head">
                  <span className="update-ver">v{update.version}</span>
                  {update.date != null && <span className="update-date">发布于 {fmtDate(update.date)}</span>}
                </div>
                {update.notes && update.notes.trim() && <div className="update-notes">{update.notes.trim()}</div>}
              </div>
            )}

            {(phase === 'downloading' || phase === 'verifying' || phase === 'installing') && (
              <div className="update-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
                <div className="update-bar">
                  <span
                    className={phase === 'downloading' && percent == null ? 'indeterminate' : ''}
                    style={{ width: phase === 'downloading' ? `${percent ?? 22}%` : '100%' }}
                  />
                </div>
                {percent != null && phase === 'downloading' && <span className="update-pct">{percent}%</span>}
              </div>
            )}

            {updateError && (
              <p className="update-error" role="alert">
                {updateError}
              </p>
            )}

            <p className="set-foot-note">
              更新包由内置公钥验签后才会安装；安装程序会覆盖当前版本并自动重启 Flowmd。
              {info?.updateConfigured && info.updateEndpoint && (
                <>
                  <br />
                  更新源：{info.updateEndpoint}
                </>
              )}
            </p>
          </section>
        </div>

        <div className="modal-actions settings-actions">
          <button type="button" className="btn" onClick={onReset}>
            恢复默认
          </button>
          <span className="tb-spacer" />
          <button type="button" className="btn primary" data-primary="true" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}