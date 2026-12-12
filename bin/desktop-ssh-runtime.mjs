import fs from 'node:fs/promises';
import path from 'node:path';

export const isRuntimeBuild = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export async function pruneSshRuntimes(runtime, current) {
  const ready = name => fs.stat(path.join(runtime, name, 'ready.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const installed = await ready(current);
  if (!installed) return;
  for (const entry of await fs.readdir(runtime, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isRuntimeBuild(entry.name) || entry.name === current) continue;
    const candidate = await ready(entry.name);
    if (candidate && candidate.mtimeMs < installed.mtimeMs) {
      await fs.rm(path.join(runtime, entry.name), { recursive: true, force: true });
    }
  }
}
