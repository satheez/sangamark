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

interface Props {
  ydoc: Y.Doc;
  /** False for Viewers and Commenters: the text is read-only and the toolbar is hidden. */
  editable: boolean;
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
        promptLink(this.editor);
        return true;
      },
    };
  },
});

const ACTIVITY_THROTTLE_MS = 10_000;

export function DocEditor({ ydoc, editable, provider, user, initialMarkdown, onInitialMarkdownUsed, onEditor }: Props) {
  const editor = useEditor(
    {
      extensions: [
        ...contentExtensions(),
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
      },
    },
    [ydoc, provider],
  );

  useEffect(() => {
    if (editor && editor.isEditable !== editable) editor.setEditable(editable);
  }, [editor, editable]);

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
          <Toolbar editor={editor} />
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
