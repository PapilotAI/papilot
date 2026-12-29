import { SHARE_STORAGE_PREFIX, shareEmail, type ShareGuestCommentPut, type ShareSignIn } from '../../share-contract.ts';
import { readStorage, removeStorage, writeStorage } from './storage.ts';
import { isValidLinkToken, readTokenFromHash } from './token.ts';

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

/** Returns false when storage refused the account, which then lasts as long as the tab. */
export function writeAccount(account: SignedIn): boolean {
  return writeStorage(ACCOUNT_STORAGE_KEY, JSON.stringify({ sessionToken: account.sessionToken, name: account.name, email: account.email }));
}

export function clearAccount(): void {
  removeStorage(ACCOUNT_STORAGE_KEY);
}

/** The sign-in hint is shown until the reviewer closes it once, on any paper. */
export const signInHintDismissed = () => readStorage(SIGN_IN_HINT_STORAGE_KEY) !== null;
export const dismissSignInHint = () => { writeStorage(SIGN_IN_HINT_STORAGE_KEY, '1'); };

/** A first comment written before the reviewer had a name, and the clientId it is saved under. */
export interface PendingComment { clientId: string; mark: ShareGuestCommentPut }

/**
 * What stays behind in this tab while the reviewer is away signing in: the secrets the answer is checked against,
 * the link (a fragment is never sent, so the provider cannot return it), and the comment they were about to save.
 */
export interface SignInTrip {
  state: string;
  verifier: string;
  linkToken: string;
  pending?: PendingComment;
}
/**
 * What is left of a trip once its answer came: the paper this tab belongs to, should the provider answer again, and
 * the comment that came back until the page has saved or dropped it, should the page be loaded again before that.
 */
interface SpentTrip { linkToken: string; pending?: PendingComment }

// sessionStorage belongs to the tab, so another tab's sign-in neither sees nor replaces this one.
function tabStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Returns false where the tab keeps nothing: the reviewer could not be brought back, so they are not sent. */
export function writeSignInTrip(trip: SignInTrip | SpentTrip): boolean {
  try {
    const storage = tabStorage();
    if (!storage) return false;
    storage.setItem(SIGN_IN_STORAGE_KEY, JSON.stringify(trip));
    return true;
  } catch {
    return false;
  }
}

export function clearSignInTrip(): void {
  try {
    tabStorage()?.removeItem(SIGN_IN_STORAGE_KEY);
  } catch {
    // Nothing was kept.
  }
}

const isRect = (value: unknown): value is [number, number, number, number] => Array.isArray(value) && value.length === 4 && value.every(item => typeof item === 'number' && Number.isFinite(item));

function readPending(value: unknown): PendingComment | undefined {
  const pending = value as Partial<PendingComment> | null | undefined;
  const mark = pending?.mark as Partial<ShareGuestCommentPut> | undefined;
  if (!pending || typeof pending.clientId !== 'string' || !pending.clientId || !mark) return undefined;
  if (!(mark.kind === null || mark.kind === 'delete' || mark.kind === 'point') || !Number.isInteger(mark.page) || !isRect(mark.rect)
    || !Array.isArray(mark.rects) || !mark.rects.every(isRect) || typeof mark.quote !== 'string' || typeof mark.body !== 'string'
    || !Number.isInteger(mark.version) || (mark.version as number) < 1) return undefined;
  return { clientId: pending.clientId, mark: { version: mark.version as number, kind: mark.kind, page: mark.page as number, rect: mark.rect, rects: mark.rects, quote: mark.quote, body: mark.body } };
}

