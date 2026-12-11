export const LAYER_FORMAT: number;
export const MANIFEST: string;
export type DesktopAssetKey =
  | 'mac-arm64-dmg' | 'mac-arm64-zip'
  | 'mac-x64-dmg' | 'mac-x64-zip'
  | 'linux-x64-appimage' | 'linux-x64-deb'
  | 'win-x64-nsis' | 'win-x64-portable'
  | 'win-arm64-nsis' | 'win-arm64-portable';
export interface DesktopAssetEntry { name: string; size: number; sha256: string }
export function shellFingerprint(root?: string, node?: string): string;
export function desktopVersion(version: string, revision?: string): string;
export function layerName(version: string): string;
export function buildLayer(root?: string, output?: string, revision?: string): { format: number; version: string; fingerprint: string; layer: DesktopAssetEntry };
export const INSTALLER_ASSETS: Record<DesktopAssetKey, string>;
export const INSTALLER_SUFFIXES: string[];
export function collectInstallerAssets(folder: string, label: string): Record<DesktopAssetKey, DesktopAssetEntry>;
export function attachInstallerAssets(folder: string, label?: string): { format: number; version: string; fingerprint: string; layer: DesktopAssetEntry; assets: Record<DesktopAssetKey, DesktopAssetEntry> };
export function reusableAssets(previous: any, existingAssets: string[], installers: string[]): Record<DesktopAssetKey, DesktopAssetEntry> | null;
export function reusableInstallers(previous: any, assets: string[], fingerprint: string): string[] | null;
