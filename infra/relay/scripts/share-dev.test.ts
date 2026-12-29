import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, expect, it } from "@effect/vitest";
import { PGlite } from "@electric-sql/pglite";
import { vi } from "vite-plus/test";
import {
  SHARE_HEADER_ACCOUNT,
  SHARE_HEADER_LINK,
  SHARE_HEADER_PARTICIPANT,
  SHARE_HEADER_PDF_PAGES,
  SHARE_HEADER_PDF_SHA256,
  SHARE_LIMITS,
  SHARE_SIGN_IN_SCOPE,
  type ShareAccountView,
  type ShareAuthorView,
  type ShareChangesResponse,
  type ShareCreateResponse,
  type ShareError,
  type ShareGuestCommentsResponse,
  type ShareGuestView,
  type ShareParticipantClaimResponse,
  type ShareParticipantCreateResponse,
  type ShareSessionCreateResponse,
} from "../../../src/share-contract.ts";
import { createShareDev } from "./share-dev.ts";

const origin = "http://127.0.0.1:8791";
const pdf = "%PDF-1.7 development";
const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const create = (bearer = "papilot-share-dev") =>
  new Request(origin + "/v1/client/shares", {
    method: "POST",
    headers: { authorization: "Bearer " + bearer },
    body: JSON.stringify({ title: "Draft" }),
  });

it("keeps links, PDFs and comments across restarts and gives each run a new development owner", async () => {
  const data = await mkdtemp(join(tmpdir(), "papilot-share-dev-"));
  const stored = () => readdir(join(data, "objects"), { recursive: true });
  type Dev = Awaited<ReturnType<typeof createShareDev>>;
  try {
    const first = await createShareDev(data, origin);
    let link: Record<string, string>;
    let reviewer: Record<string, string>;
    let share: ShareCreateResponse;
    const author = () => ({ authorization: "Bearer " + share.authorKey });
    const upload = (app: Dev, bytes: string, version: number, announced = sha(bytes)) =>
      app.fetch(
        new Request(
          origin + "/api/author/shares/" + share.shareId + "/versions/" + version + "/pdf",
          {
            method: "PUT",
            headers: {
              ...author(),
              "content-length": String(bytes.length),
              [SHARE_HEADER_PDF_SHA256]: announced,
              [SHARE_HEADER_PDF_PAGES]: "1",
            },
            body: bytes,
          },
        ),
      );
    const file = (version: number, bytes: string) =>
      join(share.shareId, "v" + version + "-" + sha(bytes));
    try {
      expect((await first.fetch(create("not-the-development-bearer"))).status).toBe(401);
      const created = await first.fetch(create());
      expect(created.status).toBe(201);
      share = (await created.json()) as ShareCreateResponse;
      expect(share.shareOrigin).toBe(origin);
      expect(share.linkUrl.startsWith(origin + "/#")).toBe(true);
      link = { [SHARE_HEADER_LINK]: share.linkUrl.slice((origin + "/#").length) };

      // Bytes that do not match the announced hash leave no file behind.
      expect((await upload(first, pdf, 1, sha("another file"))).status).toBe(400);
      expect(await stored()).toEqual([share.shareId]);
      expect((await upload(first, pdf, 1)).status).toBe(200);
      expect(await stored()).toContain(file(1, pdf));

      const joined = await first.fetch(
        new Request(origin + "/api/s/participants", {
          method: "POST",
          headers: link,
          body: JSON.stringify({ displayName: "Ada" }),
        }),
      );
      const { participantToken } = (await joined.json()) as ShareParticipantCreateResponse;
      reviewer = { ...link, [SHARE_HEADER_PARTICIPANT]: participantToken! };
      const saved = await first.fetch(
        new Request(origin + "/api/s/comments/" + crypto.randomUUID(), {
          method: "PUT",
          headers: reviewer,
          body: JSON.stringify({
            kind: null,
            page: 0,
            rect: [0, 0, 1, 1],
            rects: [],
            quote: "",
            body: "Kept",
            version: 1,
          }),
        }),
      );
      expect(saved.status).toBe(201);

      // Each of these waits for its PDF, so it holds room for the largest one.
      const { storedBytesPerAccount, pdfBytes } = SHARE_LIMITS;
      for (let i = 0; i < Math.floor((storedBytesPerAccount - pdf.length) / pdfBytes); i++)
        expect((await first.fetch(create())).status).toBe(201);
      expect((await first.fetch(create())).status).toBe(429);
    } finally {
      await first.close();
    }

    const second = await createShareDev(data, origin);
    try {
      expect((await second.fetch(create())).status).toBe(201);
      const open = (query = "") =>
        second.fetch(new Request(origin + "/api/s/pdf" + query, { headers: link }));
      expect((await open()).status).toBe(200);
      expect(await (await open()).text()).toBe(pdf);
      const list = await second.fetch(
        new Request(origin + "/api/s/comments", { headers: reviewer }),
      );
      const { participant, comments } = (await list.json()) as ShareGuestCommentsResponse;
      expect(participant?.displayName).toBe("Ada");
      expect(comments.map((comment) => [comment.body, comment.version, comment.pending])).toEqual([
        ["Kept", 1, true],
      ]);

      // The link moves to newer versions. The first keeps its file for the comment made on it;
      // the second has none when the third arrives, and the cleanup removes its file.
      const [newer, newest] = ["%PDF-1.7 second", "%PDF-1.7 third"];
      expect((await upload(second, newer, 2)).status).toBe(200);
      expect((await stored()).filter((path) => path.startsWith(share.shareId + sep)).sort()).toEqual(
        [file(1, pdf), file(2, newer)].sort(),
      );
      expect((await upload(second, newest, 3)).status).toBe(200);
      await second.gc();
      expect((await stored()).filter((path) => path.startsWith(share.shareId + sep)).sort()).toEqual(
        [file(1, pdf), file(3, newest)].sort(),
      );
      expect(await (await open()).text()).toBe(newest);
      expect(await (await open("?version=1")).text()).toBe(pdf);
      expect((await open("?version=2")).status).toBe(404);
      const seen = await second.fetch(new Request(origin + "/api/s/share", { headers: link }));
      expect(((await seen.json()) as ShareGuestView).versions.map((v) => v.pdf !== null)).toEqual(
        [true, false, true],
      );

      // The author has nothing of the reviewer until the reviewer sends.
      const changes = async () =>
        (await (
          await second.fetch(
            new Request(origin + "/api/author/shares/" + share.shareId + "/changes", {
              headers: author(),
            }),
          )
        ).json()) as ShareChangesResponse;
      expect((await changes()).changes).toEqual([]);
      const sent = await second.fetch(
        new Request(origin + "/api/s/send", { method: "POST", headers: reviewer }),
      );
      expect(await sent.json()).toEqual({ sentAt: expect.any(String), changes: 1 });
      expect(
        (await changes()).changes.map((change) =>
          change.type === "comment" ? change.comment.body : change.participant.displayName,
        ),
      ).toEqual(["Ada", "Kept"]);
      // A path that cannot be decoded names no file.
      expect((await second.fetch(new Request(origin + "/%zz.js"))).status).toBe(404);
    } finally {
      await second.close();
    }
  } finally {
    await rm(data, { recursive: true, force: true });
  }
}, 120000);

