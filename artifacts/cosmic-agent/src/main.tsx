import { createRoot } from 'react-dom/client';

import App from './App';
import { ErrorBoundary } from '@/components/error-boundary';
import { BrowserErrorOverlay } from '@/components/browser-error-overlay';

import './index.css';

createRoot(document.getElementById('root')!, {
  // Keeps caught errors off reportError(), which would raise the dev overlay.
  onCaughtError: (error, errorInfo) => {
    if (import.meta.env.DEV) console.error(error, errorInfo.componentStack);
  },
}).render(
  <>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
    <BrowserErrorOverlay />
  </>,
);
