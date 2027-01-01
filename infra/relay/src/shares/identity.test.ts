import { afterEach, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { SHARE_LIMITS as limits, SHARE_SIGN_IN_SCOPE } from "../../../../src/share-contract.ts";
import { clerkFrontendApiOrigin } from "../Config.ts";
import { createExchange, signInAt } from "./identity.ts";

const issuer = "https://accounts.test";
const verifier = "v".repeat(43);
const answer = (body: unknown, status = 200) =>
  typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
const granted = { access_token: "provider-access-token", token_type: "Bearer" };

// The provider's two answers, either a response or what `fetch` does instead of answering.
type Answer = Response | (() => Promise<Response>);
function provider(token: Answer, userinfo: Answer = answer({})) {
  const calls: Request[] = [];
  const exchange = createExchange({
    issuer,
    clientId: "share-viewer",
    redirectUri: "https://share.test/",
    async fetch(url, init) {
      // As `fetch` does, this refuses a request it could not send.
      calls.push(new Request(url, init));
      const next = url.endsWith("/oauth/token") ? token : userinfo;
      return typeof next === "function" ? next() : next;
    },
  });
  return { calls, exchange };
}
const attempt = (claims: unknown) =>
  provider(answer(granted), answer(claims)).exchange("code", verifier);
// Who signed in, where the test expects someone to.
const identify = async (claims: unknown) => {
  const result = await attempt(claims);
  if ("failed" in result) throw new Error(result.failed);
  return result;
};

afterEach(() => {
  vi.useRealTimers();
});

it("trades the code as a public client, then reads who it is with the access token", async () => {
  const { calls, exchange } = provider(
    answer({ ...granted, refresh_token: "provider-refresh-token", id_token: "provider-id-token" }),
    answer({ sub: "user_1", name: "Ada Lovelace", email: "ada@example.org", email_verified: true }),
  );
  const identity = await exchange("the code", verifier);
  // Nothing of the provider's tokens comes back: only who signed in.
  expect(identity).toEqual({ userId: "user_1", name: "Ada Lovelace", email: "ada@example.org" });

  expect(calls.map((call) => call.url)).toEqual([
    issuer + "/oauth/token",
    issuer + "/oauth/userinfo",
  ]);
  const [token, userinfo] = calls as [Request, Request];
  expect(token.method).toBe("POST");
  expect(token.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
  // No client secret in any form.
  expect(token.headers.has("authorization")).toBe(false);
  expect([...new URLSearchParams(await token.text())]).toEqual([
    ["grant_type", "authorization_code"],
    ["code", "the code"],
    ["redirect_uri", "https://share.test/"],
    ["client_id", "share-viewer"],
    ["code_verifier", verifier],
  ]);
  expect(userinfo.method).toBe("GET");
  expect(userinfo.body).toBeNull();
  expect(userinfo.headers.get("authorization")).toBe("Bearer provider-access-token");
  for (const request of [token, userinfo]) expect(request.redirect).toBe("manual");
});

it("keeps an email address only when the provider has verified it", async () => {
  const claims = { sub: "user_1", name: "Ada", email: "ada@example.org" };
  expect((await identify({ ...claims, email_verified: true })).email).toBe("ada@example.org");
  for (const email_verified of [false, "true", 1, null, undefined])
    expect(await identify({ ...claims, email_verified })).toEqual({
      userId: "user_1",
      name: "Ada",
      email: null,
    });
  // An address is one local part and one domain, without spaces, and fits its column.
  const longest = "a".repeat(limits.emailChars - "@example.org".length) + "@example.org";
  for (const [email, kept] of [
    ["  ada@example.org\n", "ada@example.org"],
    [longest, longest],
    ["a" + longest, null],
    ["ada", null],
    ["@example.org", null],
    ["ada@", null],
    ["ada@example@org", null],
    ["ada lovelace@example.org", null],
    ["ada@exam\u0000ple.org", null],
    ["ada@example.org\uD800", null],
    ["", null],
    [7, null],
  ] as const)
    expect((await identify({ ...claims, email, email_verified: true })).email, String(email)).toBe(
      kept,
    );
});

it("names the reviewer by the first of name, username and address that shows, as one line", async () => {
  const name = async (claims: object) => (await identify({ sub: "user_1", ...claims })).name;
  const all = { name: "Ada Lovelace", preferred_username: "ada", email: "countess@example.org" };
  expect(await name(all)).toBe("Ada Lovelace");
  expect(await name({ ...all, name: "" })).toBe("ada");
  expect(await name({ ...all, name: undefined, preferred_username: 7 })).toBe("countess");
  // The address names the reviewer whether or not it is verified.
  expect(await identify({ sub: "user_1", email: "countess@example.org" })).toEqual({
    userId: "user_1",
    name: "countess",
    email: null,
  });
  // A name that shows nothing, or that cannot be stored, is no name.
  for (const hidden of ["\u200B", " \n ", "\u202E\u2066", "Ada\uD800"])
    expect(await name({ ...all, name: hidden })).toBe("ada");
  for (const claims of [{}, { name: " ", preferred_username: "\u200B" }, { email: "@example.org" }])
    expect(await name(claims)).toBe("Reviewer");
  expect(await name({ email: "no-at-sign" })).toBe("Reviewer");
  // Stored like every display name: one visible line of at most 80 characters.
  expect(await name({ name: "  Ada\u202E \n Lovelace\u200B " })).toBe("Ada Lovelace");
  expect(await name({ name: "\u{1F600}".repeat(limits.displayNameChars + 5) })).toBe(
    "\u{1F600}".repeat(limits.displayNameChars),
  );
});

it("signs no one in without a subject that can be stored", async () => {
  const claims = { name: "Ada", email: "ada@example.org", email_verified: true };
  expect((await identify({ ...claims, sub: "u".repeat(191) })).userId).toHaveLength(191);
  for (const sub of [
    undefined,
    null,
    "",
    7,
    ["user_1"],
    "u".repeat(192),
    "user\u0000",
    "user\uDC00",
  ])
    expect(await attempt({ ...claims, sub }), String(sub)).toEqual({
      failed: "userinfo answered no usable subject",
    });
});

it("signs no one in when the provider refuses, misbehaves or cannot be reached, and names the step", async () => {
  const claims = answer({ sub: "user_1" });
  const refuse = () => answer({ error: "invalid_grant" }, 400);
  const fails = async () => {
    throw new TypeError("fetch failed");
  };
  // What the log gets is a step and a status: nothing the provider wrote, such as `invalid_grant`.
  for (const [token, userinfo, failed] of [
    [refuse(), claims, "token answered 400"],
    [answer(granted, 500), claims, "token answered 500"],
    // An answer that is not the provider's own: the exchange follows no redirect.
    [answer(granted, 302), claims, "token answered 302"],
    [answer("<html>Sign in</html>"), claims, "token answered no JSON object"],
    [answer("null"), claims, "token answered no JSON object"],
    [answer("[]"), claims, "token answered no access token"],
    [answer({ token_type: "Bearer" }), claims, "token answered no access token"],
    [answer({ access_token: "" }), claims, "token answered no access token"],
    [answer({ access_token: 7 }), claims, "token answered no access token"],
    // A token that cannot be a header value is never sent.
    [answer({ access_token: "a\nb" }), claims, "userinfo unreachable"],
    [fails, claims, "token unreachable"],
    [answer(granted), answer({ sub: "user_1" }, 401), "userinfo answered 401"],
    [answer(granted), answer({ sub: "user_1" }, 301), "userinfo answered 301"],
    [answer(granted), answer("{"), "userinfo answered no JSON object"],
    [answer(granted), answer('"user_1"'), "userinfo answered no JSON object"],
    [answer(granted), fails, "userinfo unreachable"],
  ] as const) {
    const { calls, exchange } = provider(token, userinfo);
    expect(await exchange("code", verifier)).toEqual({ failed });
    expect(calls.length).toBeLessThanOrEqual(2);
  }
  // A refused code never reaches the identity request.
  const { calls, exchange } = provider(refuse(), claims);
  await exchange("code", verifier);
  expect(calls).toHaveLength(1);
});

it.each(["/oauth/token", "/oauth/userinfo"])(
  "gives up on %s after ten seconds and aborts the request",
  async (slow) => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const exchange = createExchange({
      issuer,
      clientId: "share-viewer",
      redirectUri: "https://share.test/",
      fetch(url, init) {
        signals.push(init.signal!);
        // The slow endpoint never answers, and ignores the abort.
        return url.endsWith(slow)
          ? new Promise<Response>(() => {})
          : Promise.resolve(answer(granted));
      },
    });
    let settled: unknown = "pending";
    const pending = exchange("code", verifier).then((identity) => (settled = identity));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ failed: slow.slice("/oauth/".length) + " timed out" });
    expect(signals.at(-1)!.aborted).toBe(true);
    // Nothing is left running once the exchange has answered.
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("clears its timer when the provider answers in time", async () => {
  vi.useFakeTimers();
  expect(await identify({ sub: "user_1" })).toMatchObject({ userId: "user_1" });
  expect(vi.getTimerCount()).toBe(0);
});

it("offers sign-in only where the deployment names a provider and an OAuth client", async () => {
  const fetch = async () => answer(granted);
  const shareOrigin = "https://share.test";
  for (const [provider, clientId] of [
    [null, "share-viewer"],
    ["", "share-viewer"],
    [issuer, ""],
    [null, ""],
  ] as const)
    expect(signInAt({ issuer: provider, clientId, shareOrigin, fetch })).toBeNull();

  // The issuer is where Clerk serves the instance, which its publishable key names.
  const key = (host: string) => "pk_live_" + Buffer.from(host + "$").toString("base64");
  expect(clerkFrontendApiOrigin(key("clerk.example.org"))).toBe("https://clerk.example.org");
  expect(() => clerkFrontendApiOrigin("pk_live_")).toThrow();
  const calls: Request[] = [];
  const account = signInAt({
    issuer: clerkFrontendApiOrigin(key("clerk.example.org")) + "/",
    clientId: "share-viewer",
    shareOrigin,
    async fetch(url, init) {
      calls.push(new Request(url, init));
      return url.endsWith("/token") ? answer(granted) : answer({ sub: "user_1" });
    },
  })!;
  expect(account.signIn).toEqual({
    authorizeUrl: "https://clerk.example.org/oauth/authorize",
    clientId: "share-viewer",
    scope: SHARE_SIGN_IN_SCOPE,
  });
  expect(await account.exchange("code", verifier)).toMatchObject({ userId: "user_1" });
  expect(calls.map((call) => call.url)).toEqual([
    "https://clerk.example.org/oauth/token",
    "https://clerk.example.org/oauth/userinfo",
  ]);
  // The viewer's page is the redirect URI: the share origin and a slash.
  expect(new URLSearchParams(await calls[0]!.text()).get("redirect_uri")).toBe(
    "https://share.test/",
  );
});
