import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';

/**
 * In-app replacements for the browser's confirm() and prompt().
 * The Mac and Windows apps need them: their web views ignore the built-in ones.
 */

interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  /** Red button, for anything that removes something. */
  danger?: boolean;
  /** Just a message with one button. */
  noCancel?: boolean;
}

interface PromptOptions {
  title: string;
  label: string;
  value?: string;
  placeholder?: string;
  confirmLabel?: string;
  /** Accept an empty answer (e.g. to remove a link). */
  allowEmpty?: boolean;
}

type Request =
  | ({ kind: 'confirm'; done: (ok: boolean) => void } & ConfirmOptions)
  | ({ kind: 'prompt'; done: (value: string | null) => void } & PromptOptions);

let open: ((r: Request) => void) | null = null;

/** Resolves to true when the person confirms. */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise((done) => (open ? open({ kind: 'confirm', done, ...options }) : done(false)));
}

/** Resolves to the text entered, or null when cancelled. */
export function promptDialog(options: PromptOptions): Promise<string | null> {
  return new Promise((done) => (open ? open({ kind: 'prompt', done, ...options }) : done(null)));
}

export function DialogHost() {
  const [queue, setQueue] = useState<Request[]>([]);
  useEffect(() => {
    open = (r) => setQueue((q) => [...q, r]);
    return () => {
      open = null;
    };
  }, []);
  const current = queue[0];
  if (!current) return null;
  return createPortal(<Dialog key={queue.length} request={current} onDone={() => setQueue((q) => q.slice(1))} />, document.body);
}

function Dialog({ request, onDone }: { request: Request; onDone: () => void }) {
  const [value, setValue] = useState(request.kind === 'prompt' ? (request.value ?? '') : '');
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  function finish(ok: boolean) {
    onDone();
    if (request.kind === 'confirm') request.done(ok);
    else request.done(ok ? value : null);
  }
  const cancel = useRef(() => {});
  cancel.current = () => finish(false);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    if (inputRef.current) inputRef.current.select();
    else confirmRef.current?.focus();
    // Capture, so Escape closes this dialog and not the one underneath it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cancel.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      previous?.focus?.();
    };
  }, []);

  const blocked = request.kind === 'prompt' && !request.allowEmpty && !value.trim();
  function submit(e: FormEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (!blocked) finish(true);
  }

  return (
    <div className="modal-backdrop dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && finish(false)}>
      <form className="modal dialog" role="alertdialog" aria-modal="true" aria-label={request.title} onSubmit={submit}>
        <div className="modal-head">
          <h2>{request.title}</h2>
        </div>
        <div className="modal-body">
          {request.kind === 'confirm' && request.message && <p className="dialog-message">{request.message}</p>}
          {request.kind === 'prompt' && (
            <label className="dialog-field">
              {request.label}
              <input ref={inputRef} value={value} placeholder={request.placeholder} onChange={(e) => setValue(e.target.value)} />
            </label>
          )}
        </div>
        <div className="modal-foot dialog-foot">
          {!(request.kind === 'confirm' && request.noCancel) && (
            <button type="button" className="btn" onClick={() => finish(false)}>
              Cancel
            </button>
          )}
          <button
            ref={confirmRef}
            type="submit"
            className={`btn ${request.kind === 'confirm' && request.danger ? 'danger' : 'primary'}`}
            disabled={blocked}
          >
            {request.confirmLabel ?? 'OK'}
          </button>
        </div>
      </form>
    </div>
  );
}
