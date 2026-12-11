import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { AuthProvider } from './context/AuthContext';
import { AppErrorBoundary } from './components/ErrorBoundary';
import { initClientMonitoring } from './lib/sentry';
import './index.css';

initClientMonitoring();

const GOOGLE_FONTS_URL =
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Manrope:wght@600;700;800&family=Plus+Jakarta+Sans:wght@600;700;800;900&display=swap';

if (typeof document !== 'undefined' && !document.querySelector(`link[rel="stylesheet"][href="${GOOGLE_FONTS_URL}"]`)) {
  const fontLink = document.createElement('link');
  fontLink.rel = 'stylesheet';
  fontLink.href = GOOGLE_FONTS_URL;
  document.head.appendChild(fontLink);
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <AuthProvider>
        <App />
      </AuthProvider>
    </AppErrorBoundary>
  </React.StrictMode>
);
