import type { Editor } from '@tiptap/core';
import type { EditorState } from '@tiptap/pm/state';
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { CommentAnchor } from '@sangamark/shared';
import { base64ToBytes, bytesToBase64 } from './base64';

/**
 * Comments point at text through Yjs relative positions, so the highlight
 * follows the words as people edit around them.
 */
export function selectionAnchor(editor: Editor): CommentAnchor | null {
  let { from, to } = editor.state.selection;
  if (from === to) {
    // Read-only pages (Commenters) do not move the editor's selection; use the browser's.
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode) return null;
    if (!editor.view.dom.contains(sel.anchorNode) || !editor.view.dom.contains(sel.focusNode)) return null;
    try {
      const a = editor.view.posAtDOM(sel.anchorNode, sel.anchorOffset);
      const b = editor.view.posAtDOM(sel.focusNode, sel.focusOffset);
      from = Math.min(a, b);
      to = Math.max(a, b);
    } catch {
      return null;
    }
    if (from === to) return null;
  }
  const y = ySyncPluginKey.getState(editor.state);
  if (!y?.binding) return null;
  const enc = (pos: number) =>
    bytesToBase64(Y.encodeRelativePosition(absolutePositionToRelativePosition(pos, y.type, y.binding.mapping)));
  const quote = editor.state.doc.textBetween(from, to, ' ').trim().slice(0, 500);
  return { from: enc(from), to: enc(to), quote };
}

export function resolveAnchor(state: EditorState, anchor: CommentAnchor): { from: number; to: number } | null {
  const y = ySyncPluginKey.getState(state);
  if (!y?.binding) return null;
  try {
    const dec = (b64: string) =>
      relativePositionToAbsolutePosition(y.doc, y.type, Y.decodeRelativePosition(base64ToBytes(b64)), y.binding.mapping);
    const from = dec(anchor.from);
    const to = dec(anchor.to);
    if (from === null || to === null || to <= from) return null;
    return { from, to };
  } catch {
    return null;
  }
}

export interface HighlightState {
  threads: { id: string; anchor: CommentAnchor }[];
  active: string | null;
  onSelect: (id: string) => void;
}

const key = new PluginKey('commentHighlights');

/** Highlights commented text; clicking it opens the thread. */
export const CommentHighlights = Extension.create<Record<string, never>, HighlightState>({
  name: 'commentHighlights',
  addStorage() {
    return { threads: [], active: null, onSelect: () => {} };
  },
  addProseMirrorPlugins() {
    const storage = this.storage;
    const ranges = (state: EditorState) =>
      storage.threads
        .map((t) => ({ id: t.id, range: resolveAnchor(state, t.anchor) }))
        .filter((t): t is { id: string; range: { from: number; to: number } } => !!t.range);
    return [
      new Plugin({
        key,
        props: {
          decorations(state) {
            const decos = ranges(state).map(({ id, range }) =>
              Decoration.inline(range.from, range.to, {
                class: `comment-mark${storage.active === id ? ' active' : ''}`,
                'data-thread': id,
              }),
            );
            return DecorationSet.create(state.doc, decos);
          },
          handleClick(view, pos) {
            const hit = ranges(view.state).find((t) => pos >= t.range.from && pos <= t.range.to);
            if (hit) storage.onSelect(hit.id);
            return false;
          },
        },
      }),
    ];
  },
});

/** Redraws highlights after the thread list or active thread changes. */
export function refreshHighlights(editor: Editor) {
  editor.view.dispatch(editor.state.tr.setMeta(key, true));
}
