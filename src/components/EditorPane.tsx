import { useEffect, useMemo, useRef } from 'react';
import type { EditorView } from '@codemirror/view';
import { applyEditorModes, createEditor, type EditorCallbacks } from '../lib/editor';

interface EditorPaneProps {
  text: string;
  live: boolean;
  lineNumbers: boolean;
  focusMode: boolean;
  typewriterMode: boolean;
  readOnly?: boolean;
  callbacks: EditorCallbacks;
  onView: (view: EditorView | null) => void;
}

/**
 * Hosts the single CodeMirror view for the active tab.
 * Mounted with `key={tab.id}` so switching tabs creates a fresh view from the tab's text.
 */
export function EditorPane({ text, live, lineNumbers, focusMode, typewriterMode, readOnly = false, callbacks, onView }: EditorPaneProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const cbRef = useRef(callbacks);
  cbRef.current = callbacks;
  const initial = useRef({ text, live, lineNumbers, focusMode, typewriterMode, readOnly });

  const stableCallbacks = useMemo<EditorCallbacks>(
    () => ({
      onChange: (t) => cbRef.current.onChange(t),
      onCursor: (l, c) => cbRef.current.onCursor(l, c),
      onScroll: () => cbRef.current.onScroll(),
      onOpenLink: (a) => cbRef.current.onOpenLink(a),
      getRenderContext: () => cbRef.current.getRenderContext(),
      onPasteImages: (files) => cbRef.current.onPasteImages(files),
    }),
    [],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = createEditor(host, {
      text: initial.current.text,
      live: initial.current.live,
      lineNumbers: initial.current.lineNumbers,
      focusMode: initial.current.focusMode,
      typewriterMode: initial.current.typewriterMode,
      readOnly: initial.current.readOnly,
      callbacks: stableCallbacks,
    });
    viewRef.current = view;
    onView(view);
    // Give the editor keyboard focus as soon as the tab mounts so typing works immediately.
    const raf = window.requestAnimationFrame(() => {
      if (viewRef.current === view) view.focus();
    });
    return () => {
      window.cancelAnimationFrame(raf);
      onView(null);
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (viewRef.current) applyEditorModes(viewRef.current, { live, lineNumbers, focusMode, typewriterMode, readOnly });
  }, [live, lineNumbers, focusMode, typewriterMode, readOnly]);

  // Sync text when it is replaced from outside the editor (e.g. reloading an
  // externally modified file, or switching back to a clean tab). Typing is a
  // no-op here because the doc already equals `text`.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (view.state.doc.toString() === text) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
    });
  }, [text]);

  return <div className={`editor-host${focusMode ? ' focus-mode' : ''}${typewriterMode ? ' typewriter-mode' : ''}`} ref={hostRef} />;
}