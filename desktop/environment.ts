import fs from 'node:fs';
import path from 'node:path';

export type Environment = { kind: 'native' } | { kind: 'wsl'; distribution: string } | { kind: 'ssh'; host: string };
export type EnvironmentAppearance = { locale: string; dark: boolean };
export type EnvironmentStage = 'uploading' | 'activating';

// A destination is a literal OpenSSH alias/host or user@host, never an option.
export const validSshHost = (value: unknown): value is string => typeof value === 'string' && value.length <= 255
  && /^(?:[a-z0-9_][\w.-]*@)?(?:[a-z0-9_][\w.:-]*|\[[a-f0-9:]+\])$/i.test(value);

export function validEnvironment(value: unknown): value is Environment {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false;
  if (value.kind === 'native') return true;
  if (value.kind === 'ssh') return 'host' in value && validSshHost(value.host);
  return value.kind === 'wsl' && 'distribution' in value && typeof value.distribution === 'string'
    && Boolean(value.distribution.trim()) && !/[\r\n\0]/.test(value.distribution) && value.distribution.length <= 128;
}

export function readEnvironment(data: string): Environment | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(data, 'environment.json'), 'utf8'));
    return validEnvironment(value) ? value : null;
  } catch { return null; }
}

export function saveEnvironment(data: string, value: Environment) {
  if (!validEnvironment(value)) throw new Error('Invalid environment.');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'environment.json'), JSON.stringify(value) + '\n');
}

export const environmentName = (value: Environment) => value.kind === 'ssh' ? `SSH · ${value.host}`
  : value.kind === 'wsl' ? `WSL · ${value.distribution}`
  : { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[process.platform as 'win32' | 'darwin' | 'linux'] ?? 'Local';