it("refuses data made with other share tables and leaves it where it is", async () => {
  const data = await mkdtemp(join(tmpdir(), "papilot-share-dev-"));
  const rewrite = async (statement: string) => {
    const pg = await PGlite.create(join(data, "postgres"));
    await pg.exec(statement);
    await pg.close();
  };
  const refusal =
    "The share development data in " +
    data +
    " was made with other share tables. Delete that directory, or set PAPILOT_SHARE_DATA to a new one.";
  try {
    // Data this checkout made opens again.
    for (let run = 0; run < 2; run++) await (await createShareDev(data, origin)).close();
    // A migration of the same name was applied with another text.
    await rewrite(
      "update drizzle.__drizzle_migrations set hash = 'another text' where name like '%_share_links'",
    );
    await expect(createShareDev(data, origin)).rejects.toThrow(refusal);
    // Or one was applied that this checkout does not have.
    await rewrite(
      "update drizzle.__drizzle_migrations set name = '20000101000000_gone' where name like '%_share_links'",
    );
    await expect(createShareDev(data, origin)).rejects.toThrow(refusal);
    expect(await readdir(data)).toContain("postgres");
  } finally {
    await rm(data, { recursive: true, force: true });
  }
}, 120000);

it("refuses to run in production", async () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await expect(
      createShareDev(join(tmpdir(), "papilot-share-dev-unused"), origin),
    ).rejects.toThrow("disabled in production");
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
});

