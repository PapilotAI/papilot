import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../style.css';
import './share.css';
import { ShareApp } from './app.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ShareApp/>
  </StrictMode>,
);
