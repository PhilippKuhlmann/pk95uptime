import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/app.css';
import { installTooltips } from './kit/tooltip.ts';

// Two separate chunks: the public page must never pull in admin code.
const isPublicRoute = /^\/status(?:\/[^/]+)?\/?$/.test(window.location.pathname);
const Page = isPublicRoute ? lazy(() => import('./public/PublicStatus.tsx')) : lazy(() => import('./admin/App.tsx'));

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('#root fehlt in index.html');

installTooltips();

createRoot(rootElement).render(
  <StrictMode>
    {/* Usually gone within a frame or two; each page draws its own placeholder afterwards. */}
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  </StrictMode>,
);
