import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export type MenuItem =
  | { label: string; icon?: ReactNode; onSelect: () => void; danger?: boolean; hint?: string }
  | 'divider';

/** A small popup menu anchored at a screen point; closes on outside click, Escape or scroll. */
export function useMenu() {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!pos) return;
    const close = (e: Event) => {
      if (e instanceof MouseEvent && ref.current?.contains(e.target as Node)) return;
      setPos(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPos(null);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    document.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
      document.removeEventListener('scroll', close, true);
    };
  }, [pos]);

  // Keep the menu on screen.
  useEffect(() => {
    const el = ref.current;
    if (!pos || !el) return;
    const r = el.getBoundingClientRect();
    const x = Math.min(pos.x, window.innerWidth - r.width - 8);
    const y = r.bottom > window.innerHeight - 8 ? Math.max(8, pos.y - r.height - 8) : pos.y;
    if (x !== pos.x || y !== pos.y) setPos({ x, y });
  }, [pos]);

  return {
    open: pos !== null,
    openAt: (x: number, y: number) => setPos({ x, y }),
    close: () => setPos(null),
    render: (items: MenuItem[]) =>
      pos &&
      createPortal(
        <div
          ref={ref}
          className="menu"
          role="menu"
          style={{ left: pos.x, top: pos.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {items.map((item, i) =>
            item === 'divider' ? (
              <div key={`d${i}`} className="menu-divider" role="separator" />
            ) : (
              <button
                key={item.label}
                role="menuitem"
                className={`menu-item${item.danger ? ' danger' : ''}`}
                onClick={() => {
                  setPos(null);
                  item.onSelect();
                }}
              >
                {item.icon}
                <span>{item.label}</span>
                {item.hint && <span className="menu-hint">{item.hint}</span>}
              </button>
            ),
          )}
        </div>,
        document.body,
      ),
  };
}
