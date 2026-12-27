export const GITHUB_OWNER: string;
export const GITHUB_REPO: string;
export const APPIMAGE_HOMEPAGE: string;
export const APPIMAGE_UPDATE_URL: string;
export const UPD_INFO_SECTION: string;
export function appImageArch(arch?: string): string;
export function appImageDesktopEntry(arch?: string, options?: { revision?: string }): Record<string, string>;
export function appImageUpdateInfo(
  artifactPath: string,
  options?: { owner?: string; repo?: string; release?: string },
): string;
export function findElfSection(filePath: string, sectionName?: string): { offset: number; size: number } | null;
export function readAppImageUpdateInfo(appImagePath: string): string;
export function embedAppImageUpdateInfo(
  appImagePath: string,
  updateInfo: string,
): { offset: number; size: number; updateInfo: string };
export function generateAppImageZsync(
  appImagePath: string,
  options?: { zsyncmake?: string; zsyncmakeArgs?: string[] },
): string;
export function parseZsyncHeaders(filePath: string): Record<string, string>;
export function finalizeAppImages(
  artifactPaths: string[],
  options?: { owner?: string; repo?: string; release?: string; revision?: string; zsyncmake?: string; zsyncmakeArgs?: string[] },
): string[];
