export const DESKTOP_RELEASES: string;
export const DESKTOP_CDN_RELEASES: string;
export const MAX_INSTALLER_BYTES: number;
export const DEFAULT_CONNECT_TIMEOUT_MS: number;
export const DEFAULT_STALL_TIMEOUT_MS: number;
export const INSTALL_FAILED: string;

export type DesktopAssetKey =
  | 'mac-arm64-dmg' | 'mac-arm64-zip'
  | 'mac-x64-dmg' | 'mac-x64-zip'
  | 'linux-x64-appimage' | 'linux-x64-deb'
  | 'win-x64-nsis' | 'win-x64-portable'
  | 'win-arm64-nsis' | 'win-arm64-portable';

export const DESKTOP_ASSET_SUFFIXES: Record<DesktopAssetKey, string>;

export class UpdateCanceledError extends Error {
  constructor(message?: string);
}

export function isUpdateCanceled(error: unknown): boolean;
export function desktopAssetKeyFor(platform: string, arch: string, options?: { macZip?: boolean; portable?: boolean; deb?: boolean }): DesktopAssetKey | null;
export function desktopAssetFilename(version: string, assetKey: DesktopAssetKey): string | null;
export function validDesktopAssetName(name: unknown, assetKey: DesktopAssetKey): name is string;
export function trustedReleaseOrigin(address: URL, allowTestSource?: boolean): boolean;

export interface ReleaseAssetOptions {
  missing?: boolean;
  allowTestSource?: boolean;
  signal?: AbortSignal;
  rangeStart?: number;
  expectedSize?: number;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  stallTimeoutMs?: number;
}

export function releaseAsset(url: string, fetcher: typeof fetch, limit: number, options?: ReleaseAssetOptions): Promise<{ response: Response | null; resumed: boolean; rangeUnsatisfiable: boolean; cleanup?: () => void } | null>;
export function downloadBuffer(url: string, fetcher: typeof fetch, limit: number, options?: ReleaseAssetOptions & { onProgress?: (downloaded: number, total: number) => void }): Promise<Buffer | null>;

export interface DownloadVerifiedFileOptions {
  size: number;
  sha256: string;
  fallbackUrls?: readonly string[];
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (downloaded: number, total: number) => void;
  allowTestSource?: boolean;
  resume?: boolean;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  stallTimeoutMs?: number;
  errorMessage?: string;
}

export function downloadVerifiedFile(url: string, destination: string, options: DownloadVerifiedFileOptions): Promise<string>;
