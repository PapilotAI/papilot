import { SHARE_STORAGE_PREFIX } from '../../share-contract.ts';

// Browser storage holds who the reviewer is, never their comments: the server is the only store of those.

/** The reviewer this browser is on one share, without an account. Their token is what lets them edit their comments later. */
export interface GuestReviewer {
  participantId: string;
  participantToken: string;
  displayName: string;
}

/** A signed-in reviewer: the account's participant on the share. Nothing of them is stored per share. */
export interface AccountReviewer {
  participantId: string;
  sessionToken: string;
  displayName: string;
}

export type Reviewer = GuestReviewer | AccountReviewer;
export const isGuest = (reviewer: Reviewer): reviewer is GuestReviewer => 'participantToken' in reviewer;
/** What the reviewer's requests carry. */
export const reviewerAuth = (reviewer: Reviewer) => (isGuest(reviewer) ? { participantToken: reviewer.participantToken } : { sessionToken: reviewer.sessionToken });
export const sameReviewer = (a: Reviewer | null, b: Reviewer | null) =>
  a === b || (a !== null && b !== null && a.participantId === b.participantId && a.displayName === b.displayName
    && (isGuest(a) ? isGuest(b) && a.participantToken === b.participantToken : !isGuest(b) && a.sessionToken === b.sessionToken));

export const NAME_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}name`;
export const THEME_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}theme`;
export const reviewerKey = (shareId: string) => `${SHARE_STORAGE_PREFIX}${shareId}`;
export const joinLockName = (shareId: string) => `${SHARE_STORAGE_PREFIX}join:${shareId}`;

// Reaching for localStorage throws where the browser blocks site data.
function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readStorage(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** Returns false when storage refused the write (blocked or full). */
export function writeStorage(key: string, value: string): boolean {
  try {
    const target = storage();
    if (!target) return false;
    target.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeStorage(key: string): void {
  try {
    storage()?.removeItem(key);
  } catch {
    // Blocked storage has nothing to remove.
  }
}

/** Whether this browser keeps what the viewer stores. Where it does not, a reviewer lasts as long as their tab. */
export function storageWritable(): boolean {
  const probe = `${SHARE_STORAGE_PREFIX}probe`;
  if (!writeStorage(probe, '1')) return false;
  removeStorage(probe);
  return true;
}

export function readReviewer(shareId: string): GuestReviewer | null {
  try {
    const stored = JSON.parse(readStorage(reviewerKey(shareId)) ?? 'null') as Partial<GuestReviewer> | null;
    if (stored && typeof stored.participantId === 'string' && stored.participantId
      && typeof stored.participantToken === 'string' && stored.participantToken
      && typeof stored.displayName === 'string') {
      return { participantId: stored.participantId, participantToken: stored.participantToken, displayName: stored.displayName };
    }
  } catch {
    // A corrupt entry reads as no reviewer.
  }
  return null;
}

/** Stores the reviewer, and their name as the one to offer on the next share. Returns false when storage refused the reviewer. */
export function writeReviewer(shareId: string, reviewer: GuestReviewer): boolean {
  const stored = writeStorage(reviewerKey(shareId), JSON.stringify({
    participantId: reviewer.participantId,
    participantToken: reviewer.participantToken,
    displayName: reviewer.displayName,
  }));
  writeStorage(NAME_STORAGE_KEY, reviewer.displayName);
  return stored;
}

export function readPreferredName(): string {
  return readStorage(NAME_STORAGE_KEY)?.trim() ?? '';
}

const STORED_WITHIN = 1000;

/**
 * The reviewer that the tab which held the lock before this one stored. Browsers pass storage writes and locks between
 * tabs separately, so the lock can arrive first; the write follows within moments, unless that tab stored nothing.
 */
async function reviewerFromLastHolder(shareId: string): Promise<GuestReviewer | null> {
  for (const end = Date.now() + STORED_WITHIN; ;) {
    const reviewer = readReviewer(shareId);
    if (reviewer || Date.now() >= end) return reviewer;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/**
 * Joins a share so that one browser is one reviewer. Under the share's Web Lock, tabs that join at the same moment
 * take turns and each reads storage again first, so the second finds the first's reviewer instead of creating
 * another. Without Web Locks each tab may create its own, and the author sees that name twice; the reviewer stored
 * first is then the one every tab keeps, so no tab leaves comments behind under a reviewer it dropped.
 * `stored` is false when storage refused the reviewer, who then lasts as long as the tab.
 */
export async function joinShare(shareId: string, create: () => Promise<GuestReviewer>): Promise<{ reviewer: GuestReviewer; stored: boolean }> {
  const join = async (waited = false) => {
    const existing = waited ? await reviewerFromLastHolder(shareId) : readReviewer(shareId);
    if (existing) return { reviewer: existing, stored: true };
    const created = await create();
    const earlier = readReviewer(shareId);
    if (earlier) return { reviewer: earlier, stored: true };
    return { reviewer: created, stored: writeReviewer(shareId, created) };
  };
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks?.request) return join();
  let entered = false;
  const enter = (waited: boolean) => {
    entered = true;
    return join(waited);
  };
  try {
    return await locks.request(joinLockName(shareId), { ifAvailable: true }, lock => (lock ? enter(false) : null))
      ?? await locks.request(joinLockName(shareId), () => enter(true));
  } catch (error) {
    // A browser that refuses the lock itself (it blocks site data) joins like one without Web Locks.
    if (entered) throw error;
    return join();
  }
}
