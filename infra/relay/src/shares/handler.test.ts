import { createHash } from "node:crypto";
import { beforeAll, afterAll, beforeEach, expect, it } from "@effect/vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { SHARE_LIMITS as limits, SHARE_SIGN_IN_SCOPE } from "../../../../src/share-contract.ts";
import { pgliteTransaction } from "../persistence/pglite.ts";
import {
  relayShareComments,
  relayShareGc,
  relayShareParticipants,
  relayShares,
  relayShareSessions,
} from "../persistence/schema.ts";
import { accounts, deleteAccountShares } from "./accounts.ts";
import { day, Failure, matches } from "./core.ts";
import { collect } from "./objects.ts";
import { handle, type Service } from "./handler.ts";
import type { Identity } from "./identity.ts";

const pg = new PGlite();
// Every statement sent to the database.
const statements: string[] = [];
const db = drizzle({ client: pg, logger: { logQuery: (query) => void statements.push(query) } });
const transaction = pgliteTransaction(db);
const origin = "https://share.test";
const account = accounts(transaction, origin);
const pdf = "%PDF-1.7";
const other = "%PDF-1.6 other";
const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const objects = new Map<string, string>();
let puts = 0;
// Runs after the object is stored and before the upload is finalized.
let duringPut: (() => Promise<unknown>) | undefined;
let rejectDelete = false;
let blocked = "";
// Every limiter call, as [scope, key].
const limited: [string, string][] = [];
// The identity provider: who each authorization code stands for, and what it was asked.
const identities = new Map<string, Identity>();
const exchanged: [string, string][] = [];
const signIn = {
  authorizeUrl: "https://accounts.test/oauth/authorize",
  clientId: "share-viewer",
  scope: SHARE_SIGN_IN_SCOPE,
};
// Whether the deployment names an identity provider.
let configured = true;
const service: Service = {
  transaction,
  get account() {
    return configured
      ? {
          signIn,
          async exchange(code: string, verifier: string) {
            exchanged.push([code, verifier]);
            return identities.get(code) ?? { failed: "token answered 400" };
          },
        }
      : null;
  },
  async allow(scope, key) {
    limited.push([scope, key]);
    return blocked !== scope;
  },
  async asset(path) {
    const headers = { "access-control-allow-origin": "*", "content-type": "text/html" };
    return path === "index.html"
      ? new Response("Viewer", { headers })
      : new Response(null, { status: 404 });
  },
  objects: {
    async put(key, stream, checksum) {
      const content = await new Response(stream).text();
      if (sha(content) !== checksum) throw new Failure({ code: "hash_mismatch" });
      puts += 1;
      objects.set(key, content);
      const hook = duringPut;
      duringPut = undefined;
      await hook?.();
      return content.length;
    },
    async get(key, size) {
      const content = objects.get(key);
      return content === undefined ? null : new Response(content.slice(0, size)).body;
    },
    async delete(key) {
      if (rejectDelete) throw Error("busy");
      for (const stored of [...objects.keys()])
        if (key.endsWith("/") ? stored.startsWith(key) : stored === key) objects.delete(stored);
    },
  },
};

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./migrations/postgres" });
}, 60000);
afterAll(() => pg.close());
beforeEach(async () => {
  await db.execute(sql`truncate relay_shares, relay_share_gc, relay_share_sessions cascade`);
  objects.clear();
  puts = 0;
  blocked = "";
  limited.length = 0;
  identities.clear();
  exchanged.length = 0;
  configured = true;
  duringPut = undefined;
  rejectDelete = false;
});

type Headers = Record<string, string>;
async function send(
  status: number,
  method: string,
  path: string,
  headers: Headers = {},
  body?: unknown,
) {
  const request = new Request(origin + path, {
    method,
    // A body is JSON, as the viewer and Papilot send it, unless the test names another type.
    headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const response = await Effect.runPromise(handle(service, request));
  const text = await response.text();
  expect(response.status, method + " " + path + " " + text.slice(0, 200)).toBe(status);
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.has("access-control-allow-origin")).toBe(false);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(response.headers.has("location")).toBe(false);
  if (path.startsWith("/api/"))
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  if (text.startsWith("%PDF")) {
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-length")).toBe(String(text.length));
    expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="paper.pdf"');
    return text;
  }
  if (text === "Viewer") {
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    return text;
  }
  if (!text) return null;
  expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
  return JSON.parse(text);
}

const create = async (user = "owner") => {
  const share = await Effect.runPromise(
    account.create(
      user,
      new Request(origin, {
        method: "POST",
        body: JSON.stringify({ title: "Paper" }),
      }),
    ),
  );
  const linkToken = share.linkUrl.slice((origin + "/#").length);
  const author = { authorization: "Bearer " + share.authorKey };
  const path = "/api/author/shares/" + share.shareId;
  const link = { "X-Share-Token": linkToken };
  const join = async (displayName = "Ada") => {
    const who = await send(201, "POST", participants, link, { displayName });
    return { ...link, "X-Participant-Token": who.participantToken as string };
  };
  const upload = (bytes = pdf, expected = 200, headers: Headers = {}) =>
    send(
      expected,
      "PUT",
      path + "/pdf",
      {
        ...author,
        "content-length": String(bytes.length),
        "X-Pdf-Sha256": sha(bytes),
        "X-Pdf-Pages": "2",
        ...headers,
      },
      bytes,
    );
  const key = (bytes = pdf) => share.shareId + "/" + sha(bytes);
  const changes = (after = 0, limit = 500) =>
    send(200, "GET", path + "/changes?after=" + after + "&limit=" + limit, author);
  return { ...share, linkToken, author, path, link, join, upload, key, changes };
};
const mark = {
  page: 0,
  rect: [0, 0, 1, 1],
  rects: [[0.1, 0.2, 0.3, 0.4]],
  kind: null,
  quote: "Text",
  body: "Expand",
};
const stored = (bytes = pdf) => ({ byteSize: bytes.length, sha256: sha(bytes), pageCount: 2 });
const comments = "/api/s/comments";
const client = () => comments + "/" + crypto.randomUUID();
const participants = "/api/s/participants";
const me = participants + "/me";
const view = "/api/s/share";
const file = "/api/s/pdf";
const runGc = (now?: Date) => Effect.runPromise(collect(transaction, service.objects, now));
const queue = async () =>
  (await db.select().from(relayShareGc)).map((row) => [row.objectKey, row.reason]);

it("logs safe SQL and object store failure categories without request or driver secrets", async () => {
  const share = await create();
  const messages: unknown[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Error") messages.push(message);
  });
  const sensitive = [share.linkToken, share.authorKey, "private-driver-message", pdf];
  const cause = new Error(sensitive.join(" "));
  const request = () =>
    new Request(origin + share.path + "/pdf?token=" + share.linkToken, {
      method: "PUT",
      headers: {
        ...share.author,
        "content-length": String(pdf.length),
        "X-Pdf-Sha256": sha(pdf),
        "X-Pdf-Pages": "2",
      },
      body: pdf,
    });
  const run = async (svc: Service) => {
    const response = await Effect.runPromise(
      handle(svc, request()).pipe(Effect.provide(Logger.layer([logger]))),
    );
    expect(response.status).toBe(500);
    expect(response.body).toBeNull();
  };
  await run({
    ...service,
    transaction: () => Effect.fail(new SqlError({ reason: new ConnectionError({ cause }) })),
  });
  await run({
    ...service,
    objects: {
      ...service.objects,
      put: async () => {
        throw cause;
      },
    },
  });
  expect(messages).toHaveLength(2);
  const logs = JSON.stringify(messages);
  expect(logs).toContain("SqlError.ConnectionError");
  expect(logs).toContain("ObjectStore.put");
  for (const value of sensitive) expect(logs).not.toContain(value);
});

it("serves the viewer at the root and its files by name, without a fallback for other paths", async () => {
  const get = (path: string, method: string) =>
    Effect.runPromise(handle(service, new Request(origin + path, { method })));
  for (const method of ["GET", "HEAD"]) {
    const page = await get("/?old=1#secret", method);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("cache-control")).toBeNull();
    if (method === "HEAD") expect(page.body).toBeNull();
    else expect(await page.text()).toBe("Viewer");
    for (const path of ["/s/", "/deep/link", "/assets/viewer-missing.js?v=1", "/assets/missing%2Ecss"])
      await send(404, method, path);
    // Nothing under /api/ is ever answered with a file, and no answer there is stored.
    const unknown = await get("/api/unknown", method);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("cache-control")).toBe("private, no-store");
  }
  await send(404, "POST", "/");
  await send(404, "POST", "/deep/link");
});

