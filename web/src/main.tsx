import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/base.css';
import { BootSkeleton } from './ui/BootSkeleton.tsx';

// Two separate chunks: the public page must never pull in admin code or the animation library.
const isPublicRoute = /^\/status(?:\/[^/]+)?\/?$/.test(window.location.pathname);
const Page = isPublicRoute ? lazy(() => import('./public/PublicStatus.tsx')) : lazy(() => import('./admin/App.tsx'));

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('#root fehlt in index.html');

createRoot(rootElement).render(
  <StrictMode>
    {/* Usually gone within a frame or two; each page draws its own skeleton afterwards. */}
    <Suspense fallback={<BootSkeleton variant={isPublicRoute ? 'public' : 'admin'} />}>
      <Page />
    </Suspense>
  </StrictMode>,
);
