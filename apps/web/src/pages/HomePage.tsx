import { Link } from 'react-router-dom';
import { FileText } from 'lucide-react';
import { useAuth } from '../lib/auth';
import { timeAgo } from '../lib/time';
import { breadcrumbs, useWorkspace } from '../lib/workspace';

export function HomePage() {
  const ws = useWorkspace();
  const { user } = useAuth();
  const recent = ws.nodes
    .filter((n) => n.type === 'doc')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 20);

  return (
    <div className="content-page">
      <h1>Hello, {user?.name.split(' ')[0]}</h1>
      <p className="muted">Recently edited documents in this workspace.</p>
      {ws.loading ? null : recent.length === 0 ? (
        <div className="empty-state inline">
          <FileText size={36} strokeWidth={1.4} />
          <p>No documents yet. Use <strong>New</strong> in the sidebar to create one, or import a Markdown file.</p>
        </div>
      ) : (
        <ul className="doc-list">
          {recent.map((d) => {
            const path = breadcrumbs(ws.byId, d.id).map((f) => f.title).join(' / ');
            return (
              <li key={d.id}>
                <Link to={`/d/${d.id}`}>
                  <FileText size={18} className="icon-doc" />
                  <span className="doc-list-title">
                    {d.title}
                    {path && <span className="muted small"> in {path}</span>}
                  </span>
                  <span className="muted small">
                    {d.updatedBy ? `${d.updatedBy.id === user?.id ? 'You' : d.updatedBy.name}, ` : ''}
                    {timeAgo(d.updatedAt)}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
