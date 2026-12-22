import { useEffect, useRef } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { Extension } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { Placeholder } from '@tiptap/extensions';
import { Markdown } from '@tiptap/markdown';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type * as Y from 'yjs';
import { contentExtensions, DOC_FIELD } from '@sangamark/editor';
import { Toolbar, promptLink } from './Toolbar';
import { CommentHighlights } from '../lib/anchors';
import { openExternal, serverUrl } from '../lib/platform';
import { uploadImage } from '../lib/images';

interface Props {
  docId?: string;
  ydoc: Y.Doc;
  /** False for Viewers and Commenters: the text is read-only and the toolbar is hidden. */
  editable: boolean;
  /** Put the cursor in the text as soon as the editor is ready. */
  focusOnReady?: boolean;
  /** Absent when a desktop app opens its offline copy. */
  provider: HocuspocusProvider | null;
  user: { name: string; color: string };
  /** Markdown to load into a brand-new, empty document (from an import). */
  initialMarkdown?: string | null;
  onInitialMarkdownUsed?: () => void;
  onEditor?: (editor: Editor | null) => void;
}

/** Ctrl/⌘+K opens the link prompt, as in Google Docs. */
const LinkShortcut = Extension.create({
  name: 'linkShortcut',
  addKeyboardShortcuts() {
    return {
      'Mod-k': () => {
        void promptLink(this.editor);
        return true;
      },
    };
  },
});

const ACTIVITY_THROTTLE_MS = 10_000;

export function DocEditor({ docId, ydoc, editable, focusOnReady, provider, user, initialMarkdown, onInitialMarkdownUsed, onEditor }: Props) {
  const editor = useEditor(
    {
      extensions: [
        ...contentExtensions({ imageBase: serverUrl() || undefined }),
        Collaboration.configure({ document: ydoc, field: DOC_FIELD }),
        ...(provider ? [CollaborationCaret.configure({ provider, user })] : []),
        Placeholder.configure({ placeholder: 'Start writing…' }),
        Markdown,
        LinkShortcut,
        CommentHighlights,
      ],
      editable,
      editorProps: {
        attributes: { class: 'doc-content', spellcheck: 'true', 'aria-label': 'Document text' },
        handleDOMEvents: {
          // Links open with a click when reading, and with Ctrl/⌘+click when editing.
          click: (view, event) => {
            const link = (event.target as HTMLElement).closest?.('a[href]') as HTMLAnchorElement | null;
            if (!link || (view.editable && !event.metaKey && !event.ctrlKey)) return false;
            event.preventDefault();
            openExternal(link.href);
            return true;
          },
        },
        // Pasted or dropped image files upload to the server and go in where they landed.
        handlePaste: (view, event) => {
          const files = [...(event.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
          if (!files.length || !docId) return false;
          for (const f of files) void uploadImage(docId, f).then((src) => src && view.dispatch(view.state.tr.replaceSelectionWith(view.state.schema.nodes.image!.create({ src }))));
          return true;
        },
        handleDrop: (view, event) => {
          const files = [...(event.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/'));
          if (!files.length || !docId) return false;
          event.preventDefault();
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.from;
          for (const f of files) void uploadImage(docId, f).then((src) => src && view.dispatch(view.state.tr.insert(pos, view.state.schema.nodes.image!.create({ src }))));
          return true;
        },
      },
    },
    [ydoc, provider],
  );

  useEffect(() => {
    if (editor && editor.isEditable !== editable) editor.setEditable(editable);
  }, [editor, editable]);

  useEffect(() => {
    if (editor && focusOnReady && editable) editor.commands.focus('end');
  }, [editor, focusOnReady, editable]);

  useEffect(() => {
    onEditor?.(editor);
    return () => onEditor?.(null);
  }, [editor, onEditor]);

  // Load imported Markdown once, only into an empty document.
  const importedRef = useRef(false);
  useEffect(() => {
    if (!editor || !editable || !initialMarkdown || importedRef.current) return;
    importedRef.current = true;
    if (editor.isEmpty) editor.commands.setContent(initialMarkdown, { contentType: 'markdown' });
    onInitialMarkdownUsed?.();
  }, [editor, editable, initialMarkdown, onInitialMarkdownUsed]);

  // Tell the others when this person last typed, so they show as editing or just viewing.
  useEffect(() => {
    if (!editor || !provider) return;
    let last = 0;
    const mark = () => {
      const now = Date.now();
      if (now - last < ACTIVITY_THROTTLE_MS) return;
      last = now;
      provider.setAwarenessField('activeAt', now);
    };
    editor.on('update', mark);
    return () => {
      editor.off('update', mark);
    };
  }, [editor, provider]);

  if (!editor) return null;
  return (
    <>
      {editable && (
        <div className="toolbar-wrap">
          <Toolbar editor={editor} docId={docId} />
        </div>
      )}
      <div
        className="canvas"
        onMouseDown={(e) => {
          // Clicking the grey area around the page puts the cursor at the end, like Docs.
          if (editable && e.target === e.currentTarget) {
            e.preventDefault();
            editor.commands.focus('end');
          }
        }}
      >
        <div className="page">
          <EditorContent editor={editor} />
        </div>
      </div>
    </>
  );
}
