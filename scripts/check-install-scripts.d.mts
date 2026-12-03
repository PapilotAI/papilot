export const ALLOWED_INSTALL_SCRIPTS: Record<string, ReadonlySet<string>>;
export function packageNameFromLockKey(key: string): string;
export function findUnexpectedInstallScripts(
  lock: unknown,
  allowed: ReadonlySet<string>,
  label?: string,
): string[];
export function checkAllLockfiles(): void;
