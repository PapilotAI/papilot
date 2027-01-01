// Only item selection. Never hand arbitrary Zotero commands or paths to the OS.
export function isZoteroItem(url: unknown): url is string {
  return typeof url === 'string' && /^zotero:\/\/select\/(?:library|groups\/[1-9]\d*)\/items\/[A-Z0-9]{8}$/.test(url);
}
