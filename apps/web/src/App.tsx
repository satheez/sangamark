import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './lib/auth';
import { WorkspaceProvider } from './lib/workspace';
import { AccountPage } from './pages/AccountPage';
import { HomePage } from './pages/HomePage';
import { LoginPage } from './pages/LoginPage';
import { MembersPage } from './pages/MembersPage';
import { SetupPage } from './pages/SetupPage';
import { ServerPage } from './pages/ServerPage';
import { UnsyncedPage } from './pages/UnsyncedPage';
import { AdminPage } from './pages/AdminPage';
import { isDesktop } from './lib/platform';
import { TrashPage } from './pages/TrashPage';
import { WorkspaceLayout } from './pages/WorkspaceLayout';
import { DialogHost } from './components/Dialogs';

// The editor is the heaviest part of the app; load it when a document opens.
const DocPage = lazy(() => import('./pages/DocPage').then((m) => ({ default: m.DocPage })));

export function App() {
  const { status, user } = useAuth();

  if (status === 'loading') {
    return <div className="splash" aria-busy="true" />;
  }
  if (status === 'needs-server') {
    return (
      <Routes>
        <Route path="*" element={<ServerPage />} />
      </Routes>
    );
  }
  if (status === 'needs-setup') {
    return (
      <Routes>
        <Route path="*" element={<SetupPage />} />
      </Routes>
    );
  }
  if (status === 'signed-out') {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }

  return (
    <WorkspaceProvider>
      <DialogHost />
      <Routes>
        <Route element={<WorkspaceLayout />}>
          <Route index element={<HomePage />} />
          <Route path="d/:id" element={<Suspense fallback={null}><DocPage /></Suspense>} />
          <Route path="trash" element={<TrashPage />} />
          <Route path="account" element={<AccountPage />} />
          {isDesktop && <Route path="unsynced" element={<UnsyncedPage />} />}
          {user?.role === 'admin' && <Route path="members" element={<MembersPage />} />}
          {user?.role === 'admin' && <Route path="server" element={<AdminPage />} />}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </WorkspaceProvider>
  );
}
