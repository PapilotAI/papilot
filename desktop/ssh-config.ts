import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validSshHost } from './environment.js';

// Discover concrete suggestions only. OpenSSH resolves every directive when
// it connects, including Match, wildcard Host, ProxyJump and IdentityFile.
export function sshHosts(home = os.homedir(), config = process.env.PAPILOT_SSH_CONFIG): string[] {
  const directory = path.join(home, '.ssh');
  const hosts = new Set<string>(), visited = new Set<string>();
  function read(file: string, depth: number) {
    if (depth > 16) return;
    let content: string;
    try {
      file = fs.realpathSync(file);
      if (visited.has(file) || !fs.statSync(file).isFile()) return;
      visited.add(file);
      content = fs.readFileSync(file, 'utf8');
    } catch { return; }
    for (const line of content.split(/\r?\n/)) {
      const directive = /^\s*(host|include)(?:\s*=\s*|\s+)(.*)$/i.exec(line);
      if (!directive) continue;
      const words = (directive[2].match(/"(?:[^"\\]|\\.)*"|[^\s#"]+|#/g) ?? []);
      for (const word of words) {
        if (word === '#') break;
        const value = word.startsWith('"') ? word.slice(1, -1).replace(/\\"/g, '"') : word;
        if (directive[1].toLowerCase() === 'host') {
          if (validSshHost(value) && !value.includes('@')) hosts.add(value);
        } else {
          const pattern = value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
          try { for (const match of fs.globSync(pattern, { cwd: directory }).sort()) read(path.resolve(directory, match), depth + 1); }
          catch { /* OpenSSH reports unusable includes when connecting. */ }
        }
      }
    }
  }
  read(config || path.join(directory, 'config'), 0);
  return [...hosts];
}