it("requires the link token, a participant token of the same share, or that share's author key", async () => {
  expect(matches("a".repeat(64), "a".repeat(64))).toBe(true);
  expect(matches("a".repeat(64), "a".repeat(63) + "b")).toBe(false);
  expect(matches("", "")).toBe(false);
  const a = await create();
  const b = await create("other");
  await a.upload();
  await b.upload(other);
  const user = await a.join();
  const outsider = await b.join();
  const mixed = { ...outsider, ...a.link };
  const onlyPerson = { "X-Participant-Token": user["X-Participant-Token"] };
  const path = client();
  const created = await send(201, "PUT", path, user, mark);

  // Author API: the key of that share, as a bearer.
  for (const headers of [b.author, a.link, user, { authorization: "Bearer " + a.linkToken }, {}]) {
    await send(404, "GET", a.path, headers);
    await send(404, "GET", a.path + "/changes", headers);
    await send(404, "PUT", a.path + "/pdf", headers, pdf);
    await send(404, "POST", a.path + "/revoke", headers);
  }
  await send(404, "GET", "/api/author/shares/shr_unknown", a.author);
  // The author reads, uploads and revokes; nothing else exists on a share.
  await send(404, "GET", a.path + "/unknown", a.author);
  await send(404, "GET", a.path + "/pdf", a.author);
  await send(404, "DELETE", a.path + "/pdf", a.author);
  await send(404, "PATCH", a.path, a.author, { title: "New" });
  await send(404, "DELETE", a.path, a.author);

  // Guest API: the link token, in its header only.
  for (const headers of [a.author, onlyPerson, { "X-Share-Token": "x".repeat(22) }, {}] as const) {
    await send(404, "GET", view, headers);
    await send(404, "GET", file, headers);
    await send(404, "POST", participants, headers, { displayName: "Ada" });
  }
  await send(404, "GET", view + "?token=" + a.linkToken);

  // Participant routes: the link and a participant token of that share.
  for (const headers of [mixed, onlyPerson, a.link, a.author, {}]) {
    await send(404, "GET", comments, headers);
    await send(404, "PATCH", me, headers, { displayName: "Jan" });
    await send(404, "PUT", path, headers, mark);
    await send(404, "PUT", path, headers, "bad json");
    await send(404, "DELETE", path, headers);
  }

  // Each link reads its own share and PDF.
  expect(await send(200, "GET", file, a.link)).toBe(pdf);
  expect(await send(200, "GET", file, b.link)).toBe(other);
  expect((await send(200, "GET", view, b.link)).shareId).toBe(b.shareId);
  expect(await send(200, "GET", view, user)).toEqual({
    shareId: a.shareId,
    title: "Paper",
    authorName: null,
    expiresAt: a.expiresAt,
    pdf: { byteSize: pdf.length, pageCount: 2 },
  });

  // A client id belongs to its participant: the same id from another reviewer,
  // or through another share, is a different comment.
  const second = await a.join("Bo");
  await send(404, "DELETE", path, second);
  const theirs = await send(201, "PUT", path, second, { ...mark, body: "Mine" });
  expect(theirs.commentId).not.toBe(created.commentId);
  await send(404, "DELETE", path, outsider);
  await send(201, "PUT", path, outsider, mark);
  expect((await send(200, "GET", comments, user)).comments).toEqual([created]);
  expect((await send(200, "GET", comments, second)).comments).toEqual([theirs]);
  expect((await b.changes()).changes).toHaveLength(2);

  // Secrets are stored as hashes only.
  const rows = JSON.stringify([
    await db.select().from(relayShares),
    await db.select().from(relayShareParticipants),
  ]);
  for (const secret of [a.authorKey, a.linkToken, user["X-Participant-Token"]])
    expect(rows).not.toContain(secret);
});

it("rate limits guest writes by address and by participant, never reads", async () => {
  const a = await create();
  await a.upload();
  const who = await a.join();
  const path = client();
  await send(201, "PUT", path, who, mark);
  for (blocked of ["ip", "participant"]) {
    expect((await send(429, "PUT", path, who, mark)).code).toBe("rate_limited");
    await send(429, "PATCH", me, who, { displayName: "Jan" });
    await send(429, "DELETE", path, who);
    await send(200, "GET", comments, who);
    await send(200, "GET", view, a.link);
    await send(200, "GET", file, a.link);
  }
  // The address limiter is keyed by the caller's address and the participant
  // limiter by the hash of their token, never the token itself.
  blocked = "";
  limited.length = 0;
  const rename = new Request(origin + me, {
    method: "PATCH",
    headers: { ...who, "cf-connecting-ip": "203.0.113.7" },
    body: JSON.stringify({ displayName: "Jan" }),
  });
  expect((await Effect.runPromise(handle(service, rename))).status).toBe(200);
  expect(limited).toEqual([
    ["ip", "203.0.113.7"],
    ["participant", sha(who["X-Participant-Token"])],
  ]);
  // A method the guest API does not have is answered before any limiter or lock.
  blocked = "ip";
  limited.length = 0;
  for (const method of ["HEAD", "OPTIONS"]) await send(404, method, view, a.link);
  expect(limited).toEqual([]);
  blocked = "";
  // Reads are not limited, so they refresh "last seen" at most once a minute.
  const seen = async () => (await db.select().from(relayShareParticipants))[0]!.lastSeenAt;
  const before = await seen();
  await send(200, "GET", comments, who);
  expect(await seen()).toEqual(before);
  await db.execute(
    sql`update relay_share_participants set last_seen_at = now() - interval '2 minutes'`,
  );
  await send(200, "GET", comments, who);
  expect(Date.now() - +(await seen())).toBeLessThan(60_000);
  // Joining has no participant yet, so only the address counts.
  await send(201, "POST", participants, a.link, { displayName: "Bo" });
  blocked = "ip";
  await send(429, "POST", participants, a.link, { displayName: "Bo" });
});

it("merges renames and comments into one window and names referenced participants", async () => {
  const a = await create();
  await a.upload();
  const who = await a.join();
  const c1 = await send(201, "PUT", client(), who, mark);
  await send(201, "PUT", client(), who, mark);
  const name = await send(200, "PATCH", me, who, { displayName: "Grace" });
  expect(name).toEqual({ participantId: expect.stringMatching(/^prt_/), displayName: "Grace" });
  // The author also gets the address of a reviewer's account: none for a guest.
  const named = { ...name, email: null };
  await send(201, "PUT", client(), who, mark);
  const bo = await a.join("Bo");
  // Joining took sequence 1; the rename moved that participant row to 4.
  expect(await a.changes(0, 2)).toMatchObject({
    changes: [
      { type: "comment", seq: 2, comment: { participantId: name.participantId } },
      { type: "comment", seq: 3 },
    ],
    participants: [named],
    cursor: 3,
    more: true,
  });
  expect(await a.changes(3, 1)).toEqual({
    changes: [{ type: "participant", seq: 4, participant: named }],
    participants: [],
    cursor: 4,
    more: true,
  });
  expect(await a.changes(4, 1)).toMatchObject({
    changes: [{ type: "comment", seq: 5 }],
    participants: [named],
    cursor: 5,
    more: true,
  });
  expect(await a.changes(5)).toMatchObject({
    changes: [{ type: "participant", seq: 6, participant: { displayName: "Bo" } }],
    participants: [],
    cursor: 6,
    more: false,
  });
  expect(await a.changes(6)).toEqual({ changes: [], participants: [], cursor: 6, more: false });
  expect((await a.changes()).changes.map((change: { seq: number }) => change.seq)).toEqual([
    2, 3, 4, 5, 6,
  ]);

  // The reviewer's own list carries the name the server has now.
  const firstPage = await send(200, "GET", comments + "?limit=1", who);
  expect(firstPage).toEqual({ participant: name, comments: [c1], next: c1.commentId });
  const rest = await send(200, "GET", comments + "?after=" + c1.commentId + "&limit=2", who);
  expect(rest.comments).toHaveLength(2);
  expect(rest.next).toBeNull();
  expect(await send(200, "GET", comments, bo)).toMatchObject({
    participant: { displayName: "Bo" },
    comments: [],
    next: null,
  });
  await send(400, "GET", comments + "?after=" + c1.commentId, bo);
  await send(400, "GET", comments + "?after=cmt_" + "a".repeat(20), who);
  await send(400, "GET", comments + "?after=nonsense", who);
  for (const n of [0, 501, 1.5]) {
    await send(400, "GET", comments + "?limit=" + n, who);
    await send(400, "GET", a.path + "/changes?limit=" + n, a.author);
  }
  await send(400, "GET", a.path + "/changes?after=-1", a.author);
});

it("creates, replaces and deletes a comment by client id, with no-op retries and terminal tombstones", async () => {
  const a = await create();
  const who = await a.join();
  const path = client();
  // No PDF yet, so no page to mark.
  expect((await send(400, "PUT", path, who, mark)).code).toBe("invalid_request");
  await a.upload();
  await send(404, "DELETE", path, who);
  await send(400, "DELETE", comments + "/not-a-uuid", who);
  await send(400, "PUT", comments + "/not-a-uuid", who, mark);

  const created = await send(201, "PUT", path, who, mark);
  expect(created).toEqual({
    ...mark,
    commentId: expect.stringMatching(/^cmt_[a-z2-7]{20}$/),
    clientId: path.slice(comments.length + 1),
    createdAt: expect.any(String),
    updatedAt: created.createdAt,
  });
  const { cursor } = await a.changes();
  expect(cursor).toBe(2);

  // Saving the stored text again changes nothing, whatever mark it carries.
  expect(await send(200, "PUT", path, who, mark)).toEqual(created);
  const moved = { kind: "point", page: 99, rect: [0.5, 0.5, 0.5, 0.5], rects: [], quote: "Other" };
  expect(await send(200, "PUT", path, who, { ...moved, body: mark.body })).toEqual(created);
  expect((await a.changes()).cursor).toBe(cursor);

  // A new text replaces the body; the mark stays as created.
  const edited = await send(200, "PUT", path, who, { ...moved, body: "Edited" });
  expect(edited).toEqual({ ...created, body: "Edited", updatedAt: expect.any(String) });
  expect(Date.parse(edited.updatedAt)).toBeGreaterThanOrEqual(Date.parse(created.createdAt));
  expect((await send(200, "GET", comments, who)).comments).toEqual([edited]);
  expect(await a.changes(cursor)).toMatchObject({
    changes: [{ type: "comment", seq: 3, comment: { body: "Edited", deletedAt: null } }],
    cursor: 3,
  });
  // The body must still be a well-formed request with a valid text.
  await send(400, "PUT", path, who, { body: "Again" });
  await send(400, "PUT", path, who, { ...mark, body: "Again", rect: [0, 0, 0] });
  await send(400, "PUT", path, who, { ...mark, body: "Again", extra: 1 });
  await send(400, "PUT", path, who, { ...mark, body: " " });
  await send(413, "PUT", path, who, { ...mark, body: "a".repeat(limits.bodyChars + 1) });
  expect((await a.changes()).cursor).toBe(3);

  await send(204, "DELETE", path, who);
  await send(204, "DELETE", path, who);
  for (const body of ["Edited", "Back"])
    expect((await send(409, "PUT", path, who, { ...mark, body })).code).toBe("deleted");
  expect((await send(200, "GET", comments, who)).comments).toEqual([]);
  const { participantId } = (await send(200, "GET", comments, who)).participant;
  expect(await a.changes()).toEqual({
    changes: [
      {
        type: "participant",
        seq: 1,
        participant: { participantId, displayName: "Ada", email: null },
      },
      {
        type: "comment",
        seq: 4,
        // A deleted comment keeps its place, not the reviewer's words.
        comment: {
          ...mark,
          body: "",
          quote: "",
          commentId: created.commentId,
          participantId,
          createdAt: created.createdAt,
          updatedAt: expect.any(String),
          deletedAt: expect.any(String),
        },
      },
    ],
    participants: [{ participantId, displayName: "Ada", email: null }],
    cursor: 4,
    more: false,
  });

  // A replacement mark is `delete`, whose text may be empty when created and when edited.
  const strike = client();
  await send(201, "PUT", strike, who, { ...mark, kind: "delete", body: "" });
  await send(200, "PUT", strike, who, { ...mark, kind: "delete", body: "instead" });
  expect((await send(200, "PUT", strike, who, { ...mark, body: "" })).body).toBe("");
});

