import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { licenseInfoPlugin, licenseNotices } from './scripts/licenses.ts';

const repoRoot = fileURLToPath(new URL('.', import.meta.url));
const shareFallbackDecoders = ['jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js'];

// Ship PDF.js's pure-JS JBIG2/OpenJPEG decoders alongside the share viewer so
// scanned PDFs decode with useWasm: false under strict CSP (no 'wasm-unsafe-eval'),
// and the notices of what the viewer redistributes, which it has no page to list.
function sharePdfAssets(): Plugin {
  const wasmDir = path.join(repoRoot, 'node_modules/pdfjs-dist/wasm');
  return {
    name: 'papilot-share-pdf-assets',
    generateBundle() {
      for (const name of shareFallbackDecoders) {
        this.emitFile({ type: 'asset', fileName: `pdf-wasm/${name}`, source: fs.readFileSync(path.join(wasmDir, name)) });
      }
      this.emitFile({ type: 'asset', fileName: 'licenses.txt', source: licenseNotices() });
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url?.split('?')[0] || '';
        const prefix = `${server.config.base}pdf-wasm/`;
        if (!url.startsWith(prefix)) return next();
        const name = url.slice(prefix.length);
        if (!shareFallbackDecoders.includes(name)) return next();
        response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        response.end(fs.readFileSync(path.join(wasmDir, name)));
      });
    },
  };
}

// The workspace's i18n module imports every language. In the viewer it gets a module that loads one. The id is given
// as Vite writes ids, with forward slashes: with Windows' own separators the build kept two copies of the module, and
// the page stayed in English whatever the reader's language.
function shareLocales(): Plugin {
  const i18n = path.join(repoRoot, 'src/web/i18n.ts');
  return {
    name: 'papilot-share-locales',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === './locales/index.ts' && importer && path.normalize(importer.split('?')[0]!) === i18n) return normalizePath(path.join(repoRoot, 'src/web/share/locales.ts'));
    },
  };
}

// Phones and computers can install the workspace from the browser. The online
// demo is not an app to install, so only the workspace page links the manifest.
const webAppManifest: Plugin = {
  name: 'web-app-manifest',
  transformIndexHtml: (_html, { path }) => path === '/index.html' ? [{ tag: 'link', attrs: { rel: 'manifest', href: '/manifest.webmanifest' }, injectTo: 'head' }] : undefined,
};

export default defineConfig(async ({ mode }) => {
  if (mode === 'share') {
    return {
      root: path.join(repoRoot, 'src/web/share'),
      publicDir: path.join(repoRoot, 'public'),
      resolve: { dedupe: ['react', 'react-dom'] },
      plugins: [shareLocales(), react(), sharePdfAssets()],
      build: { outDir: path.join(repoRoot, 'dist-share'), emptyOutDir: true },
    };
  }
  return {
    // The workspace and playground both reuse PDF components from the engine.
    resolve: { dedupe: ['react', 'react-dom'] },
    base: mode === 'playground' ? '/demo/' : '/',
    plugins: [react(), licenseInfoPlugin(), ...(mode === 'playground' ? [(await import('./scripts/playground-assets.ts')).playgroundAssets()] : [webAppManifest])],
    build: { outDir: mode === 'playground' ? '_site/demo' : 'dist', ...(mode === 'playground' ? { rolldownOptions: { input: ['index.html', 'src/web/playground/review.html'] } } : {}) },
  };
});
