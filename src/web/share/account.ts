import { SHARE_STORAGE_PREFIX, shareEmail, type ShareSignIn } from '../../share-contract.ts';
import { readStorage, removeStorage, storageWritable, writeStorage } from './storage.ts';
import { createSession, deleteSession } from './api.ts';

// Signing in is optional (docs/share-links.md, "Reviewer accounts"). The viewer is a public OAuth client: it sends the
// browser to the account provider and comes back with a code, which the share service turns into a session.

/** The account this browser is signed in with. Its session token is what opens the reviewer's comments. */
export interface SignedIn { sessionToken: string; name: string; email: string | null }

export const ACCOUNT_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}account`;
export const SIGN_IN_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}sign-in`;
export const SIGN_IN_HINT_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}sign-in-hint`;

export function readAccount(): SignedIn | null {
  try {
    const stored = JSON.parse(readStorage(ACCOUNT_STORAGE_KEY) ?? 'null') as Partial<SignedIn> | null;
    if (stored && typeof stored.sessionToken === 'string' && stored.sessionToken && typeof stored.name === 'string') {
      return { sessionToken: stored.sessionToken, name: stored.name, email: shareEmail(stored.email) || null };
    }
  } catch {
    // A corrupt entry reads as signed out.
  }
  return null;
}

/** The original tab can pick up a session only if the sign-in tab can store it. */
export function writeAccount(account: SignedIn): boolean {
  return writeStorage(ACCOUNT_STORAGE_KEY, JSON.stringify({ sessionToken: account.sessionToken, name: account.name, email: account.email }));
}

export function clearAccount(): void {
  removeStorage(ACCOUNT_STORAGE_KEY);
}

/** The sign-in hint is shown until the reviewer closes it once, on any paper. */
export const signInHintDismissed = () => readStorage(SIGN_IN_HINT_STORAGE_KEY) !== null;
export const dismissSignInHint = () => { writeStorage(SIGN_IN_HINT_STORAGE_KEY, '1'); };

interface SignInTrip { state: string; verifier: string }

/**
 * Open synchronously during the click. Only the blank tab needs access to its same-origin sessionStorage.
 * Detach its opener before any navigation and keep the paper, its link and all drafts in the reader.
 */
export async function openSignIn(signIn: ShareSignIn): Promise<'opened' | 'blocked' | 'unavailable'> {
  if (!storageWritable()) return 'unavailable';
  const tab = window.open('about:blank', '_blank');
  if (!tab) return 'blocked';
  try {
    tab.opener = null;
    const trip = { state: randomSecret(16), verifier: randomSecret(32) };
    tab.sessionStorage.setItem(SIGN_IN_STORAGE_KEY, JSON.stringify(trip));
    const url = await signInUrl(signIn, trip, window.location.origin);
    if (url && !tab.closed) {
      tab.location.replace(url);
      return 'opened';
    }
  } catch {
    // Storage or the browser's sign-in facilities were unavailable.
  }
  tab.close();
  return 'unavailable';
}

/** Strip the answer immediately. Only the tab that started sign-in can exchange a matching answer, once. */
export function takeSignInArrival(): { code: string; verifier: string } | 'failed' | null {
  const query = new URLSearchParams(window.location.search);
  if (!query.has('code') && !query.has('error') && !query.has('state')) return null;
  window.history.replaceState(null, '', window.location.pathname + window.location.hash);
  // A link to a paper is never a callback, even with a code attached.
  if (window.location.hash) return null;
  try {
    const raw = sessionStorage.getItem(SIGN_IN_STORAGE_KEY);
    sessionStorage.removeItem(SIGN_IN_STORAGE_KEY);
    const trip = JSON.parse(raw ?? 'null') as Partial<SignInTrip> | null;
    const code = query.get('code');
    if (!query.has('error') && code && typeof trip?.state === 'string' && trip.state && trip.state === query.get('state')
      && typeof trip.verifier === 'string' && trip.verifier) return { code, verifier: trip.verifier };
  } catch {
    // Missing, unreadable or damaged tab state cannot authorize a session.
  }
  return 'failed';
}

/** Publishing the session wakes all open readers through their existing storage listener. */
export async function finishSignIn(code: string, verifier: string): Promise<boolean> {
  const { sessionToken, account } = await createSession(code, verifier);
  // Another sign-in may already have completed while the provider was open.
  if (!readAccount() && writeAccount({ sessionToken, name: account.name, email: account.email })) return true;
  await deleteSession(sessionToken).catch(() => undefined);
  return false;
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** `size` random bytes as URL-safe text. 32 bytes make a PKCE verifier of 43 characters. */
export const randomSecret = (size: number) => base64url(crypto.getRandomValues(new Uint8Array(size)));

export async function pkceChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

/**
 * The provider's page to send the reviewer to, or null when the service named something that is not one. The address
 * is parsed, never matched as text: it must be HTTPS, or this machine in development.
 */
export async function signInUrl(signIn: ShareSignIn, trip: SignInTrip, origin: string): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(signIn.authorizeUrl);
  } catch {
    return null;
  }
  const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) return null;
  url.hash = '';
  for (const [name, value] of Object.entries({
    response_type: 'code',
    client_id: signIn.clientId,
    redirect_uri: `${origin}/`,
    scope: signIn.scope,
    state: trip.state,
    code_challenge: await pkceChallenge(trip.verifier),
    code_challenge_method: 'S256',
  })) url.searchParams.set(name, value);
  return url.href;
}