it("stores a display name as one visible line and records a rename only when it changes", async () => {
  const a = await create();
  const who = await a.join("  Ada\u202E \n Lovelace\u200B ");
  const { participant } = await send(200, "GET", comments, who);
  expect(participant.displayName).toBe("Ada Lovelace");
  // Nothing visible is no name.
  for (const displayName of ["\u200B", "\u202E\u2066", " \n\t ", "\u0301", "\uD800", "\u3164", "\u115F\uFFA0", "\u2800", "\u200D"])
    await send(400, "POST", participants, a.link, { displayName });
  const { cursor } = await a.changes();
  for (const displayName of ["Ada Lovelace", "Ada\u0007 Lovelace ", "\u2067Ada Lovelace", "\u200EAda\u200F Lovelace\u061C"])
    expect(await send(200, "PATCH", me, who, { displayName })).toEqual(participant);
  expect((await a.changes()).cursor).toBe(cursor);
  // Joiners inside a name stay: emoji sequences and scripts need them.
  const joined = { ...participant, displayName: "\u{1F469}\u200D\u{1F52C} Ada" };
  expect(await send(200, "PATCH", me, who, { displayName: joined.displayName })).toEqual(joined);
  expect(await a.changes(cursor)).toMatchObject({
    changes: [{ type: "participant", seq: cursor + 1, participant: { ...joined, email: null } }],
  });
});

it("counts text limits in characters and refuses text that is not well-formed", async () => {
  const a = await create();
  await a.upload();
  const who = await a.join("\u{1F600}".repeat(limits.displayNameChars));
  await send(413, "PATCH", me, who, { displayName: "\u{1F600}".repeat(limits.displayNameChars + 1) });
  await send(201, "PUT", client(), who, { ...mark, body: "\u{1F600}".repeat(limits.bodyChars) });
  await send(413, "PUT", client(), who, {
    ...mark,
    body: "\u{1F600}".repeat(limits.bodyChars + 1),
  });
  for (const patch of [{ body: "\uD800" }, { quote: "a\uDC00" }])
    await send(400, "PUT", client(), who, { ...mark, ...patch });
});

it("counts each reviewer's live comments for the author", async () => {
  const a = await create();
  const b = await create();
  expect(await send(200, "GET", a.path, a.author)).toEqual({
    shareId: a.shareId,
    title: "Paper",
    authorName: null,
    status: "active",
    createdAt: expect.any(String),
    expiresAt: a.expiresAt,
    pdf: null,
    participants: [],
  });
  await a.upload();
  await b.upload(other);
  const ada = await a.join();
  const jan = await a.join("Jan");
  await a.join("Bo");
  const removed = client();
  await send(201, "PUT", client(), ada, mark);
  await send(201, "PUT", client(), ada, mark);
  await send(201, "PUT", removed, jan, mark);
  await send(204, "DELETE", removed, jan);
  await send(201, "PUT", client(), await b.join(), mark);
  const seen = await send(200, "GET", a.path, a.author);
  expect(seen.pdf).toEqual(stored());
  expect(seen.participants).toHaveLength(3);
  for (const [displayName, commentCount] of [
    ["Ada", 2],
    ["Jan", 0],
    ["Bo", 0],
  ])
    expect(seen.participants).toContainEqual({
      participantId: expect.stringMatching(/^prt_/),
      displayName,
      email: null,
      commentCount,
      lastSeenAt: expect.any(String),
    });
});

it("validates geometry, text and streamed JSON, and counts tombstones in row quotas", async () => {
  const a = await create();
  await a.upload();
  const who = await a.join();
  for (const patch of [
    { page: -1 },
    { page: 2 },
    { page: 0.5 },
    { body: "" },
    { kind: "bad" },
    { rect: [0, 0, 0] },
    { rect: [-1, 0, 0, 1] },
    { rect: [1, 0, 0, 1] },
    { rects: [[0, 0, 1, 2]] },
    { rect: [0, 1, 1, 0] },
    { quote: "a\0b" },
    { extra: true },
  ])
    await send(400, "PUT", client(), who, { ...mark, ...patch });
  await send(400, "PUT", client(), who, JSON.stringify(mark).replace("[0,0,1,1]", "[0,0,1e999,1]"));
  for (const patch of [
    { rects: Array(65).fill(mark.rect) },
    { body: "a".repeat(10001) },
    { quote: "b".repeat(4001) },
  ])
    await send(413, "PUT", client(), who, { ...mark, ...patch });
  await send(413, "POST", participants, who, { displayName: "a".repeat(81) });
  await send(400, "POST", participants, who, { displayName: " " });
  const rename = JSON.stringify({ displayName: "a".repeat(80) }).padEnd(65536);
  await send(200, "PATCH", me, who, rename);
  await send(413, "PATCH", me, who, rename + " ");
  await send(413, "PATCH", me, who, "界".repeat(22000));
  const path = client();
  await send(201, "PUT", path, who, {
    ...mark,
    page: 1,
    kind: "delete",
    body: "",
    quote: "a".repeat(4000),
    rects: Array(64).fill(mark.rect),
  });
  await send(204, "DELETE", path, who);
  await db.execute(sql`insert into relay_share_comments
    (id,share_id,participant_id,client_id,page,rect,rects,quote,body,seq)
    select 'c'||i, share_id,id,gen_random_uuid(),0,'[0,0,1,1]','[]','','a',i
    from relay_share_participants cross join generate_series(1,1998) i`);
  const last = client();
  await send(201, "PUT", last, who, { ...mark, body: "a".repeat(10000) });
  expect((await send(429, "PUT", client(), who, mark)).code).toBe("quota_exceeded");
  // The quota stops new comments, not saves to an existing one.
  await send(200, "PUT", last, who, { ...mark, body: "Shorter" });
  await db.execute(sql`insert into relay_share_participants (id,share_id,token_hash,display_name,seq)
    select 'p'||i,${a.shareId},'hash'||i,'x',i from generate_series(1,198) i`);
  await a.join();
  expect((await send(429, "POST", participants, a.link, { displayName: "new" })).code).toBe(
    "quota_exceeded",
  );
});

it("stores one PDF per share: verified, repeatable for the same bytes, refused for others", async () => {
  const a = await create();
  const headers = { ...a.author, "X-Pdf-Sha256": sha(pdf), "X-Pdf-Pages": "2" };
  const length = { "content-length": String(pdf.length) };
  const put = (status: number, patch: Headers) =>
    send(status, "PUT", a.path + "/pdf", { ...headers, ...length, ...patch }, pdf);
  await send(400, "PUT", a.path + "/pdf", headers, pdf);
  await send(400, "PUT", a.path + "/pdf", { ...headers, ...length });
  for (const patch of [
    { "content-length": "0" },
    { "X-Pdf-Pages": "0" },
    { "X-Pdf-Pages": "2.5" },
    { "X-Pdf-Pages": "2147483648" },
    { "X-Pdf-Sha256": "" },
    { "X-Pdf-Sha256": sha(pdf).toUpperCase() },
    { "X-Pdf-Sha256": sha(pdf).slice(1) },
  ])
    expect((await put(400, patch)).code).toBe("invalid_request");
  expect((await put(413, { "content-length": String(limits.pdfBytes + 1) })).code).toBe(
    "too_large",
  );
  await put(404, { authorization: "Bearer " + "x".repeat(43), "content-length": "0" });
  // The store checks the bytes against the announced hash and keeps nothing on a mismatch.
  expect((await put(400, { "X-Pdf-Sha256": sha(other) })).code).toBe("hash_mismatch");
  expect([puts, objects.size, await queue()]).toEqual([0, 0, []]);
  expect((await send(200, "GET", view, a.link)).pdf).toBeNull();
  await send(404, "GET", file, a.link);

  expect(await a.upload()).toEqual(stored());
  expect([...objects.keys()]).toEqual([a.key()]);
  expect(await send(200, "GET", file, a.link)).toBe(pdf);
  // The same PDF again answers with what is stored and transfers nothing.
  expect(await a.upload(pdf, 200, { "X-Pdf-Pages": "9" })).toEqual(stored());
  expect((await a.upload(other, 409)).code).toBe("upload_conflict");
  expect([puts, objects.size, await queue()]).toEqual([1, 1, []]);
  expect((await send(200, "GET", a.path, a.author)).pdf).toEqual(stored());
});

