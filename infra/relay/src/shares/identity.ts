import {
  SHARE_LIMITS as limits,
  SHARE_SIGN_IN_SCOPE,
  shareDisplayName,
} from "../../../../src/share-contract.ts";

/** Who signed in, as the identity provider reports them. */
export interface Identity {
  userId: string;
  /** One visible line, never empty. */
  name: string;
  /** The address the provider has verified, or null. */
  email: string | null;
}
export type Exchange = (code: string, verifier: string) => Promise<Identity | null>;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const timeoutMs = 10_000;
const string = (value: unknown) => (typeof value === "string" ? value : "");
// Text the database cannot store: a lone surrogate is not UTF-8.
const malformed = /[\uD800-\uDFFF]/u;
const address = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u;

/**
 * Trades an authorization code and its PKCE verifier for the identity behind
 * them, as a public OAuth client: no client secret. The provider's tokens are
 * read once and dropped. Null for every failure: a refused code, a provider
 * that does not answer in time, or an identity without a subject.
 */
export function createExchange(options: {
  issuer: string;
  clientId: string;
  redirectUri: string;
  fetch: Fetch;
}): Exchange {
  const issuer = options.issuer.replace(/\/+$/, "");
  async function ask(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("Identity provider timed out"));
      }, timeoutMs);
    });
    const answer = (async () => {
      const response = await options.fetch(issuer + path, {
        ...init,
        redirect: "manual",
        signal: controller.signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error("Identity provider refused");
      }
      const data: unknown = await response.json();
      if (typeof data !== "object" || data === null) throw new Error("Not a JSON object");
      return data as Record<string, unknown>;
    })();
    // A fetch that ignores the signal still ends at the timeout, and its late failure is handled.
    answer.catch(() => undefined);
    try {
      return await Promise.race([answer, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  return async (code, verifier) => {
    try {
      const tokens = await ask("/oauth/token", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: options.redirectUri,
          client_id: options.clientId,
          code_verifier: verifier,
        }).toString(),
      });
      const accessToken = string(tokens.access_token);
      if (!accessToken) return null;
      const claims = await ask("/oauth/userinfo", {
        headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
      });
      const userId = string(claims.sub);
      if (!userId || userId.length > 191 || /\p{Cc}/u.test(userId) || malformed.test(userId))
        return null;
      const email = string(claims.email).trim();
      const name =
        [claims.name, claims.preferred_username, email.slice(0, Math.max(email.indexOf("@"), 0))]
          .map((candidate) => shareDisplayName(string(candidate), limits.displayNameChars))
          .find((candidate) => candidate && !malformed.test(candidate)) ?? "Reviewer";
      const verified =
        claims.email_verified === true &&
        email.length <= limits.emailChars &&
        address.test(email) &&
        !malformed.test(email);
      return { userId, name, email: verified ? email : null };
    } catch {
      return null;
    }
  };
}

/**
 * Reviewer sign-in against an identity provider, for the viewer served at
 * `shareOrigin`. Null while the deployment names no provider or no OAuth
 * client, so the service works before the OAuth application exists.
 */
export function signInAt(options: {
  issuer: string | null;
  clientId: string;
  shareOrigin: string;
  fetch: Fetch;
}) {
  const { clientId, fetch } = options;
  const issuer = options.issuer?.replace(/\/+$/, "");
  if (!issuer || !clientId) return null;
  return {
    signIn: { authorizeUrl: issuer + "/oauth/authorize", clientId, scope: SHARE_SIGN_IN_SCOPE },
    exchange: createExchange({ issuer, clientId, redirectUri: options.shareOrigin + "/", fetch }),
  };
}
