import type { AnyExtension } from '@tiptap/core';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { MarkdownManager } from '@tiptap/markdown';
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';

/** Name of the Yjs XML fragment that holds a document's body. */
export const DOC_FIELD = 'default';

/**
 * The document model: every node and mark a document can hold.
 * The web editor adds its own UI extensions (collaboration, placeholder) on top.
 */
export function contentExtensions(opts: { imageBase?: string } = {}): AnyExtension[] {
  // Uploaded images are stored as /files/... and shown from the team server (the desktop apps load from elsewhere).
  const ImageWithBase = opts.imageBase
    ? Image.extend({
        renderHTML({ HTMLAttributes }) {
          const src = String(HTMLAttributes.src ?? '');
          return ['img', { ...HTMLAttributes, src: src.startsWith('/files/') ? `${opts.imageBase}${src}` : src }];
        },
      })
    : Image;
  return [
    StarterKit.configure({
      undoRedo: false, // Yjs keeps the undo history
      link: { openOnClick: false, autolink: true, defaultProtocol: 'https' },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ table: { resizable: true } }),
    ImageWithBase,
  ];
}

let manager: MarkdownManager | null = null;
function markdownManager(): MarkdownManager {
  if (!manager) {
    const exts = contentExtensions();
    getSchema(exts); // validates the extension set
    manager = new MarkdownManager({ extensions: exts });
  }
  return manager;
}

/** Renders a document stored in Yjs as Markdown. */
export function ydocToMarkdown(ydoc: Y.Doc): string {
  const json = yXmlFragmentToProsemirrorJSON(ydoc.getXmlFragment(DOC_FIELD));
  return markdownManager().serialize(json);
}