it("refuses bytes that are not a PDF or not the announced length and removes their object", async () => {
  const a = await create();
  expect((await a.upload("garbage", 400)).code).toBe("not_pdf");
  expect(await queue()).toEqual([[a.key("garbage"), "not_pdf"]]);
  expect((await send(200, "GET", view, a.link)).pdf).toBeNull();
  rejectDelete = true;
  await runGc();
  // The queue entry stays until the object is gone.
  expect(objects.size).toBe(1);
  expect((await db.select().from(relayShareGc))[0]).toMatchObject({
    attempts: 1,
    lastError: "Object deletion failed",
  });
  rejectDelete = false;
  await runGc();
  expect([objects.size, await queue()]).toEqual([0, []]);

  expect((await a.upload(pdf, 400, { "content-length": "9" })).code).toBe("hash_mismatch");
  expect(await queue()).toEqual([[a.key(), "hash_mismatch"]]);
  // The same bytes sent properly take that key, so it leaves the queue.
  expect(await a.upload()).toEqual(stored());
  expect(await queue()).toEqual([]);
  await runGc();
  expect(await send(200, "GET", file, a.link)).toBe(pdf);
});

it.each([
  [
    "revoked",
    410,
    (a: Awaited<ReturnType<typeof create>>) => send(204, "POST", a.path + "/revoke", a.author),
  ],
  ["expired", 410, () => db.update(relayShares).set({ expiresAt: new Date(Date.now() - 1) })],
  [
    "not_found",
    404,
    () => Effect.runPromise(transaction((tx) => deleteAccountShares(tx, "owner"))),
  ],
] as const)(
  "does not finalize an upload whose share was %s meanwhile and removes its object",
  async (code, status, end) => {
    const a = await create();
    duringPut = () => end(a);
    expect((await a.upload(pdf, status)).code).toBe(code);
    // A deleted share also queues everything under it.
    expect((await queue()).sort()).toEqual(
      [[a.key(), code], ...(code === "not_found" ? [[a.shareId + "/", "account"]] : [])].sort(),
    );
    if (code !== "not_found") expect((await send(200, "GET", a.path, a.author)).pdf).toBeNull();
    await runGc();
    expect([objects.size, await queue()]).toEqual([0, []]);
  },
);

it("keeps the first PDF finalized when two uploads race", async () => {
  // Another PDF wins: this upload loses and its object is removed.
  const a = await create();
  duringPut = () => a.upload(other);
  expect((await a.upload(pdf, 409)).code).toBe("upload_conflict");
  expect(await queue()).toEqual([[a.key(), "upload_conflict"]]);
  await runGc();
  expect([...objects.keys()]).toEqual([a.key(other)]);
  expect((await send(200, "GET", a.path, a.author)).pdf).toEqual(stored(other));
  expect(await send(200, "GET", file, a.link)).toBe(other);

  // The same PDF wins: both requests succeed and share one object.
  const b = await create();
  duringPut = async () =>
    expect(await b.upload(pdf, 200, { "X-Pdf-Pages": "3" })).toEqual({
      ...stored(),
      pageCount: 3,
    });
  expect(await b.upload()).toEqual({ ...stored(), pageCount: 3 });
  expect(await queue()).toEqual([]);
  await runGc();
  expect(await send(200, "GET", file, b.link)).toBe(pdf);

  // The same PDF wins, then the share ends: the object stays the share's until it is purged.
  const c = await create();
  duringPut = async () => {
    await c.upload();
    await send(204, "POST", c.path + "/revoke", c.author);
  };
  expect((await c.upload(pdf, 410)).code).toBe("revoked");
  expect(await queue()).toEqual([]);
  expect((await send(200, "GET", c.path, c.author)).pdf).toEqual(stored());
});

it.each(["expired", "revoked"] as const)(
  "ends guest access and uploads for %s shares while the author can sync until the purge",
  async (lifecycle) => {
    const a = await create();
    const late = await create();
    await a.upload();
    const who = await a.join();
    const path = client();
    await send(201, "PUT", path, who, mark);
    if (lifecycle === "revoked") {
      for (const share of [a, late]) await send(204, "POST", share.path + "/revoke", share.author);
    } else {
      const now = Date.now();
      await db
        .update(relayShares)
        .set({ expiresAt: new Date(now - 1), purgeAfter: new Date(now + 30 * day) });
    }
    for (const [method, route, body] of [
      ["GET", view],
      ["GET", file],
      ["GET", comments],
      ["POST", participants, { displayName: "Bo" }],
      ["PATCH", me, { displayName: "Bo" }],
      ["PUT", path, mark],
      ["PUT", client(), mark],
      ["DELETE", path],
    ] as const)
      expect((await send(410, method, route, who, body)).code).toBe(lifecycle);
    expect((await late.upload(pdf, 410)).code).toBe(lifecycle);
    expect((await a.upload(pdf, 410)).code).toBe(lifecycle);
    expect(puts).toBe(1);
    // Stopping again is a no-op, and an expired share stays expired.
    const before = await db.select().from(relayShares);
    await send(204, "POST", a.path + "/revoke", a.author);
    expect(await db.select().from(relayShares)).toEqual(before);
    expect(await send(200, "GET", a.path, a.author)).toMatchObject({
      status: lifecycle,
      pdf: stored(),
    });
    expect((await a.changes()).changes).toHaveLength(2);

    await runGc(new Date(Date.now() + 29 * day));
    expect(objects.size).toBe(1);
    expect(await db.select().from(relayShares)).toHaveLength(2);
    rejectDelete = true;
    await runGc(new Date(Date.now() + 31 * day));
    await send(404, "GET", a.path + "/changes", a.author);
    await send(404, "GET", view, a.link);
    expect(await db.select().from(relayShares)).toEqual([]);
    expect(await db.select().from(relayShareParticipants)).toEqual([]);
    // Everything stored under a purged share goes, whether or not a row named it.
    expect((await queue()).sort()).toEqual(
      [a, late].map((share) => [share.shareId + "/", "purge"]).sort(),
    );
    expect(objects.size).toBe(1);
    rejectDelete = false;
    await runGc();
    expect([objects.size, await queue()]).toEqual([0, []]);
  },
);

it("hides a share from its author once the purge time has passed, before the cleanup runs", async () => {
  const a = await create();
  await db
    .update(relayShares)
    .set({ expiresAt: new Date(Date.now() - 31 * day), purgeAfter: new Date(Date.now() - 1) });
  await send(404, "GET", a.path, a.author);
  await send(404, "POST", a.path + "/revoke", a.author);
  expect((await send(410, "GET", view, a.link)).code).toBe("expired");
});

it("rolls back account cleanup with the parent transaction and enqueues every owned PDF on commit", async () => {
  const a = await create();
  const empty = await create();
  const b = await create("other");
  await a.upload();
  await b.upload(other);
  await send(201, "PUT", client(), await a.join(), mark);
  await Effect.runPromise(
    transaction((tx) =>
      Effect.gen(function* () {
        yield* deleteAccountShares(tx, "owner");
        return yield* Effect.fail("rollback");
      }),
    ).pipe(Effect.flip),
  );
  expect(await queue()).toEqual([]);
  await send(200, "GET", view, a.link);
  await Effect.runPromise(transaction((tx) => deleteAccountShares(tx, "owner")));
  for (const share of [a, empty]) {
    await send(404, "GET", view, share.link);
    await send(404, "GET", share.path, share.author);
  }
  await send(200, "GET", view, b.link);
  expect(await db.select().from(relayShareParticipants)).toEqual([]);
  expect((await queue()).sort()).toEqual(
    [a, empty].map((share) => [share.shareId + "/", "account"]).sort(),
  );
  await runGc();
  expect([...objects.keys()]).toEqual([b.key(other)]);
});

it("removes the object of an upload that was interrupted before it was finalized", async () => {
  // The request ended between storing the object and recording it on the share.
  const a = await create();
  objects.set(a.key(), pdf);
  expect((await send(200, "GET", view, a.link)).pdf).toBeNull();
  await db.update(relayShares).set({ purgeAfter: new Date(Date.now() - 1) });
  await runGc();
  expect([objects.size, await queue()]).toEqual([0, []]);

  // Sending the same PDF again takes the object over.
  const b = await create();
  objects.set(b.key(), pdf);
  expect(await b.upload()).toEqual(stored());
  expect(await send(200, "GET", file, b.link)).toBe(pdf);
});

const accountPath = "/api/account";
const sessionPath = accountPath + "/session";
const claimPath = participants + "/claim";
const verifier = "v".repeat(43);
const people = () => db.select().from(relayShareParticipants).orderBy(relayShareParticipants.seq);
const person = async (participantId: string) =>
  (await people()).find((row) => row.id === participantId)!;
// Signs in as the account the provider reports for a new code, on one device.
const signInAs = async (
  userId: string,
  name = "Ada Lovelace",
  email: string | null = userId + "@example.org",
) => {
  const code = "code-" + crypto.randomUUID();
  identities.set(code, { userId, name, email });
  const { sessionToken } = await send(201, "POST", sessionPath, {}, { code, verifier });
  return { "X-Account-Session": sessionToken as string };
};

