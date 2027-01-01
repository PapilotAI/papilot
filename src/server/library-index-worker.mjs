import { parentPort } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

// The npm and desktop entry points register the TypeScript loader in the parent only.
register();
const { changedBibliographies } = await import('./references.ts');
parentPort.on('message', async ({ roots, verify, builds }) => parentPort.postMessage(await changedBibliographies(roots, verify, builds)));
