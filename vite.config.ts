import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { licenseInfoPlugin } from './scripts/licenses.ts';

// Phones and computers can install the workspace from the browser. The online
// demo is not an app to install, so only the workspace page links the manifest.
const webAppManifest: Plugin = {
  name: 'web-app-manifest',
  transformIndexHtml: (_html, { path }) => path === '/index.html' ? [{ tag: 'link', attrs: { rel: 'manifest', href: '/manifest.webmanifest' }, injectTo: 'head' }] : undefined,
};

export default defineConfig(async ({ mode }) => ({
  // The workspace and playground both reuse PDF components from the engine.
  resolve: { dedupe: ['react', 'react-dom'] },
  base: mode === 'playground' ? '/demo/' : '/',
  plugins: [react(), licenseInfoPlugin(), ...(mode === 'playground' ? [(await import('./scripts/playground-assets.ts')).playgroundAssets()] : [webAppManifest])],
  build: { outDir: mode === 'playground' ? '_site/demo' : 'dist', ...(mode === 'playground' ? { rolldownOptions: { input: ['index.html', 'src/web/playground/review.html'] } } : {}) },
}));