it("signs a reviewer in, says who they are and signs them out, without a link", async () => {
  expect(await send(200, "GET", accountPath)).toEqual({ signIn, account: null });
  identities.set("the-code", {
    userId: "user_ada",
    name: "Ada Lovelace",
    email: "ada@example.org",
  });
  const started = await send(201, "POST", sessionPath, {}, { code: "the-code", verifier });
  expect(started).toEqual({
    sessionToken: expect.stringMatching(/^[\w-]{43}$/),
    account: { name: "Ada Lovelace", email: "ada@example.org" },
  });
  expect(exchanged).toEqual([["the-code", verifier]]);
  const ada = { "X-Account-Session": started.sessionToken };
  expect(await send(200, "GET", accountPath, ada)).toEqual({ signIn, account: started.account });

  // The session is stored by the hash of its token, and lasts ninety days.
  const rows = await db.select().from(relayShareSessions);
  expect(rows).toEqual([
    {
      tokenHash: sha(started.sessionToken),
      userId: "user_ada",
      name: "Ada Lovelace",
      email: "ada@example.org",
      createdAt: expect.any(Date),
      expiresAt: expect.any(Date),
    },
  ]);
  expect(+rows[0]!.expiresAt - +rows[0]!.createdAt).toBe(limits.sessionDays * day);
  expect(Math.abs(Date.now() - +rows[0]!.createdAt)).toBeLessThan(60_000);

  // An account whose address the provider has not verified has none here.
  const bo = await signInAs("user_bo", "Bo", null);
  expect((await send(200, "GET", accountPath, bo)).account).toEqual({ name: "Bo", email: null });

  // A header that names no live session is not an error: no one is signed in.
  for (const headers of [{ "X-Account-Session": "short" }, { "X-Account-Session": "x".repeat(43) }])
    expect(await send(200, "GET", accountPath, headers)).toEqual({ signIn, account: null });
  const lifetime = eq(relayShareSessions.userId, "user_ada");
  await db
    .update(relayShareSessions)
    .set({ expiresAt: new Date(Date.now() - 1) })
    .where(lifetime);
  expect(await send(200, "GET", accountPath, ada)).toEqual({ signIn, account: null });
  await db
    .update(relayShareSessions)
    .set({ expiresAt: new Date(Date.now() + day) })
    .where(lifetime);
  expect((await send(200, "GET", accountPath, ada)).account).toEqual(started.account);

  // Signing out ends that session only, and is safe to repeat or to send with nothing to end.
  await send(204, "DELETE", sessionPath, ada);
  expect(await send(200, "GET", accountPath, ada)).toEqual({ signIn, account: null });
  for (const headers of [ada, {}, { "X-Account-Session": "short" }])
    await send(204, "DELETE", sessionPath, headers);
  expect((await db.select().from(relayShareSessions)).map((row) => row.userId)).toEqual([
    "user_bo",
  ]);

  // Nothing else lives under /api/account, and a session alone opens no share.
  for (const [method, path] of [
    ["GET", accountPath + "/"],
    ["GET", sessionPath],
    ["PUT", sessionPath],
    ["PATCH", sessionPath],
    ["POST", accountPath],
    ["DELETE", accountPath],
    ["HEAD", accountPath],
    ["POST", sessionPath + "/"],
    ["GET", accountPath + "s"],
    ["GET", comments],
    ["GET", view],
  ] as const)
    expect((await send(404, method, path, bo)).code).toBe("not_found");
});

it("refuses a sign-in that is malformed, rate limited or that the provider does not confirm", async () => {
  identities.set("good", { userId: "user_ada", name: "Ada", email: null });
  for (const body of [
    {},
    { code: "good" },
    { verifier },
    { code: "good", verifier, redirectUri: origin + "/" },
    { code: "", verifier },
    { code: "go od", verifier },
    { code: "good\n", verifier },
    { code: "go\u0000od", verifier },
    { code: "c".repeat(2049), verifier },
    { code: 7, verifier },
    { code: "good", verifier: "v".repeat(42) },
    { code: "good", verifier: "v".repeat(129) },
    { code: "good", verifier: "v".repeat(42) + "+" },
    { code: "good", verifier: ["v".repeat(43)] },
    "not json",
    "null",
  ])
    expect((await send(400, "POST", sessionPath, {}, body)).code).toBe("invalid_request");
  await send(413, "POST", sessionPath, {}, { code: "good", verifier, pad: "x".repeat(70_000) });
  // None of those reached the provider.
  expect(exchanged).toEqual([]);

  // The longest code and verifier are asked about, and a code the provider does not know fails.
  const longest = { code: "c".repeat(2048), verifier: "A-z0._~9".repeat(16) };
  expect(await send(400, "POST", sessionPath, {}, longest)).toEqual({
    error: "Sign-in failed. Please try again.",
    code: "sign_in_failed",
  });
  expect(exchanged).toEqual([[longest.code, longest.verifier]]);
  expect(await db.select().from(relayShareSessions)).toEqual([]);

  // Another site's page can post without asking first, but only these types, never JSON. They are
  // refused before they count against the reader's address or reach the provider.
  limited.length = 0;
  exchanged.length = 0;
  const good = JSON.stringify({ code: "good", verifier });
  for (const type of [
    "text/plain;charset=UTF-8",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "application/jsonp",
    "text/plain; application/json",
  ])
    expect((await send(400, "POST", sessionPath, { "content-type": type }, good)).code).toBe(
      "invalid_request",
    );
  expect([exchanged, limited]).toEqual([[], []]);
  for (const type of ["application/json; charset=utf-8", "APPLICATION/JSON"])
    await send(201, "POST", sessionPath, { "content-type": type }, good);

  // Starting a session counts against the address, before the provider is asked.
  const live = await signInAs("user_bo");
  blocked = "ip";
  limited.length = 0;
  exchanged.length = 0;
  expect((await send(429, "POST", sessionPath, {}, { code: "good", verifier })).code).toBe(
    "rate_limited",
  );
  // Ending one is never refused: the browser forgets it either way.
  await send(204, "DELETE", sessionPath, live);
  expect(await send(200, "GET", accountPath, live)).toEqual({ signIn, account: null });
  expect([exchanged, limited]).toEqual([[], [["ip", "loopback"]]]);
  blocked = "";
  limited.length = 0;
  const from = { "cf-connecting-ip": "203.0.113.7" };
  await send(201, "POST", sessionPath, from, { code: "good", verifier });
  await send(204, "DELETE", sessionPath, { ...from, "X-Account-Session": "x".repeat(43) });
  expect(limited).toEqual([["ip", "203.0.113.7"]]);
});

it("offers no sign-in where the deployment names no identity provider", async () => {
  const ada = await signInAs("user_ada");
  configured = false;
  limited.length = 0;
  exchanged.length = 0;
  // A session from before still names its account, so the viewer keeps it. No new one can begin.
  expect(await send(200, "GET", accountPath, ada)).toEqual({
    signIn: null,
    account: { name: "Ada Lovelace", email: "user_ada@example.org" },
  });
  expect(await send(200, "GET", accountPath)).toEqual({ signIn: null, account: null });
  identities.set("good", { userId: "user_ada", name: "Ada", email: null });
  for (const body of [{ code: "good", verifier }, {}, "not json"])
    expect((await send(404, "POST", sessionPath, {}, body)).code).toBe("not_found");
  expect([exchanged, limited]).toEqual([[], []]);
  // Everything else works as before: a guest joins, the session still opens the account's
  // participant, and a browser can drop the session it holds.
  const a = await create();
  const guest = await a.join();
  expect((await send(200, "GET", comments, guest)).participant.displayName).toBe("Ada");
  const here = { ...a.link, ...ada };
  const own = await send(201, "POST", participants, here, { displayName: "Ada L." });
  expect((await send(200, "GET", comments, here)).participant).toEqual(own);
  await send(204, "DELETE", sessionPath, ada);
  expect(await db.select().from(relayShareSessions)).toEqual([]);
});

it("reads a session only where a request acts as a participant, after the link and the share's lifecycle", async () => {
  const a = await create();
  await a.upload();
  const guest = await a.join("Guest");
  const path = client();
  await send(201, "PUT", path, guest, mark);
  const ada = await signInAs("user_ada");
  const unknown = { "X-Account-Session": "x".repeat(43) };
  const lapsed = await signInAs("user_old");
  await db
    .update(relayShareSessions)
    .set({ expiresAt: new Date(Date.now() - 1) })
    .where(eq(relayShareSessions.userId, "user_old"));
  const acting = [
    ["POST", participants, { displayName: "Ada" }],
    ["POST", claimPath, undefined],
    ["PATCH", me, { displayName: "Ada" }],
    ["GET", comments, undefined],
    ["PUT", path, mark],
    ["PUT", client(), mark],
    ["DELETE", path, undefined],
  ] as const;
  for (const gone of [unknown, lapsed]) {
    // The link's own routes never read a session.
    await send(200, "GET", view, { ...a.link, ...gone });
    expect(await send(200, "GET", file, { ...a.link, ...gone })).toBe(pdf);
    // A session the service does not know is no guest, even beside a participant token that works.
    for (const [method, route, body] of acting)
      for (const headers of [
        { ...a.link, ...gone },
        { ...guest, ...gone },
      ])
        expect(await send(401, method, route, headers, body)).toEqual({
          error: "This sign-in has ended. Sign in again.",
          code: "signed_out",
        });
    // The link is checked first, and a route the guest API does not have stays unknown.
    for (const [method, route, body] of acting) {
      await send(404, method, route, gone, body);
      await send(404, method, route, { "X-Share-Token": "x".repeat(22), ...gone }, body);
    }
    for (const method of ["GET", "POST", "DELETE"])
      await send(404, method, "/api/s/unknown", { ...a.link, ...gone });
  }
  // None of that wrote anything: the guest joined and commented.
  expect((await a.changes()).cursor).toBe(2);

  // A malformed header is no header: the request is the guest's, or nobody's.
  const malformed = { "X-Account-Session": "not a session token" };
  expect((await send(200, "GET", comments, { ...guest, ...malformed })).comments).toHaveLength(1);
  for (const [method, route, body] of acting.slice(1))
    await send(404, method, route, { ...a.link, ...malformed }, body);
  const another = await send(
    201,
    "POST",
    participants,
    { ...a.link, ...malformed },
    {
      displayName: "Bo",
    },
  );
  expect(another.participantToken).toMatch(/^[\w-]{43}$/);

  // An account that has not commented here has an empty list and nothing to change.
  const here = { ...a.link, ...ada };
  const { cursor } = await a.changes();
  expect(await send(200, "GET", comments, here)).toEqual({
    participant: null,
    comments: [],
    next: null,
  });
  await send(400, "GET", comments + "?limit=0", here);
  await send(400, "GET", comments + "?after=cmt_" + "a".repeat(20), here);
  // The session wins over the guest's token beside it, so the guest's comment is not in reach.
  for (const headers of [here, { ...guest, ...ada }]) {
    await send(404, "PATCH", me, headers, { displayName: "Ada" });
    await send(404, "PUT", path, headers, mark);
    await send(404, "PUT", path, headers, "bad json");
    await send(404, "DELETE", path, headers);
  }
  expect((await a.changes()).cursor).toBe(cursor);
  expect((await send(200, "GET", comments, guest)).comments).toMatchObject([{ body: "Expand" }]);

  // An ended share answers first, to a session it knows and to one it does not.
  const b = await create();
  await db
    .update(relayShares)
    .set({ expiresAt: new Date(Date.now() - 1) })
    .where(eq(relayShares.id, b.shareId));
  await send(204, "POST", a.path + "/revoke", a.author);
  for (const [method, route, body] of acting)
    for (const session of [unknown, lapsed, ada]) {
      expect((await send(410, method, route, { ...a.link, ...session }, body)).code).toBe(
        "revoked",
      );
      expect((await send(410, method, route, { ...b.link, ...session }, body)).code).toBe(
        "expired",
      );
    }
});

