// Link tokens live only in the URL fragment (#<token>) and headers — never in
// paths, query strings, or console logs.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export function isValidLinkToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

export function readTokenFromHash(hash: string): string | null {
  const cleaned = hash.replace(/^#/, '').trim();
  return isValidLinkToken(cleaned) ? cleaned : null;
}

/**
 * Parse a pasted share link or bare token locally without issuing any network
 * request. Accepts full URLs (`https://papilot.ai/s/#…`, `https://share.papilot.ai/s/#…`),
 * `#<token>`, or a bare token.
 */
export function parseShareLinkInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('#')) {
    const hashIndex = trimmed.lastIndexOf('#');
    const candidate = trimmed.slice(hashIndex + 1).trim();
    return isValidLinkToken(candidate) ? candidate : null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return readTokenFromHash(parsed.hash);
    } catch {
      return null;
    }
  }
  return isValidLinkToken(trimmed) ? trimmed : null;
}

export function setHashToken(token: string): void {
  if (typeof window === 'undefined') return;
  const pathname = window.location.pathname || '/s/';
  window.history.replaceState(null, '', `${pathname}#${token}`);
}

export function clearHashToken(): void {
  if (typeof window === 'undefined') return;
  const pathname = window.location.pathname || '/s/';
  window.history.replaceState(null, '', pathname);
}
