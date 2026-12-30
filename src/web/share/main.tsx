import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { language, t } from '../i18n.ts';
import '../style.css';
import './share.css';
import { finishSignIn, takeSignInArrival } from './account.ts';
import { loadMessages } from './locales.ts';

const arrival = takeSignInArrival();

// The reader's language loads before the viewer does, so every text is translated from the first render. Without
// it (the request failed) the viewer is in English. A browser language changed later applies on the next load.
await loadMessages(language()).catch(() => {});
const root = createRoot(document.getElementById('root')!);

if (arrival) {
  // Run the single-use exchange outside React. This tab never opens a paper.
  const status = (message: string) => root.render(
    <div className="share-state-shell">
      <main className="share-state-main"><p role="status">{message}</p></main>
    </div>,
  );
  status(t('Opening sign-in…'));
  if (arrival !== 'failed' && await finishSignIn(arrival.code, arrival.verifier).catch(() => false)) {
    status(t('Signed in. You can close this tab.'));
    window.close();
  } else {
    status(t('Sign-in did not complete. Please try again.'));
  }
} else {
  const { ShareApp } = await import('./app.tsx');
  root.render(
    <StrictMode>
      <ShareApp/>
    </StrictMode>,
  );
}