it("gives an account one participant per share, on every device, ahead of a participant token", async () => {
  const a = await create();
  const b = await create("other");
  await a.upload();
  await b.upload(other);
  const ada = await signInAs("user_ada", "Ada Lovelace", "ada@example.org");
  const here = { ...a.link, ...ada };

  // The first comment while signed in: the participant is the account's, with no token.
  const joined = await send(201, "POST", participants, here, { displayName: " Ada\n Lovelace " });
  expect(joined).toEqual({
    participantId: expect.stringMatching(/^prt_[a-z2-7]{20}$/),
    displayName: "Ada Lovelace",
  });
  expect(await people()).toMatchObject([
    {
      id: joined.participantId,
      tokenHash: null,
      accountUserId: "user_ada",
      accountEmail: "ada@example.org",
      seq: 1,
    },
  ]);
  const seen = { ...joined, email: "ada@example.org" };
  expect(await a.changes()).toEqual({
    changes: [{ type: "participant", seq: 1, participant: seen }],
    participants: [],
    cursor: 1,
    more: false,
  });

  // A second device, or the same request again, gets that participant as it is.
  const laptop = { ...a.link, ...(await signInAs("user_ada", "A. Lovelace", "new@example.org")) };
  for (const headers of [here, laptop])
    expect(await send(200, "POST", participants, headers, { displayName: "Someone" })).toEqual(
      joined,
    );
  expect(await people()).toHaveLength(1);
  expect((await a.changes()).cursor).toBe(1);
  for (const body of [{ displayName: " " }, {}, "bad json"])
    await send(400, "POST", participants, here, body);

  // From there on the session works as a participant token does, from either device.
  const path = client();
  const created = await send(201, "PUT", path, here, mark);
  expect(await send(200, "GET", comments, laptop)).toEqual({
    participant: joined,
    comments: [created],
    next: null,
  });
  const edited = await send(200, "PUT", path, laptop, { ...mark, body: "From the laptop" });
  expect(edited).toEqual({ ...created, body: "From the laptop", updatedAt: expect.any(String) });
  const renamed = await send(200, "PATCH", me, laptop, { displayName: "Ada" });
  expect(renamed).toEqual({ participantId: joined.participantId, displayName: "Ada" });
  expect(await send(200, "GET", comments + "?limit=1", here)).toEqual({
    participant: renamed,
    comments: [edited],
    next: null,
  });
  expect((await a.changes(1)).changes).toMatchObject([
    { type: "comment", seq: 3, comment: { participantId: joined.participantId } },
    { type: "participant", seq: 4, participant: { ...renamed, email: "ada@example.org" } },
  ]);
  await db.execute(
    sql`update relay_share_participants set last_seen_at = now() - interval '2 minutes'`,
  );
  await send(200, "GET", comments, here);
  expect(Date.now() - +(await person(joined.participantId)).lastSeenAt).toBeLessThan(60_000);

  // A browser that also holds a guest's token is the account while it is signed in.
  const guest = await a.join("Guest");
  const theirs = client();
  await send(201, "PUT", theirs, guest, mark);
  const both = { ...guest, ...ada };
  expect((await send(200, "GET", comments, both)).participant).toEqual(renamed);
  await send(404, "DELETE", theirs, both);
  const mine = await send(201, "PUT", theirs, both, { ...mark, body: "Mine" });
  expect(await send(200, "POST", participants, both, { displayName: "Guest" })).toEqual(renamed);
  expect((await send(200, "GET", comments, guest)).comments).toMatchObject([{ body: "Expand" }]);
  await send(204, "DELETE", path, here);
  expect((await send(409, "PUT", path, laptop, mark)).code).toBe("deleted");
  expect((await send(200, "GET", comments, laptop)).comments).toEqual([mine]);

  // The author sees the address the account had when it took the participant.
  const bo = await signInAs("user_bo", "Bo", null);
  const unverified = await send(
    201,
    "POST",
    participants,
    { ...a.link, ...bo },
    {
      displayName: "Bo",
    },
  );
  expect((await send(200, "GET", a.path, a.author)).participants).toEqual([
    { ...renamed, email: "ada@example.org", commentCount: 1, lastSeenAt: expect.any(String) },
    {
      participantId: expect.any(String),
      displayName: "Guest",
      email: null,
      commentCount: 1,
      lastSeenAt: expect.any(String),
    },
    { ...unverified, email: null, commentCount: 0, lastSeenAt: expect.any(String) },
  ]);

  // The same session is another participant on another share, and only with that share's link.
  await send(404, "GET", comments, ada);
  const there = { ...b.link, ...ada };
  expect((await send(200, "GET", comments, there)).participant).toBeNull();
  const elsewhere = await send(201, "POST", participants, there, { displayName: "Ada" });
  expect(elsewhere.participantId).not.toBe(joined.participantId);
  expect((await send(200, "GET", comments, there)).participant).toEqual(elsewhere);

  // A full share takes no new account, and still knows the ones it has.
  await db.execute(sql`insert into relay_share_participants (id,share_id,token_hash,display_name,seq)
    select 'p'||i,${a.shareId},'hash'||i,'x',i from generate_series(1,197) i`);
  const late = { ...a.link, ...(await signInAs("user_late")) };
  expect((await send(429, "POST", participants, late, { displayName: "Late" })).code).toBe(
    "quota_exceeded",
  );
  expect(await send(200, "POST", participants, here, { displayName: "Ada" })).toEqual(renamed);
});

it("counts a signed-in reviewer's writes against their account, on every session", async () => {
  const a = await create();
  await a.upload();
  const ada = await signInAs("user_ada");
  const here = { ...a.link, ...ada };
  const guest = await a.join("Guest");
  const key = "user_ada";
  const path = client();
  const calls = async (run: () => Promise<unknown>) => {
    limited.length = 0;
    await run();
    return [...limited];
  };
  const from = { "cf-connecting-ip": "203.0.113.7" };
  // Joining too: unlike a guest, the account is known before it has a participant.
  expect(
    await calls(() =>
      send(201, "POST", participants, { ...here, ...from }, { displayName: "Ada" }),
    ),
  ).toEqual([
    ["ip", "203.0.113.7"],
    ["participant", key],
  ]);
  for (const write of [
    () => send(201, "PUT", path, here, mark),
    () => send(200, "PATCH", me, here, { displayName: "Ada L." }),
    () => send(204, "DELETE", path, here),
    // Taking over a guest is the account's request, whichever token comes with it.
    () => send(200, "POST", claimPath, { ...guest, ...ada }),
    () => send(200, "POST", claimPath, here),
  ])
    expect(await calls(write)).toEqual([
      ["ip", "loopback"],
      ["participant", key],
    ]);
  expect(await calls(() => send(200, "GET", comments, here))).toEqual([]);
  // Signing in again starts no allowance of its own.
  const again = { ...a.link, ...(await signInAs("user_ada")) };
  expect(await calls(() => send(201, "PUT", client(), again, mark))).toEqual([
    ["ip", "loopback"],
    ["participant", key],
  ]);
  // A session the service does not know counts by address, like a guest who joins.
  const unknown = { ...a.link, "X-Account-Session": "x".repeat(43) };
  expect(await calls(() => send(401, "PUT", client(), unknown, mark))).toEqual([
    ["ip", "loopback"],
  ]);
  expect(await calls(() => a.join("Bo"))).toEqual([["ip", "loopback"]]);
  for (blocked of ["ip", "participant"]) {
    for (const [method, route, body] of [
      ["POST", participants, { displayName: "Ada" }],
      ["POST", claimPath, undefined],
      ["PATCH", me, { displayName: "Ada" }],
      ["PUT", client(), mark],
      ["DELETE", path, undefined],
    ] as const)
      expect((await send(429, method, route, here, body)).code).toBe("rate_limited");
    await send(200, "GET", comments, here);
  }
});

