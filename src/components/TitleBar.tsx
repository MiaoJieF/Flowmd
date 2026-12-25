import { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Icon } from './Icon';

interface TitleBarProps {
  title: string;
  dirty?: boolean;
  readOnly?: boolean;
  /** Immersive reading mode shows a persistent exit action in the titlebar. */
  reading?: boolean;
  onExitReading?: () => void;
}

/**
 * 自绘无边框标题栏：石墨黑 F 应用图标 + 文档标题 + 原生风格窗口控制按钮。
 * 拖动与双击最大化由 `data-tauri-drag-region` 处理（窗口在 tauri.conf.json 中关闭 decorations）。
 */
export function TitleBar({ title, dirty, readOnly, reading, onExitReading }: TitleBarProps) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const sync = () => {
      win
        .isMaximized()
        .then((value) => {
          if (!disposed) setMaximized(value);
        })
        .catch(() => undefined);
    };
    sync();
    win
      .onResized(sync)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const minimize = () => {
    getCurrentWindow()
      .minimize()
      .catch(() => undefined);
  };
  const toggleMaximize = () => {
    getCurrentWindow()
      .toggleMaximize()
      .catch(() => undefined);
  };
  const close = () => {
    getCurrentWindow()
      .close()
      .catch(() => undefined);
  };

  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="titlebar-brand" data-tauri-drag-region>
        <span className="app-logo titlebar-logo" aria-hidden="true">
          F
        </span>
        <span className="titlebar-name">Flowmd</span>
        {title && (
          <>
            <span className="titlebar-sep" aria-hidden="true" />
            <span className="titlebar-doc" title={title}>
              {dirty && <span className="titlebar-dirty" aria-label="有未保存的修改" />}
              {readOnly && <span className="titlebar-ro">只读</span>}
              <span className="titlebar-doc-text">{title}</span>
            </span>
          </>
        )}
      </div>

      {reading && onExitReading && (
        <button
          type="button"
          className="titlebar-read-exit"
          title="退出阅读模式（Esc）"
          onClick={onExitReading}
        >
          <Icon name="book" size={13} />
          <span>退出阅读</span>
          <kbd>Esc</kbd>
        </button>
      )}

      <div className="window-controls">
        <button type="button" className="win-btn win-min" aria-label="最小化" title="最小化" onClick={minimize}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2 6h8" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
          </svg>
        </button>
        <button
          type="button"
          className="win-btn win-max"
          aria-label={maximized ? '还原' : '最大化'}
          title={maximized ? '还原' : '最大化'}
          onClick={toggleMaximize}
        >
          {maximized ? (
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <rect x="2.3" y="3.7" width="5.8" height="5.8" rx="0.8" fill="none" stroke="currentColor" strokeWidth="1.05" />
              <path d="M4.1 3.7V2.9c0-.45.35-.8.8-.8h4.2c.45 0 .8.35.8.8v4.2c0 .45-.35.8-.8.8h-.8" fill="none" stroke="currentColor" strokeWidth="1.05" strokeLinecap="round" />
            </svg>
          ) : (
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <rect x="2.3" y="2.3" width="7.4" height="7.4" rx="0.8" fill="none" stroke="currentColor" strokeWidth="1.05" />
            </svg>
          )}
        </button>
        <button type="button" className="win-btn win-close" aria-label="关闭" title="关闭" onClick={close}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.6 2.6l6.8 6.8M9.4 2.6L2.6 9.4" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
          </svg>
        </button>
      </div>
    </header>
  );
}