function readSignInTrip(): SignInTrip | SpentTrip | null {
  try {
    const stored = JSON.parse(tabStorage()?.getItem(SIGN_IN_STORAGE_KEY) ?? 'null') as Partial<SignInTrip> | null;
    if (!stored || typeof stored.linkToken !== 'string' || !isValidLinkToken(stored.linkToken)) return null;
    const pending = readPending(stored.pending);
    if (typeof stored.state !== 'string' || !stored.state || typeof stored.verifier !== 'string' || !stored.verifier) return { linkToken: stored.linkToken, ...(pending ? { pending } : {}) };
    return { state: stored.state, verifier: stored.verifier, linkToken: stored.linkToken, ...(pending ? { pending } : {}) };
  } catch {
    return null;
  }
}

/**
 * Something became of this comment on the page: it was saved, discarded, or its composer closed. If the trip holds
 * it, the trip no longer brings it back, so a later load cannot save its old text over what became of it. Another
 * comment on the trip stays. The secrets stay too, for an answer that may still come.
 */
export function keepSignInTripComment(clientId: string): void {
  const trip = readSignInTrip();
  if (trip?.pending?.clientId !== clientId) return;
  const { pending: _stays, ...rest } = trip;
  writeSignInTrip(rest);
}

/**
 * How the reviewer came back from signing in. `code` is the provider's answer to exchange, with the `verifier` it was
 * asked with. `failed`: they came back without one. Either way `pending` is a comment that still waits to be saved.
 */
export interface SignInArrival { code: string | null; verifier: string; failed: boolean; pending?: PendingComment }

/**
 * Reads the page's address as the provider left it, once per page load, and puts the link back in it.
 *
 * A code is taken only with the trip this tab stored when it left and the `state` it left with. A link that carries
 * someone else's code (to sign the reader in as them, and so take over the comments this browser holds) has neither,
 * and its query is dropped unread.
 *
 * An answer ends the trip. Coming back without one (Back from the provider's page) does not: that page is one
 * Forward away in this tab, so the trip stays for its answer. Either way the comment stays with it until the page
 * says it is saved or stays there (`keepSignInTripComment`), so a page loaded again before that still has it. Once
 * ended, the trip still names its paper, so an answer the provider sends again (Back to its page after signing in,
 * which sends the browser on) shows the paper rather than a page without a link, and is not exchanged.
 */
export function takeSignInArrival(): SignInArrival | null {
  const trip = readSignInTrip();
  const query = new URLSearchParams(window.location.search);
  const answered = query.has('code') || query.has('error') || query.has('state');
  const hashed = readTokenFromHash(window.location.hash);
  // The trip is for the paper it left: another paper opened in this tab meanwhile, or the page without a link and
  // without an answer, has nothing to do with it.
  if (!trip || (hashed ? hashed !== trip.linkToken : !answered)) {
    clearSignInTrip();
    if (answered) window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`);
    return null;
  }
  if (answered) window.history.replaceState(null, '', `${window.location.pathname}#${trip.linkToken}`);
  // An ended trip exchanges nothing more. A comment it still holds was not saved before the page was loaded again
  // (the paper failed to load on the way back, and the reviewer reloaded): it waits to be saved, as on the first return.
  if (!('state' in trip)) return trip.pending ? { code: null, verifier: '', failed: false, pending: trip.pending } : null;
  if (answered) writeSignInTrip({ linkToken: trip.linkToken, ...(trip.pending ? { pending: trip.pending } : {}) });
  const code = query.get('code');
  const matched = Boolean(code) && query.get('state') === trip.state;
  return {
    code: matched ? code : null,
    verifier: trip.verifier,
    // Back from the provider's page with no answer is not a failure to report: the reviewer changed their mind.
    failed: answered && !matched,
    ...(trip.pending ? { pending: trip.pending } : {}),
  };
}

let arrival: SignInArrival | null | undefined;
/** The same answer however often it is asked: the address and the stored trip are read once. */
export function signInArrival(): SignInArrival | null {
  if (arrival === undefined) arrival = typeof window === 'undefined' ? null : takeSignInArrival();
  return arrival;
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
export async function signInUrl(signIn: ShareSignIn, trip: Pick<SignInTrip, 'state' | 'verifier'>, origin: string): Promise<string | null> {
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