it("makes the browser's guest the account's participant when a signed-in reviewer opens the share", async () => {
  const a = await create();
  const b = await create("other");
  await a.upload();
  await b.upload(other);
  const ada = await signInAs("user_ada", "Ada Lovelace", "ada@example.org");
  const here = { ...a.link, ...ada };
  const guest = await a.join("Guest");
  const outsider = await b.join("Elsewhere");
  const kept = client();
  const dropped = client();
  const comment = await send(201, "PUT", kept, guest, mark);
  await send(201, "PUT", dropped, guest, mark);
  await send(204, "DELETE", dropped, guest);
  const { cursor } = await a.changes();
  expect(cursor).toBe(4);

  // Claiming needs a session, like any other credential a route requires.
  for (const headers of [guest, a.link, ada]) await send(404, "POST", claimPath, headers);
  // The account has not commented here, and a token that names no guest of this share is ignored.
  for (const token of ["x".repeat(43), outsider["X-Participant-Token"], "malformed"])
    expect(await send(200, "POST", claimPath, { ...here, "X-Participant-Token": token })).toEqual({
      participant: null,
    });
  expect(await send(200, "POST", claimPath, here)).toEqual({ participant: null });
  expect((await a.changes()).cursor).toBe(cursor);
  const guestId = (await send(200, "GET", comments, guest)).participant.participantId;
  const before = await person(guestId);
  expect(before.tokenHash).toBe(sha(guest["X-Participant-Token"]));

  // The guest keeps its id, name and comments, and gets the account in place of its token.
  const claimed = await send(200, "POST", claimPath, { ...guest, ...ada });
  expect(claimed).toEqual({ participant: { participantId: guestId, displayName: "Guest" } });
  expect(await person(guestId)).toEqual({
    ...before,
    tokenHash: null,
    accountUserId: "user_ada",
    accountEmail: "ada@example.org",
    seq: cursor + 1,
    lastSeenAt: expect.any(Date),
  });
  // The author learns the address; the comments are as they were.
  expect(await a.changes(cursor)).toEqual({
    changes: [
      {
        type: "participant",
        seq: cursor + 1,
        participant: { ...claimed.participant, email: "ada@example.org" },
      },
    ],
    participants: [],
    cursor: cursor + 1,
    more: false,
  });

  // The token opens nothing any more. The session opens what it opened.
  for (const [method, route, body] of [
    ["GET", comments, undefined],
    ["PATCH", me, { displayName: "Guest again" }],
    ["PUT", kept, mark],
    ["PUT", client(), mark],
    ["DELETE", kept, undefined],
  ] as const)
    await send(404, method, route, guest, body);
  expect(await send(200, "GET", comments, here)).toEqual({
    participant: claimed.participant,
    comments: [comment],
    next: null,
  });
  expect((await send(200, "PUT", kept, here, { ...mark, body: "Signed in" })).commentId).toBe(
    comment.commentId,
  );
  expect((await send(409, "PUT", dropped, here, mark)).code).toBe("deleted");

  // Claiming again, with the spent token or without one, answers the same and records nothing.
  const after = (await a.changes()).cursor;
  for (const headers of [{ ...guest, ...ada }, here])
    expect(await send(200, "POST", claimPath, headers)).toEqual(claimed);
  expect((await a.changes()).cursor).toBe(after);
  // The other share and its guest are untouched.
  expect((await send(200, "GET", comments, outsider)).participant.displayName).toBe("Elsewhere");
  expect(await send(200, "POST", claimPath, { ...b.link, ...ada })).toEqual({ participant: null });
});

