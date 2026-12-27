import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { language } from '../i18n.ts';
import '../style.css';
import './share.css';
import { loadMessages } from './locales.ts';

// The reader's language loads before the viewer does, so every text is translated from the first render. Without
// it (the request failed) the viewer is in English. A browser language changed later applies on the next load.
await loadMessages(language()).catch(() => {});
const { ShareApp } = await import('./app.tsx');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ShareApp/>
  </StrictMode>,
);