// The development identity provider, driven as a browser and the viewer drive it.
// Nothing listens at this origin: every request stays in the process.
const devOrigin = "http://127.0.0.1:8799";
const verifier = "development-verifier".padEnd(43, "-");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = "st&ate=<1>";
async function signInDev() {
  const data = await mkdtemp(join(tmpdir(), "papilot-share-idp-"));
  const app = await createShareDev(data, devOrigin);
  const network = vi.spyOn(globalThis, "fetch");
  const get = (path: string, headers: Record<string, string> = {}) =>
    app.fetch(new Request(devOrigin + path, { headers }));
  const send = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    app.fetch(
      new Request(devOrigin + path, {
        method,
        headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  // The viewer's request to the provider, with fields changed, removed (null) or added.
  const authorize = (patch: Record<string, string | null> = {}, extra = "") => {
    const url = new URL(devOrigin + "/dev/idp/oauth/authorize");
    const fields: Record<string, string | null> = {
      response_type: "code",
      client_id: "papilot-share-dev",
      redirect_uri: devOrigin + "/",
      scope: SHARE_SIGN_IN_SCOPE,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...patch,
    };
    for (const [key, value] of Object.entries(fields))
      if (value !== null) url.searchParams.set(key, value);
    return app.fetch(new Request(url.href + extra));
  };
  // The code the provider sends the browser back with.
  const codeFor = async (identity: Record<string, string>, extra = "") => {
    const response = await authorize(identity, extra);
    expect(response.status).toBe(302);
    const back = new URL(response.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(devOrigin + "/");
    expect([...back.searchParams.keys()]).toEqual(["code", "state"]);
    expect(back.searchParams.get("state")).toBe(state);
    return back.searchParams.get("code")!;
  };
  const token = (code: string, patch: Record<string, string> = {}) =>
    app.fetch(
      new Request(devOrigin + "/dev/idp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: devOrigin + "/",
          client_id: "papilot-share-dev",
          code_verifier: verifier,
          ...patch,
        }).toString(),
      }),
    );
  const close = async () => {
    // The provider and the exchange never left the process.
    expect(network).not.toHaveBeenCalled();
    await app.close();
    await rm(data, { recursive: true, force: true });
  };
  return { app, get, send, authorize, codeFor, token, close };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("plays the identity provider: a form to say who signs in, and codes bound to their verifier", async () => {
  const dev = await signInDev();
  try {
    const { signIn, account } = (await (await dev.get("/api/account")).json()) as ShareAccountView;
    expect(account).toBeNull();
    expect(signIn).toEqual({
      authorizeUrl: devOrigin + "/dev/idp/oauth/authorize",
      clientId: "papilot-share-dev",
      scope: SHARE_SIGN_IN_SCOPE,
    });

    // A request the provider would not send back to the viewer is refused, with or without an identity.
    for (const patch of [
      { response_type: "token" },
      { response_type: null },
      { client_id: "another-client" },
      { redirect_uri: devOrigin },
      { redirect_uri: devOrigin + "/callback" },
      { redirect_uri: "https://elsewhere.example/" },
      { redirect_uri: null },
      { code_challenge_method: "plain" },
      { code_challenge_method: null },
      { code_challenge: null },
      { code_challenge: "too-short" },
    ])
      for (const identity of [{}, { name: "Ada", email: "ada@example.org" }]) {
        const refused = await dev.authorize({ ...patch, ...identity });
        expect(refused.status, JSON.stringify(patch)).toBe(400);
        expect(refused.headers.has("location")).toBe(false);
        expect(refused.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      }

    // Without an identity: a plain form that comes back to the same place, under its own policy.
    for (const page of [
      await dev.authorize(),
      await dev.authorize({ name: "Ada <b>", email: " " }),
    ]) {
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(page.headers.get("content-security-policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      );
      expect(page.headers.get("cache-control")).toBe("private, no-store");
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");
      const html = await page.text();
      expect(html).not.toMatch(/<script|javascript:|\son\w+=/i);
      expect(html).toContain('<form method="get" action="/dev/idp/oauth/authorize">');
      // The request rides along in hidden fields, as text.
      for (const [name, value] of [
        ["response_type", "code"],
        ["client_id", "papilot-share-dev"],
        ["redirect_uri", devOrigin + "/"],
        ["scope", SHARE_SIGN_IN_SCOPE],
        ["state", "st&#38;ate=&#60;1&#62;"],
        ["code_challenge", challenge],
        ["code_challenge_method", "S256"],
      ])
        expect(html).toContain(`<input type="hidden" name="${name}" value="${value}">`);
      expect(html).toMatch(/<input id="name" name="name" type="text"[^>]*>/);
      expect(html).toMatch(/<input id="email" name="email" type="email"[^>]* required>/);
      expect(html).toContain(
        '<input type="hidden" name="email_verified" value="false">\n' +
          '  <label><input type="checkbox" name="email_verified" value="true" checked> Email verified</label>',
      );
      expect(html).not.toContain("<b>");
    }

    // With one: back to the viewer with a code, which opens the identity once, to its verifier.
    const userinfo = async (bearer?: string) =>
      dev.get("/dev/idp/oauth/userinfo", bearer ? { authorization: "Bearer " + bearer } : {});
    const sub = "user_dev_" + sha("ada@example.org").slice(0, 16);
    const code = await dev.codeFor({ name: "Ada Lovelace", email: " Ada@Example.org " });
    const granted = await dev.token(code);
    expect(granted.status).toBe(200);
    expect(granted.headers.get("cache-control")).toBe("private, no-store");
    const tokens = (await granted.json()) as Record<string, string>;
    expect(tokens).toEqual({
      access_token: expect.stringMatching(/^[\w-]{43}$/),
      token_type: "Bearer",
    });
    expect(await (await userinfo(tokens.access_token)).json()).toEqual({
      sub,
      name: "Ada Lovelace",
      email: "Ada@Example.org",
      email_verified: true,
    });
    for (const bearer of [undefined, "unknown", code])
      expect((await userinfo(bearer)).status).toBe(401);

    // A code used twice, a wrong verifier, another client or redirect, or no such code: refused.
    const refused = async (response: Response) => {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_grant" });
    };
    await refused(await dev.token(code));
    for (const patch of [
      { code_verifier: "w".repeat(43) },
      { code_verifier: "" },
      { client_id: "another-client" },
      { redirect_uri: devOrigin },
      { grant_type: "refresh_token" },
    ]) {
      const spent = await dev.codeFor({ name: "Ada", email: "ada@example.org" });
      await refused(await dev.token(spent, patch));
      // The failed attempt spent the code.
      await refused(await dev.token(spent));
    }
    await refused(await dev.token("unknown"));
    await refused(await dev.token(""));

    // The checkbox decides whether the address is verified: unchecked sends only the hidden "false".
    for (const [extra, verified] of [
      ["", true],
      ["&email_verified=false", false],
      ["&email_verified=false&email_verified=true", true],
    ] as const) {
      const next = await dev.codeFor({ name: "", email: "ada@example.org" }, extra);
      const { access_token } = (await (await dev.token(next)).json()) as Record<string, string>;
      // The same address is the same account, however it is written.
      expect(await (await userinfo(access_token)).json()).toEqual({
        sub,
        name: "",
        email: "ada@example.org",
        email_verified: verified,
      });
    }
    const someoneElse = await dev.codeFor({ name: "Bo", email: "bo@example.org" });
    const other = (await (await dev.token(someoneElse)).json()) as Record<string, string>;
    expect(((await (await userinfo(other.access_token)).json()) as { sub: string }).sub).not.toBe(
      sub,
    );

    // A code lasts ten minutes.
    const late = await dev.codeFor({ name: "Ada", email: "ada@example.org" });
    const soon = await dev.codeFor({ name: "Ada", email: "ada@example.org" });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60_000 - 1_000);
    expect((await dev.token(soon)).status).toBe(200);
    vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60_000 + 1_000);
    await refused(await dev.token(late));

    // The provider is only these three routes.
    for (const [method, path] of [
      ["GET", "/dev/idp/oauth/token"],
      ["POST", "/dev/idp/oauth/authorize"],
      ["POST", "/dev/idp/oauth/userinfo"],
      ["GET", "/dev/idp/"],
      ["GET", "/dev/idp/.well-known/openid-configuration"],
    ] as const)
      expect((await dev.app.fetch(new Request(devOrigin + path, { method }))).status).toBe(404);
  } finally {
    await dev.close();
  }
}, 120000);

it("signs a reviewer in through the development provider, as one account on every device", async () => {
  const dev = await signInDev();
  try {
    const created = await dev.app.fetch(
      new Request(devOrigin + "/v1/client/shares", {
        method: "POST",
        headers: { authorization: "Bearer papilot-share-dev" },
        body: JSON.stringify({ title: "Draft" }),
      }),
    );
    const share = (await created.json()) as ShareCreateResponse;
    const link = { [SHARE_HEADER_LINK]: share.linkUrl.slice((devOrigin + "/#").length) };
    const author = { authorization: "Bearer " + share.authorKey };
    const uploaded = await dev.app.fetch(
      new Request(devOrigin + "/api/author/shares/" + share.shareId + "/versions/1/pdf", {
        method: "PUT",
        headers: {
          ...author,
          "content-length": String(pdf.length),
          [SHARE_HEADER_PDF_SHA256]: sha(pdf),
          [SHARE_HEADER_PDF_PAGES]: "1",
        },
        body: pdf,
      }),
    );
    expect(uploaded.status).toBe(200);
    // A reviewer writes a comment and sends it: the author has reviewers from their first send.
    const comment = async (headers: Record<string, string>) => {
      const saved = await dev.send("PUT", "/api/s/comments/" + crypto.randomUUID(), headers, {
        ...{ kind: null, page: 0, rect: [0, 0, 1, 1], rects: [], quote: "" },
        ...{ body: "Comment", version: 1 },
      });
      expect(saved.status).toBe(201);
      expect((await dev.send("POST", "/api/s/send", headers)).status).toBe(200);
    };
    // What the viewer does when the provider sends the browser back.
    const session = async (code: string, used = verifier) =>
      dev.send("POST", "/api/account/session", {}, { code, verifier: used });
    const signIn = async (identity: Record<string, string>, extra = "") => {
      const response = await session(await dev.codeFor(identity, extra));
      expect(response.status).toBe(201);
      const body = (await response.json()) as ShareSessionCreateResponse;
      return { ...body, headers: { ...link, [SHARE_HEADER_ACCOUNT]: body.sessionToken } };
    };

    const phone = await signIn({ name: "Ada Lovelace", email: "ada@example.org" });
    expect(phone.account).toEqual({ name: "Ada Lovelace", email: "ada@example.org" });
    const who = await dev.get("/api/account", phone.headers);
    expect(((await who.json()) as ShareAccountView).account).toEqual(phone.account);

    // A code is good for one sign-in, with the verifier it was asked for.
    const failed = async (response: Response) => {
      expect(response.status).toBe(400);
      expect(((await response.json()) as ShareError).code).toBe("sign_in_failed");
    };
    const code = await dev.codeFor({ name: "Ada", email: "ada@example.org" });
    await failed(await session(code, "w".repeat(43)));
    await failed(await session(code));
    await failed(await session("unknown-code"));

    // The first comment creates the account's participant, without a token.
    const join = (headers: Record<string, string>, displayName: string) =>
      dev.send("POST", "/api/s/participants", headers, { displayName });
    const first = await join(phone.headers, "Ada");
    expect(first.status).toBe(201);
    const participant = (await first.json()) as ShareParticipantCreateResponse;
    expect(participant).toEqual({ participantId: expect.any(String), displayName: "Ada" });

    // The same address on a second device is the same account: one reviewer, and a
    // guest that device had becomes theirs.
    const guest = (await (
      await join(link, "Laptop guest")
    ).json()) as ShareParticipantCreateResponse;
    const laptop = await signIn({ name: "", email: "ADA@example.org" });
    // Without a name the provider's address names the reviewer.
    expect(laptop.account).toEqual({ name: "ADA", email: "ADA@example.org" });
    const claimed = await dev.send("POST", "/api/s/participants/claim", {
      ...laptop.headers,
      [SHARE_HEADER_PARTICIPANT]: guest.participantToken!,
    });
    expect((await claimed.json()) as ShareParticipantClaimResponse).toEqual({ participant });
    expect((await join(laptop.headers, "Again")).status).toBe(200);

    // An address the provider has not verified is not shown to the author.
    const unverified = await signIn(
      { name: "Bo", email: "bo@example.org" },
      "&email_verified=false",
    );
    expect(unverified.account).toEqual({ name: "Bo", email: null });
    expect((await join(unverified.headers, "Bo")).status).toBe(201);
    const view = () => dev.get("/api/author/shares/" + share.shareId, author);
    expect(((await (await view()).json()) as ShareAuthorView).participants).toEqual([]);
    await comment(laptop.headers);
    await comment(unverified.headers);
    expect(
      ((await (await view()).json()) as ShareAuthorView).participants
        .map((p) => [p.displayName, p.email, p.commentCount])
        .sort(),
    ).toEqual([
      ["Ada", "ada@example.org", 1],
      ["Bo", null, 1],
    ]);

    // Signing out ends that device's session only.
    expect((await dev.send("DELETE", "/api/account/session", phone.headers)).status).toBe(204);
    const gone = await dev.get("/api/s/comments", phone.headers);
    expect([gone.status, ((await gone.json()) as ShareError).code]).toEqual([401, "signed_out"]);
    const list = await dev.get("/api/s/comments", laptop.headers);
    expect(((await list.json()) as ShareGuestCommentsResponse).participant).toEqual(participant);
  } finally {
    await dev.close();
  }
}, 120000);