it("moves a guest's comments to the participant the account already has and removes the guest", async () => {
  const a = await create();
  await a.upload();
  const ada = await signInAs("user_ada", "Ada Lovelace", "ada@example.org");
  const here = { ...a.link, ...ada };
  // The phone commented signed in. Sequence 1 and 2.
  const own = await send(201, "POST", participants, here, { displayName: "Ada" });
  const shared = client();
  const mine = await send(201, "PUT", shared, here, { ...mark, body: "From the phone" });
  // The laptop commented as a guest, under a client id the phone also used. Sequence 3 to 8.
  const guest = await a.join("Laptop guest");
  const [second, removed] = [client(), client()];
  const first = await send(201, "PUT", shared, guest, { ...mark, body: "First" });
  const tombstone = await send(201, "PUT", removed, guest, { ...mark, body: "Removed" });
  const other = await send(201, "PUT", second, guest, { ...mark, page: 1, body: "Second" });
  await send(204, "DELETE", removed, guest);
  const edited = await send(200, "PUT", shared, guest, { ...mark, body: "First, edited" });
  const guestId = (await send(200, "GET", comments, guest)).participant.participantId;
  const { cursor } = await a.changes();
  expect(cursor).toBe(8);
  const ownBefore = await person(own.participantId);

  // Signing in on the laptop: the account's participant answers, under its own name.
  expect(await send(200, "POST", claimPath, { ...guest, ...ada })).toEqual({ participant: own });

  // The author gets every comment of the guest again, deleted ones too, under the account's
  // participant: new sequence numbers in the order of the old ones (6, 7 and 8).
  const state = (
    { clientId: _, ...comment }: Record<string, unknown>,
    deletedAt: unknown = null,
  ) => ({
    ...comment,
    participantId: own.participantId,
    deletedAt,
  });
  const seen = { ...own, email: "ada@example.org" };
  expect(await a.changes(cursor)).toEqual({
    changes: [
      { type: "comment", seq: 9, comment: state(other) },
      {
        type: "comment",
        seq: 10,
        comment: state(
          { ...tombstone, body: "", quote: "", updatedAt: expect.any(String) },
          expect.any(String),
        ),
      },
      { type: "comment", seq: 11, comment: state(edited) },
    ],
    participants: [seen],
    cursor: 11,
    more: false,
  });
  // The guest is gone from the feed and the list; the account's participant did not change.
  const feed = await a.changes();
  expect(
    feed.changes.map((change: { type: string; seq: number }) => [change.type, change.seq]),
  ).toEqual([
    ["participant", 1],
    ["comment", 2],
    ["comment", 9],
    ["comment", 10],
    ["comment", 11],
  ]);
  expect(JSON.stringify(feed)).not.toContain(guestId);
  expect(await people()).toEqual([ownBefore]);
  expect((await send(200, "GET", a.path, a.author)).participants).toEqual([
    { ...seen, commentCount: 3, lastSeenAt: expect.any(String) },
  ]);

  // Nothing is dropped. The moved comment whose client id was taken has a new one.
  const list = await send(200, "GET", comments, here);
  expect(list.participant).toEqual(own);
  expect(list.comments).toHaveLength(3);
  expect(list.comments).toContainEqual(mine);
  expect(list.comments).toContainEqual(other);
  const moved = list.comments.find(
    (comment: { commentId: string }) => comment.commentId === first.commentId,
  );
  expect(moved).toEqual({ ...edited, clientId: expect.any(String) });
  expect(moved.clientId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(moved.clientId).not.toBe(mine.clientId);
  // Each client id names one comment: the phone's under the shared one, the moved under its new one.
  expect((await send(200, "PUT", shared, here, { ...mark, body: "Phone, edited" })).commentId).toBe(
    mine.commentId,
  );
  expect(
    (await send(200, "PUT", comments + "/" + moved.clientId, here, { ...mark, body: "Laptop" }))
      .commentId,
  ).toBe(first.commentId);
  // A deleted comment's client id stays taken.
  expect((await send(409, "PUT", removed, here, mark)).code).toBe("deleted");

  // The guest's token is spent, and claiming again changes nothing.
  await send(404, "GET", comments, guest);
  await send(404, "PUT", second, guest, mark);
  const after = (await a.changes()).cursor;
  for (const headers of [{ ...guest, ...ada }, here])
    expect(await send(200, "POST", claimPath, headers)).toEqual({ participant: own });
  expect((await a.changes()).cursor).toBe(after);

  // A guest who never commented is removed, and leaves nothing in the feed: the two
  // saves above took 12 and 13, and the guest's own entry (14) went with it.
  const silent = await a.join("Silent");
  expect(await send(200, "POST", claimPath, { ...silent, ...ada })).toEqual({ participant: own });
  expect(await people()).toHaveLength(1);
  expect((await a.changes()).changes.map((change: { seq: number }) => change.seq)).toEqual([
    1, 9, 10, 12, 13,
  ]);
});

it("moves many comments in the same statements, up to the comment limit and not past it", async () => {
  // A guest with `size` comments and an account's participant with `held`, under client ids the
  // guest's first ones use too.
  const merge = async (size: number, held: number, status = 200) => {
    const a = await create();
    await a.upload();
    const ada = await signInAs("user_" + size);
    const own = await send(
      201,
      "POST",
      participants,
      { ...a.link, ...ada },
      { displayName: "Ada" },
    );
    const guest = await a.join("Guest");
    const guestId = (await send(200, "GET", comments, guest)).participant.participantId;
    const insert = (prefix: string, participantId: string, count: number) =>
      db.execute(sql`insert into relay_share_comments
        (id,share_id,participant_id,client_id,page,rect,rects,quote,body,seq,deleted_at)
        select ${prefix}||i, ${a.shareId}, ${participantId},
          ('00000000-0000-4000-8000-'||lpad(i::text, 12, '0'))::uuid, 0, '[0,0,1,1]', '[]', '',
          i::text, 1000 + i, case when i % 7 = 0 then now() end
        from generate_series(1, ${count}::int) i`);
    await insert(a.shareId + "g", guestId, size);
    await insert(a.shareId + "o", own.participantId, held);
    await db.update(relayShares).set({ nextSeq: 5000 }).where(eq(relayShares.id, a.shareId));
    statements.length = 0;
    const answer = await send(status, "POST", claimPath, { ...guest, ...ada });
    const sent = statements.length;
    const rows = await db
      .select()
      .from(relayShareComments)
      .where(eq(relayShareComments.shareId, a.shareId));
    const moved = rows.filter((row) => row.id.startsWith(a.shareId + "g"));
    return { a, answer, guest, guestId, own, rows, moved, sent, here: { ...a.link, ...ada } };
  };
  const fill = limits.commentsPerParticipant;
  const few = await merge(3, 1);
  const many = await merge(fill - 600, 600);
  expect(many.sent).toBe(few.sent);
  for (const [merged, size] of [
    [few, 3],
    [many, fill - 600],
  ] as const) {
    // Every comment is the account's now, each under a client id of its own.
    expect(new Set(merged.rows.map((row) => row.participantId))).toEqual(
      new Set([merged.own.participantId]),
    );
    expect(new Set(merged.rows.map((row) => row.clientId)).size).toBe(merged.rows.length);
    // The moved ones follow the share's counter in the order they had (their text is their old place).
    expect(merged.moved).toHaveLength(size);
    expect(merged.moved.every((row) => row.seq === 5000 + Number(row.body))).toBe(true);
    expect(merged.moved.filter((row) => row.deletedAt).length).toBe(Math.floor(size / 7));
    expect((await merged.a.changes(5000 + size - 1)).cursor).toBe(5000 + size);
  }
  expect(many.rows).toHaveLength(fill);

  // At the limit the account's participant takes no new comment, and still saves the ones it has.
  expect((await send(429, "PUT", client(), many.here, mark)).code).toBe("quota_exceeded");
  const existing = comments + "/00000000-0000-4000-8000-" + "1".padStart(12, "0");
  expect((await send(200, "PUT", existing, many.here, { ...mark, body: "Edited" })).body).toBe(
    "Edited",
  );
  await send(201, "PUT", client(), few.here, mark);

  // One comment more than fits: nothing moves, deleted ones counted, and the guest stays who it
  // was. Otherwise a guest filled and handed over again and again would put any number of rows
  // on a share.
  const over = await merge(fill - 599, 600, 429);
  expect(over.answer.code).toBe("quota_exceeded");
  expect(over.moved).toHaveLength(fill - 599);
  expect(over.moved.every((row) => row.participantId === over.guestId)).toBe(true);
  expect(over.rows.every((row) => row.seq === 1000 + Number(row.body))).toBe(true);
  expect((await over.a.changes(4999)).cursor).toBe(4999);
  expect((await send(200, "GET", comments, over.guest)).participant.participantId).toBe(
    over.guestId,
  );
  expect((await send(200, "GET", comments, over.here)).participant.participantId).toBe(
    over.own.participantId,
  );
});

it("deletes expired sessions when it cleans up", async () => {
  const live = await signInAs("user_ada");
  const lapsed = await signInAs("user_bo");
  await db
    .update(relayShareSessions)
    .set({ expiresAt: new Date(Date.now() - 1) })
    .where(eq(relayShareSessions.userId, "user_bo"));
  await runGc();
  expect((await db.select().from(relayShareSessions)).map((row) => row.userId)).toEqual([
    "user_ada",
  ]);
  expect((await send(200, "GET", accountPath, live)).account).not.toBeNull();
  expect((await send(200, "GET", accountPath, lapsed)).account).toBeNull();
  // A session ends ninety days after it began.
  await runGc(new Date(Date.now() + (limits.sessionDays - 1) * day));
  expect(await db.select().from(relayShareSessions)).toHaveLength(1);
  await runGc(new Date(Date.now() + limits.sessionDays * day));
  expect(await db.select().from(relayShareSessions)).toEqual([]);
});

it("forgets a deleted account as a reviewer: its sessions end and its comments stay without its address", async () => {
  const a = await create("owner");
  const c = await create("third");
  const own = await create("user_ada");
  for (const share of [a, c, own]) await share.upload();
  const ada = await signInAs("user_ada", "Ada Lovelace", "ada@example.org");
  const laptop = await signInAs("user_ada", "Ada Lovelace", "ada@example.org");
  const bo = await signInAs("user_bo", "Bo", "bo@example.org");
  // Ada reviewed two papers of other people and her own. Bo and a guest reviewed the first too.
  const join = (share: typeof a, session: object, displayName: string) =>
    send(201, "POST", participants, { ...share.link, ...session }, { displayName });
  const onA = await join(a, ada, "Ada");
  const path = client();
  await send(201, "PUT", path, { ...a.link, ...ada }, mark);
  const guest = await a.join("Guest");
  const boOnA = await join(a, bo, "Bo");
  // On the second paper she was a guest first.
  const guestOnC = await c.join("Ada as guest");
  const { participant: onC } = await send(200, "POST", claimPath, { ...guestOnC, ...laptop });
  await join(own, ada, "Ada");
  const cursor = { a: (await a.changes()).cursor, c: (await c.changes()).cursor };
  const others = async () =>
    (await people()).filter(
      (row) =>
        row.accountUserId !== "user_ada" &&
        row.id !== onA.participantId &&
        row.id !== onC.participantId,
    );
  const untouched = await others();
  expect(untouched).toHaveLength(2);
  const written = await db.select().from(relayShareComments);
  const forget = (extra = Effect.void as Effect.Effect<void, string>) =>
    Effect.runPromise(
      transaction((tx) =>
        Effect.gen(function* () {
          yield* deleteAccountShares(tx, "user_ada");
          yield* extra;
        }),
      ).pipe(Effect.exit),
    );

  // With the rest of the account's deletion or not at all.
  await forget(Effect.fail("rollback"));
  expect((await send(200, "GET", accountPath, ada)).account).not.toBeNull();
  expect((await a.changes()).cursor).toBe(cursor.a);
  expect(await db.select().from(relayShareSessions)).toHaveLength(3);

  await forget();
  // Her sessions are gone from every device, and Bo's is not.
  expect((await db.select().from(relayShareSessions)).map((row) => row.userId)).toEqual([
    "user_bo",
  ]);
  for (const session of [ada, laptop]) {
    expect(await send(200, "GET", accountPath, session)).toEqual({ signIn, account: null });
    expect((await send(401, "GET", comments, { ...a.link, ...session })).code).toBe("signed_out");
  }
  await send(404, "GET", view, own.link);

  // Each author's next pull shows the reviewer without an address. The comments stay.
  expect(await a.changes(cursor.a)).toEqual({
    changes: [{ type: "participant", seq: cursor.a + 1, participant: { ...onA, email: null } }],
    participants: [],
    cursor: cursor.a + 1,
    more: false,
  });
  expect(await c.changes(cursor.c)).toEqual({
    changes: [{ type: "participant", seq: cursor.c + 1, participant: { ...onC, email: null } }],
    participants: [],
    cursor: cursor.c + 1,
    more: false,
  });
  expect((await send(200, "GET", a.path, a.author)).participants).toEqual([
    { ...onA, email: null, commentCount: 1, lastSeenAt: expect.any(String) },
    {
      participantId: expect.any(String),
      displayName: "Guest",
      email: null,
      commentCount: 0,
      lastSeenAt: expect.any(String),
    },
    { ...boOnA, email: "bo@example.org", commentCount: 0, lastSeenAt: expect.any(String) },
  ]);
  expect(await db.select().from(relayShareComments)).toEqual(
    written.filter((row) => row.shareId !== own.shareId),
  );
  // No account and no token: no one can change those comments any more.
  for (const id of [onA.participantId, onC.participantId])
    expect(await person(id)).toMatchObject({
      tokenHash: null,
      accountUserId: null,
      accountEmail: null,
    });
  // Other reviewers are as they were, and still themselves.
  expect(await others()).toEqual(untouched);
  expect((await send(200, "GET", comments, { ...a.link, ...bo })).participant).toEqual(boOnA);
  expect((await send(200, "GET", comments, guest)).participant.displayName).toBe("Guest");

  // The deletion is retried until it settles: another pass changes nothing.
  await forget();
  expect([(await a.changes()).cursor, (await c.changes()).cursor]).toEqual([
    cursor.a + 1,
    cursor.c + 1,
  ]);
});

it("logs nothing about who signs in when a request fails", async () => {
  const messages: unknown[] = [];
  const warnings: unknown[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Error") messages.push(message);
    if (logLevel === "Warn") warnings.push(message);
  });
  const identity = { userId: "user_secret", name: "Private Name", email: "private@example.org" };
  identities.set("private-code", identity);
  const broken: Service = {
    ...service,
    account: service.account,
    transaction: () =>
      Effect.fail(new SqlError({ reason: new ConnectionError({ cause: new Error("driver") }) })),
  };
  const session = "s".repeat(43);
  for (const request of [
    new Request(origin + sessionPath + "?code=private-code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "private-code", verifier }),
    }),
    new Request(origin + accountPath, { headers: { "X-Account-Session": session } }),
    new Request(origin + sessionPath, {
      method: "DELETE",
      headers: { "X-Account-Session": session },
    }),
  ]) {
    const response = await Effect.runPromise(
      handle(broken, request).pipe(Effect.provide(Logger.layer([logger]))),
    );
    expect(response.status).toBe(500);
    expect(response.body).toBeNull();
  }
  expect(messages).toHaveLength(3);
  const logs = JSON.stringify(messages);
  expect(logs).toContain("SqlError.ConnectionError");
  for (const value of ["private-code", verifier, session, sha(session), ...Object.values(identity)])
    expect(logs).not.toContain(value);

  // A sign-in the provider refuses is logged for whoever set the provider up, as the step that
  // failed and its status: a wrong redirect URI there looks like a stale code from outside.
  expect(warnings).toEqual([]);
  const refused = await Effect.runPromise(
    handle(
      service,
      new Request(origin + sessionPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "stale-code", verifier }),
      }),
    ).pipe(Effect.provide(Logger.layer([logger]))),
  );
  expect(refused.status).toBe(400);
  expect(warnings).toEqual([
    ["share sign-in failed", { "share.sign_in.failure": "token answered 400" }],
  ]);
});
