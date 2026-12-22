import { useRef, type ReactNode } from 'react';
import { uploadImage } from '../lib/images';
import { useMenu } from './Menu';
import { useEditorState, type Editor } from '@tiptap/react';
import {
  Bold,
  Code,
  Columns3,
  Heading,
  Image as ImageIcon,
  Italic,
  Link as LinkIcon,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Quote,
  Redo2,
  RemoveFormatting,
  Rows3,
  SquareCode,
  Strikethrough,
  Table as TableIcon,
  Trash2,
  Underline,
  Undo2,
} from 'lucide-react';
import { promptDialog } from './Dialogs';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const mod = isMac ? '⌘' : 'Ctrl+';

function Btn({
  label,
  shortcut,
  active,
  disabled,
  onClick,
  children,
}: {
  label: string;
  shortcut?: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const title = shortcut ? `${label} (${shortcut})` : label;
  return (
    <button
      type="button"
      className={`tb-btn${active ? ' active' : ''}`}
      title={title}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()} // keep the editor's selection
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** Asks for a link address; an empty answer removes the link. */
export async function promptLink(editor: Editor) {
  const current = editor.getAttributes('link').href as string | undefined;
  const url = await promptDialog({
    title: current ? 'Edit link' : 'Add link',
    label: current ? 'Link address (leave empty to remove the link)' : 'Link address',
    value: current ?? '',
    placeholder: 'https://example.com',
    confirmLabel: 'Save',
    allowEmpty: true,
  });
  if (url === null) return;
  const chain = editor.chain().focus().extendMarkRange('link');
  const address = url.trim();
  if (address === '') chain.unsetLink().run();
  else chain.setLink({ href: /^[a-z][a-z0-9+.-]*:/i.test(address) ? address : `https://${address}` }).run();
}

const Sep = () => <span className="tb-sep" aria-hidden="true" />;

export function Toolbar({ editor, docId }: { editor: Editor; docId?: string }) {
  const imageMenu = useMenu();
  const fileInput = useRef<HTMLInputElement>(null);
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      block: e.isActive('heading', { level: 1 })
        ? 'h1'
        : e.isActive('heading', { level: 2 })
          ? 'h2'
          : e.isActive('heading', { level: 3 })
            ? 'h3'
            : 'p',
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      link: e.isActive('link'),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      task: e.isActive('taskList'),
      quote: e.isActive('blockquote'),
      codeBlock: e.isActive('codeBlock'),
      table: e.isActive('table'),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });

  const chain = () => editor.chain().focus();

  function setBlock(value: string) {
    if (value === 'p') chain().setParagraph().run();
    else chain().toggleHeading({ level: Number(value.slice(1)) as 1 | 2 | 3 }).run();
  }

  const editLink = () => void promptLink(editor);

  async function addImage() {
    const url = await promptDialog({ title: 'Image from the web', label: 'Image address', placeholder: 'https://example.com/photo.png', confirmLabel: 'Add' });
    if (url && /^https?:\/\//i.test(url.trim())) chain().setImage({ src: url.trim() }).run();
  }

  return (
    <div className="toolbar" role="toolbar" aria-label="Formatting">
      <Btn label="Undo" shortcut={`${mod}Z`} disabled={!s.canUndo} onClick={() => chain().undo().run()}>
        <Undo2 size={17} />
      </Btn>
      <Btn label="Redo" shortcut={isMac ? '⇧⌘Z' : 'Ctrl+Y'} disabled={!s.canRedo} onClick={() => chain().redo().run()}>
        <Redo2 size={17} />
      </Btn>
      <Sep />
      <label className="tb-select" title="Text style">
        <Heading size={15} aria-hidden="true" />
        <select value={s.block} onChange={(e) => setBlock(e.target.value)} aria-label="Text style">
          <option value="p">Normal text</option>
          <option value="h1">Heading 1</option>
          <option value="h2">Heading 2</option>
          <option value="h3">Heading 3</option>
        </select>
      </label>
      <Sep />
      <Btn label="Bold" shortcut={`${mod}B`} active={s.bold} onClick={() => chain().toggleBold().run()}>
        <Bold size={17} />
      </Btn>
      <Btn label="Italic" shortcut={`${mod}I`} active={s.italic} onClick={() => chain().toggleItalic().run()}>
        <Italic size={17} />
      </Btn>
      <Btn label="Underline" shortcut={`${mod}U`} active={s.underline} onClick={() => chain().toggleUnderline().run()}>
        <Underline size={17} />
      </Btn>
      <Btn label="Strikethrough" shortcut={isMac ? '⇧⌘S' : 'Ctrl+Shift+S'} active={s.strike} onClick={() => chain().toggleStrike().run()}>
        <Strikethrough size={17} />
      </Btn>
      <Btn label="Inline code" shortcut={`${mod}E`} active={s.code} onClick={() => chain().toggleCode().run()}>
        <Code size={17} />
      </Btn>
      <Btn label="Link" shortcut={`${mod}K`} active={s.link} onClick={editLink}>
        <LinkIcon size={17} />
      </Btn>
      <Sep />
      <Btn label="Bulleted list" active={s.bullet} onClick={() => chain().toggleBulletList().run()}>
        <List size={17} />
      </Btn>
      <Btn label="Numbered list" active={s.ordered} onClick={() => chain().toggleOrderedList().run()}>
        <ListOrdered size={17} />
      </Btn>
      <Btn label="Checklist" active={s.task} onClick={() => chain().toggleTaskList().run()}>
        <ListChecks size={17} />
      </Btn>
      <Btn label="Quote" active={s.quote} onClick={() => chain().toggleBlockquote().run()}>
        <Quote size={17} />
      </Btn>
      <Btn label="Code block" active={s.codeBlock} onClick={() => chain().toggleCodeBlock().run()}>
        <SquareCode size={17} />
      </Btn>
      <Sep />
      <Btn label="Insert table" onClick={() => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>
        <TableIcon size={17} />
      </Btn>
      <Btn
        label="Insert image"
        onClick={() => {
          const el = document.querySelector('[aria-label="Insert image"]') as HTMLElement | null;
          const r = el?.getBoundingClientRect();
          imageMenu.openAt(r?.left ?? 0, (r?.bottom ?? 0) + 4);
        }}
      >
        <ImageIcon size={17} />
      </Btn>
      {imageMenu.render([
        ...(docId ? [{ label: 'Upload from computer', onSelect: () => fileInput.current?.click() }] : []),
        { label: 'By address (URL)', onSelect: addImage },
      ])}
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        hidden
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file || !docId) return;
          const src = await uploadImage(docId, file);
          if (src) chain().setImage({ src }).run();
        }}
      />
      <Btn label="Divider line" onClick={() => chain().setHorizontalRule().run()}>
        <Minus size={17} />
      </Btn>
      <Btn label="Clear formatting" shortcut={`${mod}\\`} onClick={() => chain().unsetAllMarks().clearNodes().run()}>
        <RemoveFormatting size={17} />
      </Btn>
      {s.table && (
        <>
          <Sep />
          <Btn label="Add row below" onClick={() => chain().addRowAfter().run()}>
            <Rows3 size={17} />
          </Btn>
          <Btn label="Add column right" onClick={() => chain().addColumnAfter().run()}>
            <Columns3 size={17} />
          </Btn>
          <Btn label="Delete row" onClick={() => chain().deleteRow().run()}>
            <span className="tb-text">−Row</span>
          </Btn>
          <Btn label="Delete column" onClick={() => chain().deleteColumn().run()}>
            <span className="tb-text">−Col</span>
          </Btn>
          <Btn label="Delete table" onClick={() => chain().deleteTable().run()}>
            <Trash2 size={16} />
          </Btn>
        </>
      )}
    </div>
  );
}
