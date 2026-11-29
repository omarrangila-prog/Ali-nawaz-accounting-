import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { useI18n } from './lib/i18n';
import './styles/global.css';
import './styles/mobile.css';

// Apply the saved language to <html lang> before first paint.
document.documentElement.setAttribute('lang', useI18n.getState().lang);

// Store the whole app on the device so it opens with no internet. Only on the
// web build (the desktop app loads from files and needs none) and never in dev.
if (import.meta.env.PROD && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('Offline mode unavailable', e));
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
