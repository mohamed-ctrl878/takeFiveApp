import '@fontsource/cairo/400.css';
import '@fontsource/cairo/600.css';
import '@fontsource/cairo/700.css';
import '@fontsource/cairo/800.css';
import '@tf/web-common/styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { registerSW } from 'virtual:pwa-register';
import { toast } from '@tf/web-common';
import { App } from './App';

// Service worker: downloads the app files for offline use; new versions apply automatically.
registerSW({ immediate: true, onOfflineReady: () => toast('التطبيق جاهز للعمل حتى بدون إنترنت', 'info') });

createRoot(document.getElementById('root')!).render(
  <StrictMode><BrowserRouter><App /></BrowserRouter></StrictMode>,
);
