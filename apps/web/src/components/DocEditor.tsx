import { useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { Extension } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import Image from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Placeholder } from '@tiptap/extensions';
import { Markdown } from '@tiptap/markdown';
import * as Y from 'yjs';
import { api, errorMessage } from '../lib/api';
import { bytesToBase64 } from '../lib/base64';
import { Toolbar, promptLink } from './Toolbar';

export type SaveState = 'saved' | 'unsaved' | 'saving' | 'error';

interface Props {
  docId: string;
  ydoc: Y.Doc;
  /** Markdown to load into a brand-new, empty document (from an import). */
  initialMarkdown?: string | null;
  onInitialMarkdownUsed?: () => void;
  onSaveState: (state: SaveState, detail?: string) => void;
  onSaved: (updatedAt: string | null) => void;
  onEditor?: (editor: Editor | null) => void;
}

const SAVE_DELAY_MS = 800;

/** Ctrl/⌘+K opens the link prompt, as in Google Docs. */
const LinkShortcut = Extension.create({
  name: 'linkShortcut',
  addKeyboardShortcuts() {
    return {
      'Mod-k': () => {
        promptLink(this.editor);
        return true;
      },
    };
  },
});

export function DocEditor({ docId, ydoc, initialMarkdown, onInitialMarkdownUsed, onSaveState, onSaved, onEditor }: Props) {
  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({
          undoRedo: false, // Yjs keeps the undo history
          link: { openOnClick: false, autolink: true, defaultProtocol: 'https' },
        }),
        Collaboration.configure({ document: ydoc }),
        Placeholder.configure({ placeholder: 'Start writing…' }),
        TaskList,
        TaskItem.configure({ nested: true }),
        TableKit.configure({ table: { resizable: true } }),
        Image,
        Markdown,
        LinkShortcut,
      ],
      editorProps: {
        attributes: { class: 'doc-content', spellcheck: 'true', 'aria-label': 'Document text' },
      },
    },
    [ydoc],
  );

  useEffect(() => {
    onEditor?.(editor);
    return () => onEditor?.(null);
  }, [editor, onEditor]);

  // Load imported Markdown once, only into an empty document.
  const importedRef = useRef(false);
  useEffect(() => {
    if (!editor || !initialMarkdown || importedRef.current) return;
    importedRef.current = true;
    if (editor.isEmpty) editor.commands.setContent(initialMarkdown, { contentType: 'markdown' });
    onInitialMarkdownUsed?.();
  }, [editor, initialMarkdown, onInitialMarkdownUsed]);

  // Save shortly after each change; flush when leaving the page.
  const callbacks = useRef({ onSaveState, onSaved });
  callbacks.current = { onSaveState, onSaved };
  useEffect(() => {
    if (!editor) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dirty = false;
    let inFlight: Promise<void> | null = null;

    const save = async (keepalive = false): Promise<void> => {
      if (inFlight) {
        await inFlight;
        if (!dirty) return;
      }
      dirty = false;
      callbacks.current.onSaveState('saving');
      const body = { update: bytesToBase64(Y.encodeStateAsUpdate(ydoc)), markdown: editor.getMarkdown() };
      inFlight = (async () => {
        try {
          const res = await api<{ updatedAt: string | null }>(`/api/docs/${docId}`, { method: 'PUT', body, keepalive });
          if (!dirty) callbacks.current.onSaveState('saved');
          callbacks.current.onSaved(res.updatedAt);
        } catch (err) {
          dirty = true;
          callbacks.current.onSaveState('error', errorMessage(err));
          clearTimeout(timer);
          timer = setTimeout(() => void save(), 5000); // retry
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    };

    const onUpdate = () => {
      dirty = true;
      callbacks.current.onSaveState('unsaved');
      clearTimeout(timer);
      timer = setTimeout(() => void save(), SAVE_DELAY_MS);
    };
    const onHide = () => {
      if (dirty) void save(true);
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirty || inFlight) e.preventDefault();
    };

    ydoc.on('update', onUpdate);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      ydoc.off('update', onUpdate);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('beforeunload', onBeforeUnload);
      clearTimeout(timer);
      if (dirty) void save(true);
    };
  }, [editor, ydoc, docId]);

  if (!editor) return null;
  return (
    <>
      <div className="toolbar-wrap">
        <Toolbar editor={editor} />
      </div>
      <div className="canvas" onMouseDown={(e) => {
        // Clicking the grey area around the page puts the cursor at the end, like Docs.
        if (e.target === e.currentTarget) {
          e.preventDefault();
          editor.commands.focus('end');
        }
      }}>
        <div className="page">
          <EditorContent editor={editor} />
        </div>
      </div>
    </>
  );
}
