import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Bell } from 'lucide-react';
import { timeAgo } from '../lib/time';
import { notificationHref, notificationText, useWorkspace } from '../lib/workspace';
import { Avatar } from './Avatar';

/** The bell in the sidebar: unread count and the latest notifications. */
export function NotificationsMenu() {
  const { notifications, unread, markRead } = useWorkspace();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ left: 0, bottom: 0 });
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!panel.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={button}
        className={`nav-btn${open ? ' active' : ''}`}
        aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setPos({ left: r.left, bottom: window.innerHeight - r.top + 6 });
          setOpen((o) => !o);
        }}
      >
        <Bell size={16} /> Notifications
        {unread > 0 && <span className="count">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open &&
        createPortal(
          <div ref={panel} className="notif-panel" style={{ left: pos.left, bottom: pos.bottom }} role="dialog" aria-label="Notifications">
            <div className="notif-head">
              <strong>Notifications</strong>
              {unread > 0 && (
                <button className="link-btn" onClick={() => void markRead()}>
                  Mark all as read
                </button>
              )}
            </div>
            {notifications.length === 0 ? (
              <p className="muted small notif-empty">You are all caught up.</p>
            ) : (
              <ul>
                {notifications.map((n) => (
                  <li key={n.id}>
                    <button
                      className={n.readAt ? '' : 'unread'}
                      onClick={() => {
                        if (!n.readAt) void markRead([n.id]);
                        setOpen(false);
                        navigate(notificationHref(n));
                      }}
                    >
                      <Avatar name={n.actor?.name ?? '?'} seed={n.actor?.id} size={28} />
                      <span>
                        {notificationText(n)}
                        {typeof n.data.excerpt === 'string' && <span className="notif-excerpt">“{n.data.excerpt}”</span>}
                        <span className="muted small">{timeAgo(n.createdAt)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
