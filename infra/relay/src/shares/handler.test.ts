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
  relaySharePlacements,
  relayShares,
  relayShareSessions,
  relayShareVersions,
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
  // Uploads the bytes as the share's version `version`: its first, unless the test says otherwise.
  const upload = (bytes = pdf, expected = 200, headers: Headers = {}, version = 1) =>
    send(
      expected,
      "PUT",
      path + "/versions/" + version + "/pdf",
      {
        ...author,
        "content-length": String(bytes.length),
        "X-Pdf-Sha256": sha(bytes),
        "X-Pdf-Pages": "2",
        ...headers,
      },
      bytes,
    );
  const key = (bytes = pdf, version = 1) => share.shareId + "/v" + version + "-" + sha(bytes);
  const changes = (after = 0, limit = 500) =>
    send(200, "GET", path + "/changes?after=" + after + "&limit=" + limit, author);
  const seen = () => send(200, "GET", path, author);
  const place = (version: number, placements: unknown[], expected = 204) =>
    send(expected, "PUT", path + "/versions/" + version + "/placements", author, { placements });
  return { ...share, linkToken, author, path, link, join, upload, key, changes, seen, place };
};
const mark = {
  page: 0,
  rect: [0, 0, 1, 1],
  rects: [[0.1, 0.2, 0.3, 0.4]],
  kind: null,
  quote: "Text",
  body: "Expand",
  version: 1,
};
// The same mark as the author gets it.
const { version: _version, ...markOnly } = mark;
const stored = (bytes = pdf) => ({ byteSize: bytes.length, sha256: sha(bytes), pageCount: 2 });
// A version as the author and as a reviewer see it.
const versionOf = (version: number, bytes = pdf) => ({
  version,
  createdAt: expect.any(String),
  pdf: stored(bytes),
});
const guestVersion = (version: number, bytes = pdf) => ({
  version,
  createdAt: expect.any(String),
  pdf: { byteSize: bytes.length, pageCount: 2 },
});
// What a reviewer's list says of a comment nobody has sent or placed.
const unsent = { sentAt: null, pending: true, placements: [] };
const sendPath = "/api/s/send";
// Sends everything the reviewer has that the author has not.
const deliver = (who: Headers) => send(200, "POST", sendPath, who);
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
    new Request(origin + share.path + "/versions/1/pdf?token=" + share.linkToken, {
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
  const placed = {
    placements: [{ commentId: created.commentId, page: 0, rect: [0, 0, 1, 1], rects: [] }],
  };
  for (const headers of [b.author, a.link, user, { authorization: "Bearer " + a.linkToken }, {}]) {
    await send(404, "GET", a.path, headers);
    await send(404, "GET", a.path + "/changes", headers);
    await send(404, "PUT", a.path + "/versions/2/pdf", headers, pdf);
    await send(404, "PUT", a.path + "/versions/2/placements", headers, placed);
    await send(404, "PUT", a.path + "/versions/2/placements", headers, "bad json");
    await send(404, "POST", a.path + "/revoke", headers);
  }
  await send(404, "GET", "/api/author/shares/shr_unknown", a.author);
  // The author reads, uploads versions, places comments and revokes; nothing else exists on a share.
  await send(404, "GET", a.path + "/unknown", a.author);
  for (const route of ["/pdf", "/versions", "/versions/1", "/versions/1/pdf", "/versions/1/placements"]) {
    await send(404, "GET", a.path + route, a.author);
    await send(404, "DELETE", a.path + route, a.author);
  }
  for (const route of [
    "/pdf",
    "/versions/one/pdf",
    "/versions/1/pdf/",
    "/versions/-1/pdf",
    "/versions/1.5/pdf",
  ])
    await send(404, "PUT", a.path + route, a.author, pdf);
  await send(404, "POST", a.path + "/versions/1/placements", a.author, placed);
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
    await send(404, "POST", sendPath, headers);
  }
  // Sending is a request of its own: nothing else lives beside it.
  for (const method of ["GET", "PUT", "DELETE"]) await send(404, method, sendPath, user);

  // Each link reads its own share and PDF.
  expect(await send(200, "GET", file, a.link)).toBe(pdf);
  expect(await send(200, "GET", file, b.link)).toBe(other);
  expect((await send(200, "GET", view, b.link)).shareId).toBe(b.shareId);
  expect(await send(200, "GET", view, user)).toEqual({
    shareId: a.shareId,
    title: "Paper",
    authorName: null,
    expiresAt: a.expiresAt,
    versions: [guestVersion(1)],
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
  // A send delivers to the author of that share, and only the sender's comments.
  expect(await deliver(outsider)).toMatchObject({ changes: 1 });
  expect((await b.changes()).changes).toHaveLength(2);
  expect((await a.changes()).changes).toEqual([]);
  expect(await deliver(second)).toMatchObject({ changes: 1 });
  expect((await a.changes()).changes).toMatchObject([
    { type: "participant", participant: { displayName: "Bo" } },
    { type: "comment", comment: { commentId: theirs.commentId, body: "Mine" } },
  ]);
  // An author's placement reaches comments of that share only.
  const elsewhere = (await send(200, "GET", comments, outsider)).comments[0].commentId;
  await b.upload(other, 200, {}, 2);
  await b.place(2, [{ ...placed.placements[0], commentId: elsewhere }]);
  expect((await b.place(2, placed.placements, 400)).code).toBe("invalid_request");

  // Secrets are stored as hashes only.
  const rows = JSON.stringify([
    await db.select().from(relayShares),
    await db.select().from(relayShareParticipants),
    await db.select().from(relayShareVersions),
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
    // Sending is a write, and what was refused was not delivered.
    await send(429, "POST", sendPath, who);
    await send(200, "GET", comments, who);
    await send(200, "GET", view, a.link);
    await send(200, "GET", file, a.link);
  }
  expect((await a.changes()).changes).toEqual([]);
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
  limited.length = 0;
  expect(await deliver(who)).toMatchObject({ changes: 1 });
  expect(limited).toEqual([
    ["ip", "loopback"],
    ["participant", sha(who["X-Participant-Token"])],
  ]);
  // A method the guest API does not have is answered before any limiter or lock.
  blocked = "ip";
  limited.length = 0;
  for (const method of ["HEAD", "OPTIONS"]) await send(404, method, view, a.link);
  expect(limited).toEqual([]);
  blocked = "";
  // Reads are not limited, and they write nothing and lock nothing: no row says when a
  // reviewer was last here, and no reader keeps a writer waiting.
  statements.length = 0;
  await send(200, "GET", comments, who);
  await send(200, "GET", view, a.link);
  await send(200, "GET", file, a.link);
  await send(200, "GET", file + "?version=1", a.link);
  await a.seen();
  await a.changes();
  expect(statements.length).toBeGreaterThan(6);
  expect(statements.filter((query) => !/^(select|set transaction) /i.test(query))).toEqual([]);
  expect(statements.filter((query) => /for update/i.test(query))).toEqual([]);
  // Joining has no participant yet, so only the address counts.
  await send(201, "POST", participants, a.link, { displayName: "Bo" });
  blocked = "ip";
  await send(429, "POST", participants, a.link, { displayName: "Bo" });
});

it("merges renames and sent comments into one window and names referenced participants", async () => {
  const a = await create();
  await a.upload();
  const who = await a.join();
  // A send numbers its comments in the order of the paper: these two are on the first and second page.
  const c1 = await send(201, "PUT", client(), who, mark);
  await send(201, "PUT", client(), who, { ...mark, page: 1 });
  // The first send introduces the reviewer (1) before its comments (2 and 3).
  expect(await deliver(who)).toEqual({ sentAt: expect.any(String), changes: 2 });
  const name = await send(200, "PATCH", me, who, { displayName: "Grace" });
  expect(name).toEqual({ participantId: expect.stringMatching(/^prt_/), displayName: "Grace" });
  // The author also gets the address of a reviewer's account: none for a guest.
  const named = { ...name, email: null };
  await send(201, "PUT", client(), who, mark);
  await deliver(who);
  const bo = await a.join("Bo");
  await send(201, "PUT", client(), bo, mark);
  await deliver(bo);
  // The rename moved that participant row to 4.
  expect(await a.changes(0, 2)).toMatchObject({
    changes: [
      {
        type: "comment",
        seq: 2,
        comment: { commentId: c1.commentId, participantId: name.participantId },
      },
      { type: "comment", seq: 3, comment: { page: 1 } },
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
    changes: [
      { type: "participant", seq: 6, participant: { displayName: "Bo" } },
      { type: "comment", seq: 7 },
    ],
    participants: [{ displayName: "Bo", email: null }],
    cursor: 7,
    more: false,
  });
  expect(await a.changes(7)).toEqual({ changes: [], participants: [], cursor: 7, more: false });
  expect((await a.changes()).changes.map((change: { seq: number }) => change.seq)).toEqual([
    2, 3, 4, 5, 6, 7,
  ]);

  // The reviewer's own list carries the name the server has now, and what the author has.
  const firstPage = await send(200, "GET", comments + "?limit=1", who);
  expect(firstPage).toEqual({
    participant: name,
    comments: [{ ...c1, sentAt: expect.any(String), pending: false }],
    unsentDeletions: 0,
    next: c1.commentId,
  });
  const rest = await send(200, "GET", comments + "?after=" + c1.commentId + "&limit=2", who);
  expect(rest.comments).toHaveLength(2);
  expect(rest.next).toBeNull();
  const quiet = await a.join("Quiet");
  expect(await send(200, "GET", comments, quiet)).toEqual({
    participant: { participantId: expect.stringMatching(/^prt_/), displayName: "Quiet" },
    comments: [],
    unsentDeletions: 0,
    next: null,
  });
  await send(400, "GET", comments + "?after=" + c1.commentId, quiet);
  await send(400, "GET", comments + "?after=cmt_" + "a".repeat(20), who);
  await send(400, "GET", comments + "?after=nonsense", who);
  for (const n of [0, 501, 1.5]) {
    await send(400, "GET", comments + "?limit=" + n, who);
    await send(400, "GET", a.path + "/changes?limit=" + n, a.author);
  }
  await send(400, "GET", a.path + "/changes?after=-1", a.author);
});

// What the author has before anyone sends.
const nothing = { changes: [], participants: [], cursor: 0, more: false };

it("creates, replaces and deletes a comment by client id, with no-op retries and terminal tombstones, and tells the author nothing", async () => {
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
    ...unsent,
  });
  expect(await a.changes()).toEqual(nothing);

  // Saving the stored text again changes nothing, whatever mark and version it carries.
  expect(await send(200, "PUT", path, who, mark)).toEqual(created);
  const moved = {
    kind: "point",
    page: 99,
    rect: [0.5, 0.5, 0.5, 0.5],
    rects: [],
    quote: "Other",
    version: 7,
  };
  expect(await send(200, "PUT", path, who, { ...moved, body: mark.body })).toEqual(created);

  // A new text replaces the body; the mark and its version stay as created.
  const edited = await send(200, "PUT", path, who, { ...moved, body: "Edited" });
  expect(edited).toEqual({ ...created, body: "Edited", updatedAt: expect.any(String) });
  expect(Date.parse(edited.updatedAt)).toBeGreaterThanOrEqual(Date.parse(created.createdAt));
  expect((await send(200, "GET", comments, who)).comments).toEqual([edited]);
  // The body must still be a well-formed request with a valid text.
  await send(400, "PUT", path, who, { body: "Again" });
  const { version: _, ...unversioned } = mark;
  await send(400, "PUT", path, who, { ...unversioned, body: "Again" });
  await send(400, "PUT", path, who, { ...mark, body: "Again", version: "1" });
  await send(400, "PUT", path, who, { ...mark, body: "Again", rect: [0, 0, 0] });
  await send(400, "PUT", path, who, { ...mark, body: "Again", extra: 1 });
  await send(400, "PUT", path, who, { ...mark, body: " " });
  await send(413, "PUT", path, who, { ...mark, body: "a".repeat(limits.bodyChars + 1) });
  expect((await send(200, "GET", comments, who)).comments).toEqual([edited]);

  await send(204, "DELETE", path, who);
  await send(204, "DELETE", path, who);
  for (const body of ["Edited", "Back"])
    expect((await send(409, "PUT", path, who, { ...mark, body })).code).toBe("deleted");
  expect(await send(200, "GET", comments, who)).toMatchObject({ comments: [], unsentDeletions: 0 });
  // The row stays for its client id, without the reviewer's words.
  expect(await db.select().from(relayShareComments)).toMatchObject([
    { id: created.commentId, body: "", quote: "", seq: null, sentBody: null, sentAt: null },
  ]);

  // A replacement mark is `delete`, whose text may be empty when created and when edited.
  const strike = client();
  await send(201, "PUT", strike, who, { ...mark, kind: "delete", body: "" });
  await send(200, "PUT", strike, who, { ...mark, kind: "delete", body: "instead" });
  expect((await send(200, "PUT", strike, who, { ...mark, body: "" })).body).toBe("");

  // None of this reached the author: no reviewer, no comment, no number taken.
  expect(await a.changes()).toEqual(nothing);
  expect((await a.seen()).participants).toEqual([]);
  expect((await db.select().from(relayShares))[0]!.nextSeq).toBe(0);
  // A comment deleted before it was sent is gone for good: a send does not bring it back.
  expect(await deliver(who)).toEqual({ sentAt: expect.any(String), changes: 1 });
  expect(JSON.stringify(await a.changes())).not.toContain(created.commentId);
});

it("delivers a reviewer's comments to the author when they send, all at once and only then", async () => {
  const a = await create();
  await a.upload();
  const who = await a.join();
  const bo = await a.join("Bo");
  const [first, second, third, dropped, fourth] = [client(), client(), client(), client(), client()];
  const c1 = await send(201, "PUT", first, who, { ...mark, body: "Draft" });
  const c2 = await send(201, "PUT", second, who, { ...mark, page: 1, body: "Second" });
  await send(200, "PUT", first, who, { ...mark, body: "First" });
  const theirs = await send(201, "PUT", client(), bo, { ...mark, body: "Bo's" });
  // Saved, and the reviewer's alone.
  expect(await send(200, "GET", comments, who)).toMatchObject({
    comments: [
      { commentId: c1.commentId, body: "First", ...unsent },
      { commentId: c2.commentId, ...unsent },
    ],
    unsentDeletions: 0,
  });
  expect(await a.changes()).toEqual(nothing);
  expect((await a.seen()).participants).toEqual([]);
  // Sending needs the reviewer: the link alone sends nothing.
  await send(404, "POST", sendPath, a.link);

  const { participantId } = (await send(200, "GET", comments, who)).participant;
  const ada = { participantId, displayName: "Ada", email: null };
  const sent1 = await deliver(who);
  expect(sent1).toEqual({ sentAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/), changes: 2 });
  // What the author has of a comment: its mark, the text as sent and the time of the send.
  const state = (comment: { commentId: string }, patch: object) => ({
    ...markOnly,
    commentId: comment.commentId,
    participantId,
    version: 1,
    sentAt: sent1.sentAt,
    deleted: false,
    ...patch,
  });
  const feed = await a.changes();
  expect(feed).toEqual({
    changes: [
      { type: "participant", seq: 1, participant: ada },
      { type: "comment", seq: 2, comment: state(c1, { body: "First" }) },
      { type: "comment", seq: 3, comment: state(c2, { page: 1, body: "Second" }) },
    ],
    participants: [ada],
    cursor: 3,
    more: false,
  });
  // Both comments went in one transaction, under one time, and nobody else's went with them.
  expect(await send(200, "GET", comments, who)).toMatchObject({
    comments: [
      { commentId: c1.commentId, sentAt: sent1.sentAt, pending: false },
      { commentId: c2.commentId, sentAt: sent1.sentAt, pending: false },
    ],
  });
  expect((await send(200, "GET", comments, bo)).comments).toEqual([theirs]);
  expect((await a.seen()).participants).toEqual([{ ...ada, commentCount: 2 }]);

  // Sending again delivers nothing and records nothing.
  for (let i = 0; i < 2; i++) expect(await deliver(who)).toEqual({ sentAt: null, changes: 0 });
  expect(await a.changes()).toEqual(feed);
  expect((await db.select().from(relayShares))[0]!.nextSeq).toBe(3);

  // An edit is the reviewer's until the next send. The author keeps what was sent.
  await send(200, "PUT", first, who, { ...mark, body: "Reworded" });
  expect((await send(200, "GET", comments, who)).comments[0]).toMatchObject({
    body: "Reworded",
    sentAt: sent1.sentAt,
    pending: true,
  });
  expect(await a.changes()).toEqual(feed);
  // Put back as it was sent, there is nothing to send.
  await send(200, "PUT", first, who, { ...mark, body: "First" });
  expect((await send(200, "GET", comments, who)).comments[0].pending).toBe(false);
  expect(await deliver(who)).toEqual({ sentAt: null, changes: 0 });

  // A changed text, a deletion of a comment the author has, a comment written and deleted
  // again, and a new one.
  await send(200, "PUT", first, who, { ...mark, body: "Third" });
  await send(204, "DELETE", second, who);
  const gone = await send(201, "PUT", dropped, who, { ...mark, body: "Never mind" });
  await send(204, "DELETE", dropped, who);
  const c4 = await send(201, "PUT", fourth, who, { ...mark, page: 1, body: "Fourth" });
  expect(await send(200, "GET", comments, who)).toMatchObject({
    comments: [
      { commentId: c1.commentId, pending: true },
      { commentId: c4.commentId, ...unsent },
    ],
    // The deleted comment is not listed, and the author still has it.
    unsentDeletions: 1,
  });
  expect(await a.changes()).toEqual(feed);
  expect((await a.seen()).participants).toEqual([{ ...ada, commentCount: 2 }]);

  const sent2 = await deliver(who);
  expect(sent2).toEqual({ sentAt: expect.any(String), changes: 3 });
  // A send is numbered in the order of the paper and, within a page, of the comments' random
  // ids, so the numbers say nothing about the order the reviewer worked in.
  const onPage1 = [
    // A deletion reaches the author without the reviewer's words.
    state(c2, { page: 1, body: "", quote: "", sentAt: sent2.sentAt, deleted: true }),
    state(c4, { page: 1, body: "Fourth", sentAt: sent2.sentAt }),
  ].sort((x, y) => (x.commentId < y.commentId ? -1 : 1));
  expect(await a.changes(3)).toEqual({
    changes: [
      { type: "comment", seq: 4, comment: state(c1, { body: "Third", sentAt: sent2.sentAt }) },
      { type: "comment", seq: 5, comment: onPage1[0] },
      { type: "comment", seq: 6, comment: onPage1[1] },
    ],
    participants: [ada],
    cursor: 6,
    more: false,
  });
  expect(await send(200, "GET", comments, who)).toMatchObject({
    comments: [
      { commentId: c1.commentId, sentAt: sent2.sentAt, pending: false },
      { commentId: c4.commentId, sentAt: sent2.sentAt, pending: false },
    ],
    unsentDeletions: 0,
  });
  expect((await a.seen()).participants).toEqual([{ ...ada, commentCount: 2 }]);
  expect(await deliver(who)).toEqual({ sentAt: null, changes: 0 });
  // The comment deleted before it was sent never reached the author, and the sent deletion
  // left none of its text with the service.
  expect(JSON.stringify(await a.changes())).not.toContain(gone.commentId);
  const rows = await db.select().from(relayShareComments);
  expect(rows.find((row) => row.id === c2.commentId)).toMatchObject({
    body: "",
    quote: "",
    sentBody: "",
    sentDeleted: true,
  });
  expect(rows.find((row) => row.id === gone.commentId)).toMatchObject({ seq: null, sentAt: null });
  // Bo's comment is still Bo's alone.
  expect(JSON.stringify(await a.changes())).not.toContain(theirs.commentId);
});

it("takes back a deletion the author does not have, as the same comment and with nothing to send", async () => {
  const a = await create();
  await a.upload();
  await a.upload(other, 200, {}, 2);
  const who = await a.join();
  const [same, reworded, edited, strike] = [client(), client(), client(), client()];
  await send(201, "PUT", same, who, { ...mark, body: "Same" });
  await send(201, "PUT", reworded, who, { ...mark, page: 1, body: "As sent" });
  await send(201, "PUT", edited, who, { ...mark, body: "Before the edit" });
  await send(201, "PUT", strike, who, { ...mark, kind: "delete", body: "" });
  const sent = await deliver(who);
  expect(sent.changes).toBe(4);
  // The author's Papilot has found where two of them sit in the second version.
  type Mine = { commentId: string; placements: unknown[] };
  const listed = async () =>
    (await send(200, "GET", comments, who)) as { comments: Mine[]; unsentDeletions: number };
  const at = (commentId: string) => ({ commentId, page: 1, rect: [0, 0, 0.5, 0.5], rects: [] });
  const before = (await listed()).comments;
  await a.place(2, [at(before[0]!.commentId), at(before[1]!.commentId)]);
  const [c1, c2, c3, c4] = (await listed()).comments;
  expect([c1!.placements, c2!.placements, c3!.placements]).toEqual([
    [{ version: 2, page: 1, rect: [0, 0, 0.5, 0.5], rects: [] }],
    [{ version: 2, page: 1, rect: [0, 0, 0.5, 0.5], rects: [] }],
    [],
  ]);
  const [feed, people, rows] = [
    await a.changes(),
    (await a.seen()).participants,
    await db.select().from(relayShareComments).orderBy(relayShareComments.id),
  ];
  // Nothing the author can ask for, and nothing a send would deliver, has changed.
  const untouched = async () => {
    expect(await a.changes()).toEqual(feed);
    expect((await a.seen()).participants).toEqual(people);
    expect((await db.select().from(relayShares))[0]!.nextSeq).toBe(feed.cursor);
  };
  // The request's mark and version are not read, as in an edit.
  const elsewhere = { kind: "point", page: 9, rect: [0.5, 0.5, 0.5, 0.5], rects: [], quote: "Other", version: 2 };

  // Deleted, the comment is off the reviewer's list while the author still has it...
  await send(204, "DELETE", same, who);
  expect(await listed()).toMatchObject({ comments: [c2, c3, c4], unsentDeletions: 1 });
  await untouched();
  // ...and saving it again with the text the author has takes the deletion back: the same
  // comment, mark, version, quote and placements, and nothing to send.
  const back = await send(200, "PUT", same, who, { ...elsewhere, body: "Same" });
  expect(back).toEqual({ ...c1, updatedAt: expect.any(String) });
  expect(back).toMatchObject({ quote: "Text", version: 1, sentAt: sent.sentAt, pending: false });
  expect(await listed()).toMatchObject({ comments: [back, c2, c3, c4], unsentDeletions: 0 });
  expect(await deliver(who)).toEqual({ sentAt: null, changes: 0 });
  await untouched();
  // The row is as the send left it, but for the time the reviewer last touched it.
  const restored = await db.select().from(relayShareComments).orderBy(relayShareComments.id);
  expect(restored.map(({ updatedAt: _, ...row }) => row)).toEqual(
    rows.map(({ updatedAt: _, ...row }) => row),
  );
  // Restored, it is an ordinary comment: the same request again is a retry.
  expect(await send(200, "PUT", same, who, { ...mark, body: "Same" })).toEqual(back);

  // The text is checked like an edit's, and a request that is refused restores nothing.
  await send(204, "DELETE", reworded, who);
  await send(400, "PUT", reworded, who, { ...mark, body: " " });
  await send(400, "PUT", reworded, who, { body: "As sent" });
  await send(413, "PUT", reworded, who, { ...mark, body: "a".repeat(limits.bodyChars + 1) });
  expect(await listed()).toMatchObject({ comments: [back, c3, c4], unsentDeletions: 1 });
  // With another text it comes back as that comment, edited: one change for the next send.
  const changed = await send(200, "PUT", reworded, who, { ...elsewhere, body: "Other words" });
  expect(changed).toEqual({ ...c2, body: "Other words", pending: true, updatedAt: expect.any(String) });
  expect(await listed()).toMatchObject({ comments: [back, changed, c3, c4], unsentDeletions: 0 });
  await untouched();

  // An edit that was not sent went with the deletion. Restoring the text the author has leaves
  // nothing to send; a strike-through comes back with its empty text.
  await send(200, "PUT", edited, who, { ...mark, body: "Never sent" });
  for (const path of [edited, strike]) await send(204, "DELETE", path, who);
  expect((await listed()).unsentDeletions).toBe(2);
  expect(await send(200, "PUT", edited, who, { ...mark, body: "Before the edit" })).toEqual({
    ...c3,
    updatedAt: expect.any(String),
  });
  expect(await send(200, "PUT", strike, who, { ...mark, body: "" })).toEqual({
    ...c4,
    updatedAt: expect.any(String),
  });
  expect((await listed()).unsentDeletions).toBe(0);
  await untouched();

  // The send delivers the one edit, as an edit of the comment the author has.
  const sent2 = await deliver(who);
  expect(sent2).toEqual({ sentAt: expect.any(String), changes: 1 });
  const after = await a.changes(feed.cursor);
  expect(after.changes).toEqual([
    {
      type: "comment",
      seq: feed.cursor + 1,
      comment: {
        ...markOnly,
        page: 1,
        commentId: c2!.commentId,
        participantId: feed.participants[0].participantId,
        version: 1,
        body: "Other words",
        sentAt: sent2.sentAt,
        deleted: false,
      },
    },
  ]);
  expect((await a.seen()).participants).toEqual(people);
  expect((await listed()).comments[1]).toEqual({ ...changed, sentAt: sent2.sentAt, pending: false });
});

it("leaves a comment deleted when the author never had it or has its deletion", async () => {
  const a = await create();
  await a.upload();
  const who = await a.join();
  const [never, gone, again, kept] = [client(), client(), client(), client()];
  await send(201, "PUT", gone, who, { ...mark, body: "Sent" });
  await send(201, "PUT", again, who, { ...mark, body: "Sent too" });
  await send(201, "PUT", kept, who, { ...mark, body: "Stays" });
  await deliver(who);
  const refused = async (path: string, texts: string[]) => {
    for (const body of texts)
      expect((await send(409, "PUT", path, who, { ...mark, body })).code).toBe("deleted");
  };

  // The author never had this one, although they have others of the reviewer's: deleting it
  // took its text, and no send before or after makes it one the author has.
  await send(201, "PUT", never, who, { ...mark, body: "Draft" });
  await send(204, "DELETE", never, who);
  await refused(never, ["Draft", "Other"]);
  // The author has this deletion.
  await send(204, "DELETE", gone, who);
  expect(await deliver(who)).toEqual({ sentAt: expect.any(String), changes: 1 });
  await refused(gone, ["Sent", "Other", ""]);
  await refused(never, ["Draft"]);
  // A deletion taken back once is still a deletion when it is made again and sent.
  await send(204, "DELETE", again, who);
  await send(200, "PUT", again, who, { ...mark, body: "Sent too" });
  await send(204, "DELETE", again, who);
  expect(await deliver(who)).toEqual({ sentAt: expect.any(String), changes: 1 });
  await refused(again, ["Sent too"]);

  // Each refusal left its comment as it was, for the reviewer and for the author.
  const feed = await a.changes();
  expect(await send(200, "GET", comments, who)).toMatchObject({
    comments: [{ body: "Stays", pending: false }],
    unsentDeletions: 0,
  });
  expect(await deliver(who)).toEqual({ sentAt: null, changes: 0 });
  expect(await a.changes()).toEqual(feed);
  const states = (feed.changes as Entry[]).flatMap((change) =>
    change.type === "comment" ? [[change.comment.body, change.comment.deleted]] : [],
  );
  expect(states).toEqual([
    ["Stays", false],
    ["", true],
    ["", true],
  ]);
  expect(JSON.stringify(feed)).not.toContain("Draft");
  expect((await a.seen()).participants).toMatchObject([{ commentCount: 1 }]);
  const stored = await db.select().from(relayShareComments);
  expect(stored.filter((row) => row.deletedAt !== null).map((row) => [row.body, row.quote])).toEqual([
    ["", ""],
    ["", ""],
    ["", ""],
  ]);
});

it("fails a send as a whole and leaves every comment unsent", async () => {
  const a = await create();
  await a.upload();
  const who = await a.join();
  for (const page of [0, 1]) await send(201, "PUT", client(), who, { ...mark, page });
  // The statement that marks the comments as sent fails after the reviewer was numbered.
  await db.execute(sql`
    create function fail_send() returns trigger language plpgsql as
    $$ begin raise exception 'no send'; end $$`);
  await db.execute(sql`
    create trigger fail_send before update of sent_at on relay_share_comments
    for each row execute function fail_send()`);
  try {
    await send(500, "POST", sendPath, who);
  } finally {
    await db.execute(sql`drop trigger fail_send on relay_share_comments`);
    await db.execute(sql`drop function fail_send()`);
  }
  expect(await a.changes()).toEqual(nothing);
  expect((await db.select().from(relayShares))[0]!.nextSeq).toBe(0);
  expect((await db.select().from(relayShareParticipants))[0]!.seq).toBeNull();
  expect((await send(200, "GET", comments, who)).comments).toMatchObject([unsent, unsent]);
  expect(await deliver(who)).toMatchObject({ changes: 2 });
});

it("stores a display name as one visible line and records a rename only when it changes, once the author has seen the reviewer", async () => {
  const a = await create();
  await a.upload();
  const who = await a.join("  Ada\u202E \n Lovelace\u200B ");
  const { participant } = await send(200, "GET", comments, who);
  expect(participant.displayName).toBe("Ada Lovelace");
  // Nothing visible is no name.
  for (const displayName of ["\u200B", "\u202E\u2066", " \n\t ", "\u0301", "\uD800", "\u3164", "\u115F\uFFA0", "\u2800", "\u200D"])
    await send(400, "POST", participants, a.link, { displayName });
  // Before the first send the author has not seen the reviewer, so a rename records nothing.
  expect(await send(200, "PATCH", me, who, { displayName: "A. Lovelace" })).toEqual({
    ...participant,
    displayName: "A. Lovelace",
  });
  expect(await a.changes()).toEqual(nothing);
  expect(await send(200, "PATCH", me, who, { displayName: "Ada Lovelace" })).toEqual(participant);
  await send(201, "PUT", client(), who, mark);
  await deliver(who);
  const { cursor } = await a.changes();
  expect(cursor).toBe(2);
  for (const displayName of ["Ada Lovelace", "Ada\u0007 Lovelace ", "\u2067Ada Lovelace", "\u200EAda\u200F Lovelace\u061C"])
    expect(await send(200, "PATCH", me, who, { displayName })).toEqual(participant);
  expect((await a.changes()).cursor).toBe(cursor);
  // Joiners inside a name stay: emoji sequences and scripts need them. The author has seen
  // this reviewer, so the new name is theirs at once, with nothing sent.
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

it("shows the author the reviewers who have sent, with the comments they have not taken back", async () => {
  const a = await create();
  const b = await create();
  expect(await a.seen()).toEqual({
    shareId: a.shareId,
    title: "Paper",
    authorName: null,
    status: "active",
    createdAt: expect.any(String),
    expiresAt: a.expiresAt,
    versions: [],
    participants: [],
  });
  await a.upload();
  await b.upload(other);
  const ada = await a.join();
  const jan = await a.join("Jan");
  const bo = await a.join("Bo");
  const [kept, removed, later] = [client(), client(), client()];
  await send(201, "PUT", kept, ada, mark);
  await send(201, "PUT", removed, ada, mark);
  await send(201, "PUT", later, jan, mark);
  await send(201, "PUT", client(), bo, mark);
  const elsewhere = await b.join("Elsewhere");
  await send(201, "PUT", client(), elsewhere, mark);
  await deliver(elsewhere);
  // Three reviewers have written here, and none of them has sent.
  expect(await a.seen()).toMatchObject({ versions: [versionOf(1)], participants: [] });

  const reviewer = (displayName: string, commentCount: number) => ({
    participantId: expect.stringMatching(/^prt_/),
    displayName,
    email: null,
    commentCount,
  });
  const listed = async () =>
    (await a.seen()).participants.sort((x: { displayName: string }, y: { displayName: string }) =>
      x.displayName.localeCompare(y.displayName),
    );
  await deliver(ada);
  expect(await listed()).toEqual([reviewer("Ada", 2)]);
  // A new comment and a deletion count when they are sent, not before.
  await send(201, "PUT", client(), ada, mark);
  await send(204, "DELETE", removed, ada);
  expect(await listed()).toEqual([reviewer("Ada", 2)]);
  await deliver(ada);
  expect(await listed()).toEqual([reviewer("Ada", 2)]);
  await send(204, "DELETE", kept, ada);
  await deliver(ada);
  expect(await listed()).toEqual([reviewer("Ada", 1)]);
  // A reviewer who took everything back has sent, and stays listed.
  await deliver(jan);
  await send(204, "DELETE", later, jan);
  await deliver(jan);
  expect(await listed()).toEqual([reviewer("Ada", 1), reviewer("Jan", 0)]);
  // Bo still has not sent.
  expect((await send(200, "GET", comments, bo)).comments).toMatchObject([unsent]);
  expect((await b.seen()).participants).toEqual([reviewer("Elsewhere", 1)]);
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
    { version: 0 },
    { version: 2 },
    { version: 1.5 },
    { version: 2 ** 31 },
    { version: 2 ** 40 },
    { version: null },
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
    (id,share_id,participant_id,client_id,version,page,rect,rects,quote,body)
    select 'c'||i, share_id,id,gen_random_uuid(),1,0,'[0,0,1,1]','[]','','a'
    from relay_share_participants cross join generate_series(1,1998) i`);
  const last = client();
  await send(201, "PUT", last, who, { ...mark, body: "a".repeat(10000) });
  expect((await send(429, "PUT", client(), who, mark)).code).toBe("quota_exceeded");
  // The quota stops new comments, not saves to an existing one.
  await send(200, "PUT", last, who, { ...mark, body: "Shorter" });
  // A full list goes in one send.
  expect(await deliver(who)).toEqual({ sentAt: expect.any(String), changes: 1999 });
  const sent = await db.select().from(relayShareComments);
  expect(new Set(sent.map((row) => row.seq)).size).toBe(2000);
  expect(new Set(sent.map((row) => row.sentAt?.toISOString() ?? null)).size).toBe(2);
  expect((await a.changes(1999)).cursor).toBe(2000);
  await db.execute(sql`insert into relay_share_participants (id,share_id,token_hash,display_name)
    select 'p'||i,${a.shareId},'hash'||i,'x' from generate_series(1,198) i`);
  await a.join();
  expect((await send(429, "POST", participants, a.link, { displayName: "new" })).code).toBe(
    "quota_exceeded",
  );
});

it("stores a version once: verified, repeatable for the same bytes, refused for others", async () => {
  const a = await create();
  const first = a.path + "/versions/1/pdf";
  const headers = { ...a.author, "X-Pdf-Sha256": sha(pdf), "X-Pdf-Pages": "2" };
  const length = { "content-length": String(pdf.length) };
  const put = (status: number, patch: Headers) =>
    send(status, "PUT", first, { ...headers, ...length, ...patch }, pdf);
  await send(400, "PUT", first, headers, pdf);
  await send(400, "PUT", first, { ...headers, ...length });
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
  expect((await send(200, "GET", view, a.link)).versions).toEqual([]);
  await send(404, "GET", file, a.link);

  expect(await a.upload()).toEqual(versionOf(1));
  expect([...objects.keys()]).toEqual([a.key()]);
  expect(await send(200, "GET", file, a.link)).toBe(pdf);
  // The same PDF again answers with what is stored and transfers nothing: a retry after a
  // lost answer is safe.
  const again = await a.upload(pdf, 200, { "X-Pdf-Pages": "9" });
  expect(again).toEqual(versionOf(1));
  expect(again).toEqual((await a.seen()).versions[0]);
  // A version never takes another PDF.
  expect((await a.upload(other, 409)).code).toBe("upload_conflict");
  expect([puts, objects.size, await queue()]).toEqual([1, 1, []]);
  expect((await a.seen()).versions).toEqual([versionOf(1)]);
});

it("adds versions one after the other and keeps each as it was uploaded", async () => {
  const a = await create();
  const third = "%PDF-1.5 third";
  // The first version is 1, and nothing can be added further ahead than the next.
  for (const version of [2, 3, 2147483647])
    expect((await a.upload(pdf, 400, {}, version)).code).toBe("invalid_request");
  expect((await a.upload(pdf, 400, {}, 0)).code).toBe("invalid_request");
  expect((await a.upload(pdf, 400, {}, 2147483648)).code).toBe("invalid_request");
  expect([puts, objects.size]).toEqual([0, 0]);
  expect(await a.upload()).toEqual(versionOf(1));
  expect((await a.upload(other, 400, {}, 3)).code).toBe("invalid_request");
  expect(await a.upload(other, 200, {}, 2)).toEqual(versionOf(2, other));
  // The header checks of an upload hold for every version, whether it exists or not.
  for (const version of [1, 2, 3]) {
    expect((await a.upload(third, 400, { "X-Pdf-Pages": "0" }, version)).code).toBe(
      "invalid_request",
    );
    expect(
      (await a.upload(third, 413, { "content-length": String(limits.pdfBytes + 1) }, version)).code,
    ).toBe("too_large");
  }
  // Each version that exists answers to its own bytes, and refuses any other.
  expect(await a.upload(pdf, 200, {}, 1)).toEqual(versionOf(1));
  expect(await a.upload(other, 200, {}, 2)).toEqual(versionOf(2, other));
  expect((await a.upload(other, 409, {}, 1)).code).toBe("upload_conflict");
  expect((await a.upload(pdf, 409, {}, 2)).code).toBe("upload_conflict");
  expect((await a.upload(third, 409, {}, 2)).code).toBe("upload_conflict");
  expect(puts).toBe(2);
  // The same bytes may be a later version: it is a version of its own, with a file of its own.
  expect(await a.upload(pdf, 200, {}, 3)).toEqual(versionOf(3));
  expect((await a.upload(third, 400, {}, 5)).code).toBe("invalid_request");
  expect(puts).toBe(3);

  const seen = await a.seen();
  expect(seen.versions).toEqual([versionOf(1), versionOf(2, other), versionOf(3)]);
  // A number never changes, and neither does what was stored under it.
  const rows = await db.select().from(relayShareVersions).orderBy(relayShareVersions.version);
  expect(rows.map((row) => [row.version, row.sha256, row.createdAt.toISOString()])).toEqual(
    seen.versions.map((v: { version: number; createdAt: string; pdf: { sha256: string } }) => [
      v.version,
      v.pdf.sha256,
      v.createdAt,
    ]),
  );

  // The link opens on the latest. Nobody commented, and every earlier version still opens.
  expect((await send(200, "GET", view, a.link)).versions).toEqual([
    guestVersion(1),
    guestVersion(2, other),
    guestVersion(3),
  ]);
  expect(await send(200, "GET", file, a.link)).toBe(pdf);
  expect(await send(200, "GET", file + "?version=1", a.link)).toBe(pdf);
  expect(await send(200, "GET", file + "?version=2", a.link)).toBe(other);
  expect(await send(200, "GET", file + "?version=3", a.link)).toBe(pdf);
  // Only a version that does not exist is not found.
  expect((await send(404, "GET", file + "?version=4", a.link)).code).toBe("not_found");
  for (const version of ["0", "-1", "1.5", "latest", "", "2147483648"])
    expect((await send(400, "GET", file + "?version=" + version, a.link)).code).toBe(
      "invalid_request",
    );
});

it("keeps every version's PDF while the share is stored, with or without comments on it", async () => {
  const a = await create();
  const [v1, v2, v3, v4] = [pdf, other, "%PDF-1.5 third", "%PDF-1.4 fourth"];
  const all = [v1, v2, v3, v4];
  // What the link and the store say of the versions so far: each opens, with its own bytes.
  const opens = async (count: number) => {
    const so = all.slice(0, count);
    expect((await send(200, "GET", view, a.link)).versions).toEqual(
      so.map((bytes, at) => guestVersion(at + 1, bytes)),
    );
    for (const [at, bytes] of so.entries())
      expect(await send(200, "GET", file + "?version=" + (at + 1), a.link)).toBe(bytes);
    expect(await send(200, "GET", file, a.link)).toBe(so.at(-1));
    expect((await send(404, "GET", file + "?version=" + (count + 1), a.link)).code).toBe("not_found");
    expect([...objects.keys()].sort()).toEqual(so.map((bytes, at) => a.key(bytes, at + 1)).sort());
    const rows = await db.select().from(relayShareVersions).orderBy(relayShareVersions.version);
    expect(rows.map((row) => [row.version, row.objectKey, row.sha256, row.byteSize])).toEqual(
      so.map((bytes, at) => [at + 1, a.key(bytes, at + 1), sha(bytes), bytes.length]),
    );
    expect(await queue()).toEqual([]);
  };
  await a.upload(v1);
  const who = await a.join();
  const quiet = await a.join("Quiet");
  // Nobody has commented on the first version when the second and the third arrive.
  await a.upload(v2, 200, {}, 2);
  await opens(2);
  await a.upload(v3, 200, {}, 3);
  await opens(3);

  // A newer version is no reason to refuse a comment: the reviewer may still have an earlier
  // one open, also one nobody has commented on. Its page must be on the version it names.
  const onFirst = client();
  expect((await send(201, "PUT", onFirst, who, mark)).version).toBe(1);
  const late = await send(201, "PUT", client(), quiet, { ...mark, version: 2, body: "Still reading" });
  expect(late.version).toBe(2);
  const onThird = client();
  expect((await send(201, "PUT", onThird, who, { ...mark, version: 3, page: 1 })).version).toBe(3);
  for (const patch of [{ version: 4 }, { version: 3, page: 2 }, { version: 0 }])
    expect((await send(400, "PUT", client(), who, { ...mark, ...patch })).code).toBe(
      "invalid_request",
    );
  // The version of a comment is set once, like its mark.
  expect(await send(200, "PUT", onFirst, who, { ...mark, version: 2, body: "Reworded" })).toMatchObject(
    { version: 1, body: "Reworded" },
  );
  expect((await send(200, "PUT", onFirst, who, { ...mark, version: 9, body: "Reworded" })).version).toBe(1);

  // What reviewers do with their comments changes nothing about the files: sent, unsent or
  // deleted, every version opens as before when the next one arrives and the cleanup has run.
  await deliver(who);
  await send(204, "DELETE", onFirst, who);
  await send(204, "DELETE", onThird, who);
  await send(204, "DELETE", comments + "/" + late.clientId, quiet);
  await a.upload(v4, 200, {}, 4);
  await opens(4);
  await runGc();
  await opens(4);
  // A version takes a comment whatever became of the others on it.
  expect((await send(201, "PUT", client(), quiet, { ...mark, version: 2 })).version).toBe(2);
  // Each version still answers to its own bytes, and to no others.
  expect(await a.upload(v2, 200, {}, 2)).toEqual(versionOf(2, v2));
  expect((await a.upload(v1, 409, {}, 2)).code).toBe("upload_conflict");
  expect(puts).toBe(4);
  expect((await a.seen()).versions).toEqual(all.map((bytes, at) => versionOf(at + 1, bytes)));
});

it("checks a new comment's page against the version it is on, not the latest", async () => {
  const a = await create();
  // Three versions of three, one and two pages.
  const pages = [3, 1, 2];
  for (const [at, count] of pages.entries())
    await a.upload("%PDF-1.7 v" + at, 200, { "X-Pdf-Pages": String(count) }, at + 1);
  const who = await a.join();
  for (const [at, count] of pages.entries()) {
    const version = at + 1;
    // The last page of each takes a comment, and the one after it does not.
    expect(
      await send(201, "PUT", client(), who, { ...mark, version, page: count - 1 }),
    ).toMatchObject({ version, page: count - 1 });
    expect((await send(400, "PUT", client(), who, { ...mark, version, page: count })).code).toBe(
      "invalid_request",
    );
  }
});

it("counts every version toward the account's stored bytes until the share is purged", async () => {
  const [a, b] = [await create(), await create()];
  const { storedBytesPerAccount: room, pdfBytes } = limits;
  // The other link's PDF takes the rest of the account's room, to the byte.
  await db.insert(relayShareVersions).values({
    shareId: b.shareId,
    version: 1,
    objectKey: b.shareId + "/rest",
    byteSize: 1,
    sha256: "0".repeat(64),
    pageCount: 1,
  });
  const rest = (byteSize: number) =>
    db.update(relayShareVersions).set({ byteSize }).where(eq(relayShareVersions.shareId, b.shareId));
  const refused = async () =>
    Effect.runPromise(
      account
        .create("owner", new Request(origin, { method: "POST", body: '{"title":"Paper"}' }))
        .pipe(Effect.flip),
    );

  // This link has held room for the largest PDF since it was created, so its first version fits.
  await rest(room - pdfBytes);
  expect(await a.upload()).toEqual(versionOf(1));
  // Nobody has commented on the first version. It counts all the same, so the second must fit
  // beside it...
  await rest(room - pdf.length - other.length + 1);
  expect((await a.upload(other, 429, {}, 2)).code).toBe("quota_exceeded");
  await rest(room - pdf.length - other.length);
  expect(await a.upload(other, 200, {}, 2)).toEqual(versionOf(2, other));
  // ...and the third beside both. It is refused before any byte is taken...
  const third = "%PDF-1.5 third";
  expect((await a.upload(third, 429, {}, 3)).code).toBe("quota_exceeded");
  expect([puts, await queue()]).toEqual([2, []]);
  // ...and again once the bytes are in, should the room have gone meanwhile.
  await rest(room - pdf.length - other.length - third.length);
  duringPut = () => rest(room - pdf.length - other.length);
  expect((await a.upload(third, 429, {}, 3)).code).toBe("quota_exceeded");
  expect(await queue()).toEqual([[a.key(third, 3), "quota_exceeded"]]);
  await runGc();
  expect((await a.seen()).versions).toHaveLength(2);
  // No version makes room for the next: with room for the third beside the first alone, or
  // beside the second alone, it is refused, and with room beside both it is stored.
  for (const one of [pdf, other]) {
    await rest(room - one.length - third.length);
    expect((await a.upload(third, 429, {}, 3)).code).toBe("quota_exceeded");
  }
  await rest(room - pdf.length - other.length - third.length);
  expect(await a.upload(third, 200, {}, 3)).toEqual(versionOf(3, third));
  const held = pdf.length + other.length + third.length;
  expect(
    (await db.select().from(relayShareVersions)).reduce((bytes, row) => bytes + row.byteSize, 0),
  ).toBe(room);
  expect(await send(200, "GET", file + "?version=1", a.link)).toBe(pdf);

  // A new link needs room for the largest PDF, and an ended share's versions count, every one
  // of them, until it is purged.
  await rest(room - held - pdfBytes + 1);
  expect(await refused()).toMatchObject({ code: "quota_exceeded" });
  await send(204, "POST", a.path + "/revoke", a.author);
  expect(await refused()).toMatchObject({ code: "quota_exceeded" });
  await rest(room - held - pdfBytes);
  const c = await create();
  // That link waits for its PDF, so it holds the room it was given, until it ends.
  expect(await refused()).toMatchObject({ code: "quota_exceeded" });
  await send(204, "POST", c.path + "/revoke", c.author);
  await create();
  // Purging the ended share gives back the room of all three versions, to the byte.
  await rest(room - 2 * pdfBytes);
  expect(await refused()).toMatchObject({ code: "quota_exceeded" });
  await db
    .update(relayShares)
    .set({ purgeAfter: new Date(Date.now() - 1) })
    .where(eq(relayShares.id, a.shareId));
  await runGc();
  expect([...objects.keys()].filter((key) => key.startsWith(a.shareId))).toEqual([]);
  await create();
});

it("refuses bytes that are not a PDF or not the announced length and removes their object", async () => {
  const a = await create();
  expect((await a.upload("garbage", 400)).code).toBe("not_pdf");
  expect(await queue()).toEqual([[a.key("garbage"), "not_pdf"]]);
  expect((await send(200, "GET", view, a.link)).versions).toEqual([]);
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
  expect(await a.upload()).toEqual(versionOf(1));
  expect(await queue()).toEqual([]);
  await runGc();
  expect(await send(200, "GET", file, a.link)).toBe(pdf);
  // A later version that is not a PDF leaves the share as it was.
  expect((await a.upload("garbage", 400, {}, 2)).code).toBe("not_pdf");
  expect(await queue()).toEqual([[a.key("garbage", 2), "not_pdf"]]);
  expect((await a.seen()).versions).toEqual([versionOf(1)]);
  await runGc();
  expect([...objects.keys()]).toEqual([a.key()]);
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
    for (const version of [1, 2]) {
      const a = await create();
      const bytes = version === 1 ? pdf : other;
      if (version === 2) await a.upload();
      duringPut = () => end(a);
      expect((await a.upload(bytes, status, {}, version)).code).toBe(code);
      // A deleted share also queues everything under it.
      expect((await queue()).sort()).toEqual(
        [
          [a.key(bytes, version), code],
          ...(code === "not_found" ? [[a.shareId + "/", "account"]] : []),
        ].sort(),
      );
      if (code !== "not_found") expect((await a.seen()).versions).toHaveLength(version - 1);
      await runGc();
      expect([await queue(), [...objects.keys()]]).toEqual([
        [],
        code === "not_found" || version === 1 ? [] : [a.key()],
      ]);
      objects.clear();
    }
  },
);

it("keeps the first PDF finalized when two uploads of a version race", async () => {
  const earlier = "%PDF-1.5 earlier";
  for (const version of [1, 2]) {
    // As the second version, the race leaves the first as it is.
    const start = async () => {
      const share = await create();
      if (version === 2) await share.upload(earlier);
      const before = version === 2 ? [versionOf(1, earlier)] : [];
      const held = () =>
        [...objects.keys()].filter((key) => key !== share.key(earlier) && key.startsWith(share.shareId));
      return { ...share, before, held };
    };
    // Another PDF wins: this upload loses and its object is removed. The winner's is not.
    const a = await start();
    duringPut = () => a.upload(other, 200, {}, version);
    expect((await a.upload(pdf, 409, {}, version)).code).toBe("upload_conflict");
    expect(await queue()).toEqual([[a.key(pdf, version), "upload_conflict"]]);
    await runGc();
    expect(a.held()).toEqual([a.key(other, version)]);
    expect((await a.seen()).versions).toEqual([...a.before, versionOf(version, other)]);
    expect(await send(200, "GET", file, a.link)).toBe(other);

    // The same PDF wins: both requests succeed and share one object.
    const b = await start();
    const both = { ...versionOf(version), pdf: { ...stored(), pageCount: 3 } };
    duringPut = async () =>
      expect(await b.upload(pdf, 200, { "X-Pdf-Pages": "3" }, version)).toEqual(both);
    expect(await b.upload(pdf, 200, {}, version)).toEqual(both);
    expect(await queue()).toEqual([]);
    await runGc();
    expect(b.held()).toEqual([b.key(pdf, version)]);
    expect(await send(200, "GET", file, b.link)).toBe(pdf);

    // The same PDF wins, then the share ends: the object stays the share's until it is purged.
    const c = await start();
    duringPut = async () => {
      await c.upload(pdf, 200, {}, version);
      await send(204, "POST", c.path + "/revoke", c.author);
    };
    expect((await c.upload(pdf, 410, {}, version)).code).toBe("revoked");
    expect(await queue()).toEqual([]);
    expect((await c.seen()).versions).toEqual([...c.before, versionOf(version)]);
  }

  // The same PDF wins and the next version follows before this request has finished: the
  // object stays the first version's.
  const d = await create();
  duringPut = async () => {
    await d.upload();
    await d.upload(other, 200, {}, 2);
  };
  expect(await d.upload()).toEqual(versionOf(1));
  expect(await queue()).toEqual([]);
  await runGc();
  expect([...objects.keys()].filter((key) => key.startsWith(d.shareId)).sort()).toEqual(
    [d.key(), d.key(other, 2)].sort(),
  );
  expect(await send(200, "GET", file + "?version=1", d.link)).toBe(pdf);
});

it.each(["expired", "revoked"] as const)(
  "ends guest access, uploads and placements for %s shares while the author can sync until the purge",
  async (lifecycle) => {
    const a = await create();
    const late = await create();
    await a.upload();
    const who = await a.join();
    const [path, unsentPath] = [client(), client()];
    const { commentId } = await send(201, "PUT", path, who, mark);
    // Nobody comments on the second version.
    const third = "%PDF-1.5 third";
    await a.upload(other, 200, {}, 2);
    await a.upload(third, 200, {}, 3);
    await deliver(who);
    // Written and not sent when the share ends.
    await send(201, "PUT", unsentPath, who, { ...mark, version: 3, body: "Not sent" });
    await send(200, "PUT", path, who, { ...mark, body: "Reworded, not sent" });
    const feed = await a.changes();
    if (lifecycle === "revoked") {
      for (const share of [a, late]) await send(204, "POST", share.path + "/revoke", share.author);
    } else {
      const now = Date.now();
      await db
        .update(relayShares)
        .set({ expiresAt: new Date(now - 1), purgeAfter: new Date(now + 30 * day) });
    }
    // An ended share takes what was not sent with it: it can be neither read nor sent.
    for (const [method, route, body] of [
      ["GET", view],
      ["GET", file],
      ["GET", file + "?version=2"],
      ["GET", comments],
      ["POST", participants, { displayName: "Bo" }],
      ["PATCH", me, { displayName: "Bo" }],
      ["PUT", path, mark],
      ["PUT", client(), mark],
      ["DELETE", path],
      ["POST", sendPath],
    ] as const)
      expect((await send(410, method, route, who, body)).code).toBe(lifecycle);
    expect((await late.upload(pdf, 410)).code).toBe(lifecycle);
    expect((await a.upload(pdf, 410, {}, 2)).code).toBe(lifecycle);
    expect((await a.upload(pdf, 410, {}, 4)).code).toBe(lifecycle);
    const at = { commentId, page: 0, rect: [0, 0, 1, 1], rects: [] };
    expect((await a.place(2, [at], 410)).code).toBe(lifecycle);
    expect(puts).toBe(3);
    // Stopping again is a no-op, and an expired share stays expired.
    const before = await db.select().from(relayShares);
    await send(204, "POST", a.path + "/revoke", a.author);
    expect(await db.select().from(relayShares)).toEqual(before);
    expect(await a.seen()).toMatchObject({
      status: lifecycle,
      versions: [versionOf(1), versionOf(2, other), versionOf(3, third)],
    });
    // The author's last pull is what was sent.
    expect(await a.changes()).toEqual(feed);
    expect(feed.changes).toMatchObject([{ type: "participant" }, { comment: { body: "Expand" } }]);

    // Every version's file stays until the purge, with or without a comment on it.
    await runGc(new Date(Date.now() + 29 * day));
    expect([...objects.keys()].sort()).toEqual(
      [a.key(), a.key(other, 2), a.key(third, 3)].sort(),
    );
    expect(await db.select().from(relayShares)).toHaveLength(2);
    rejectDelete = true;
    await runGc(new Date(Date.now() + 31 * day));
    await send(404, "GET", a.path + "/changes", a.author);
    await send(404, "GET", view, a.link);
    // Everything stored under a purged share goes: every version, comment and placement, and
    // every file, whether or not a row named it.
    for (const table of [
      relayShares,
      relayShareVersions,
      relayShareParticipants,
      relayShareComments,
      relaySharePlacements,
    ])
      expect(await db.select().from(table)).toEqual([]);
    expect((await queue()).sort()).toEqual(
      [a, late].map((share) => [share.shareId + "/", "purge"]).sort(),
    );
    expect(objects.size).toBe(3);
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
  // Two versions with a file each, a comment that was sent and one that was not, and a placement.
  const who = await a.join();
  const { commentId } = await send(201, "PUT", client(), who, mark);
  await deliver(who);
  await send(201, "PUT", client(), who, mark);
  await a.upload(other, 200, {}, 2);
  await a.place(2, [{ commentId, page: 1, rect: [0, 0, 1, 1], rects: [] }]);
  expect([...objects.keys()].sort()).toEqual([a.key(), a.key(other, 2), b.key(other)].sort());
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
  for (const table of [relayShareParticipants, relayShareComments, relaySharePlacements])
    expect(await db.select().from(table)).toEqual([]);
  expect((await db.select().from(relayShareVersions)).map((row) => row.shareId)).toEqual([
    b.shareId,
  ]);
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
  expect((await send(200, "GET", view, a.link)).versions).toEqual([]);
  await db.update(relayShares).set({ purgeAfter: new Date(Date.now() - 1) });
  await runGc();
  expect([objects.size, await queue()]).toEqual([0, []]);

  // Sending the same PDF again takes the object over.
  const b = await create();
  objects.set(b.key(), pdf);
  expect(await b.upload()).toEqual(versionOf(1));
  expect(await send(200, "GET", file, b.link)).toBe(pdf);
});

const accountPath = "/api/account";
const sessionPath = accountPath + "/session";
const claimPath = participants + "/claim";
const verifier = "v".repeat(43);
const people = () => db.select().from(relayShareParticipants).orderBy(relayShareParticipants.seq);
const person = async (participantId: string) =>
  (await people()).find((row) => row.id === participantId)!;
// The order of the author's list of reviewers: by their random ids.
const byId = (x: { participantId: string }, y: { participantId: string }) =>
  x.participantId < y.participantId ? -1 : 1;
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

it("answers for a session only where a request acts as a participant, after the link and the share's lifecycle", async () => {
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
    ["POST", sendPath, undefined],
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
  // None of that wrote anything: the guest joined and commented, and has sent nothing.
  const rows = async () => [
    await db.select().from(relayShareParticipants),
    await db.select().from(relayShareComments),
  ];
  const written = await rows();
  expect(written.map((table) => table.length)).toEqual([1, 1]);
  expect(written[1]![0]).toMatchObject({ body: "Expand", seq: null });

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
  const held = await rows();
  expect(await send(200, "GET", comments, here)).toEqual({
    participant: null,
    comments: [],
    unsentDeletions: 0,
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
    await send(404, "POST", sendPath, headers);
  }
  expect(await rows()).toEqual(held);
  expect(await a.changes()).toEqual(nothing);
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
      seq: null,
    },
  ]);
  // The author hears of nobody who has not sent.
  expect(await a.changes()).toEqual(nothing);

  // A second device, or the same request again, gets that participant as it is.
  const laptop = { ...a.link, ...(await signInAs("user_ada", "A. Lovelace", "new@example.org")) };
  for (const headers of [here, laptop])
    expect(await send(200, "POST", participants, headers, { displayName: "Someone" })).toEqual(
      joined,
    );
  expect(await people()).toHaveLength(1);
  for (const body of [{ displayName: " " }, {}, "bad json"])
    await send(400, "POST", participants, here, body);

  // From there on the session works as a participant token does, from either device.
  const path = client();
  const created = await send(201, "PUT", path, here, mark);
  expect(await send(200, "GET", comments, laptop)).toEqual({
    participant: joined,
    comments: [created],
    unsentDeletions: 0,
    next: null,
  });
  const edited = await send(200, "PUT", path, laptop, { ...mark, body: "From the laptop" });
  expect(edited).toEqual({ ...created, body: "From the laptop", updatedAt: expect.any(String) });
  const renamed = await send(200, "PATCH", me, laptop, { displayName: "Ada" });
  expect(renamed).toEqual({ participantId: joined.participantId, displayName: "Ada" });
  expect(await a.changes()).toEqual(nothing);
  // What one device wrote, the other sends. The author sees the address the account had when it
  // took the participant.
  expect(await deliver(here)).toMatchObject({ changes: 1 });
  expect(await send(200, "GET", comments + "?limit=1", laptop)).toEqual({
    participant: renamed,
    comments: [{ ...edited, sentAt: expect.any(String), pending: false }],
    unsentDeletions: 0,
    next: null,
  });
  expect((await a.changes()).changes).toMatchObject([
    { type: "participant", seq: 1, participant: { ...renamed, email: "ada@example.org" } },
    {
      type: "comment",
      seq: 2,
      comment: { participantId: joined.participantId, body: "From the laptop" },
    },
  ]);

  // A browser that also holds a guest's token is the account while it is signed in.
  const guest = await a.join("Guest");
  const theirs = client();
  await send(201, "PUT", theirs, guest, mark);
  const both = { ...guest, ...ada };
  expect((await send(200, "GET", comments, both)).participant).toEqual(renamed);
  await send(404, "DELETE", theirs, both);
  const mine = await send(201, "PUT", theirs, both, { ...mark, body: "Mine" });
  expect(await send(200, "POST", participants, both, { displayName: "Guest" })).toEqual(renamed);
  // A send with both sends the account's comments and leaves the guest's where they are.
  expect(await deliver(both)).toMatchObject({ changes: 1 });
  expect((await send(200, "GET", comments, guest)).comments).toMatchObject([
    { body: "Expand", ...unsent },
  ]);
  // A deletion made on one device is the account's on the other, to take back or to send.
  await send(204, "DELETE", path, here);
  expect((await send(200, "GET", comments, laptop)).unsentDeletions).toBe(1);
  expect(await send(200, "PUT", path, laptop, { ...mark, body: "From the laptop" })).toMatchObject({
    commentId: created.commentId,
    pending: false,
  });
  expect((await send(200, "GET", comments, here)).unsentDeletions).toBe(0);
  await send(204, "DELETE", path, laptop);
  expect(await send(200, "GET", comments, here)).toMatchObject({
    comments: [{ ...mine, sentAt: expect.any(String), pending: false }],
    unsentDeletions: 1,
  });

  // An account whose address the provider has not verified is a reviewer without one. The guest
  // has sent nothing, so the author does not have them.
  const bo = { ...a.link, ...(await signInAs("user_bo", "Bo", null)) };
  const unverified = await send(201, "POST", participants, bo, { displayName: "Bo" });
  await send(201, "PUT", client(), bo, mark);
  await deliver(bo);
  expect((await a.seen()).participants).toEqual(
    [
      { ...renamed, email: "ada@example.org", commentCount: 2 },
      { ...unverified, email: null, commentCount: 1 },
    ].sort(byId),
  );

  // The same session is another participant on another share, and only with that share's link.
  await send(404, "GET", comments, ada);
  const there = { ...b.link, ...ada };
  expect((await send(200, "GET", comments, there)).participant).toBeNull();
  await send(404, "POST", sendPath, there);
  const elsewhere = await send(201, "POST", participants, there, { displayName: "Ada" });
  expect(elsewhere.participantId).not.toBe(joined.participantId);
  expect((await send(200, "GET", comments, there)).participant).toEqual(elsewhere);
  expect(await deliver(there)).toEqual({ sentAt: null, changes: 0 });
  expect(await b.changes()).toEqual(nothing);

  // A full share takes no new account, and still knows the ones it has.
  await db.execute(sql`insert into relay_share_participants (id,share_id,token_hash,display_name)
    select 'p'||i,${a.shareId},'hash'||i,'x' from generate_series(1,197) i`);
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
    () => send(200, "POST", sendPath, here),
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
      ["POST", sendPath, undefined],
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
  const [kept, dropped, draft] = [client(), client(), client()];
  await send(201, "PUT", kept, guest, mark);
  await send(201, "PUT", dropped, guest, mark);
  await send(204, "DELETE", dropped, guest);
  // The guest sent a comment, so the author has them (sequence 1 and 2), and wrote another since.
  await deliver(guest);
  await send(201, "PUT", draft, guest, { ...mark, body: "Draft" });
  const list = await send(200, "GET", comments, guest);
  expect(list.comments).toMatchObject([{ pending: false }, { body: "Draft", ...unsent }]);
  const { cursor } = await a.changes();
  expect(cursor).toBe(2);

  // Claiming needs a session, like any other credential a route requires.
  for (const headers of [guest, a.link, ada]) await send(404, "POST", claimPath, headers);
  // The account has not commented here, and a token that names no guest of this share is ignored.
  for (const token of ["x".repeat(43), outsider["X-Participant-Token"], "malformed"])
    expect(await send(200, "POST", claimPath, { ...here, "X-Participant-Token": token })).toEqual({
      participant: null,
    });
  expect(await send(200, "POST", claimPath, here)).toEqual({ participant: null });
  expect((await a.changes()).cursor).toBe(cursor);
  const guestId = list.participant.participantId;
  const before = await person(guestId);
  expect(before.tokenHash).toBe(sha(guest["X-Participant-Token"]));

  // The guest keeps its id, name and comments, sent or not, and gets the account in place of its
  // token.
  const claimed = await send(200, "POST", claimPath, { ...guest, ...ada });
  expect(claimed).toEqual({ participant: { participantId: guestId, displayName: "Guest" } });
  expect(await person(guestId)).toEqual({
    ...before,
    tokenHash: null,
    accountUserId: "user_ada",
    accountEmail: "ada@example.org",
    seq: cursor + 1,
  });
  // The author has this reviewer, so they learn the address at once. The comments are as they were.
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
    ["POST", sendPath, undefined],
    ["PUT", kept, mark],
    ["PUT", client(), mark],
    ["DELETE", kept, undefined],
  ] as const)
    await send(404, method, route, guest, body);
  expect(await send(200, "GET", comments, here)).toEqual(list);
  expect((await send(200, "PUT", kept, here, { ...mark, body: "Signed in" })).commentId).toBe(
    list.comments[0].commentId,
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

  // A guest the author does not have is claimed without a word to the author, who meets them,
  // address included, when they send.
  const quiet = await a.join("Quiet");
  await send(201, "PUT", client(), quiet, mark);
  const bo = await signInAs("user_bo", "Bo", "bo@example.org");
  const feed = await a.changes();
  const { participant } = await send(200, "POST", claimPath, { ...quiet, ...bo });
  expect(await person(participant.participantId)).toMatchObject({
    tokenHash: null,
    accountUserId: "user_bo",
    accountEmail: "bo@example.org",
    seq: null,
  });
  expect(await a.changes()).toEqual(feed);
  await deliver({ ...a.link, ...bo });
  expect((await a.changes(feed.cursor)).changes).toMatchObject([
    {
      type: "participant",
      seq: feed.cursor + 1,
      participant: { ...participant, email: "bo@example.org" },
    },
    {
      type: "comment",
      seq: feed.cursor + 2,
      comment: { participantId: participant.participantId },
    },
  ]);
});

type Entry = {
  type: string;
  seq: number;
  comment: { commentId: string; participantId: string; body: string; deleted: boolean };
};
type Listed = { commentId: string; clientId: string; body: string; pending: boolean };

it("moves a guest's comments to the participant the account already has and removes the guest", async () => {
  const a = await create();
  await a.upload();
  const ada = await signInAs("user_ada", "Ada Lovelace", "ada@example.org");
  const here = { ...a.link, ...ada };
  // The phone commented signed in and sent. Sequence 1 and 2.
  const own = await send(201, "POST", participants, here, { displayName: "Ada" });
  const shared = client();
  await send(201, "PUT", shared, here, { ...mark, body: "From the phone" });
  await deliver(here);
  const [mine] = (await send(200, "GET", comments, here)).comments;
  // The laptop commented as a guest, under a client id the phone also used, and sent three
  // comments. Sequence 3 to 6.
  const guest = await a.join("Laptop guest");
  const [second, removed, draft, discarded] = [client(), client(), client(), client()];
  const first = await send(201, "PUT", shared, guest, { ...mark, body: "First" });
  const tombstone = await send(201, "PUT", removed, guest, { ...mark, body: "Removed" });
  await send(201, "PUT", second, guest, { ...mark, page: 1, body: "Second" });
  const { sentAt } = await deliver(guest);
  // Since then: one deleted, one reworded, one new, and one written and deleted again.
  await send(204, "DELETE", removed, guest);
  await send(200, "PUT", shared, guest, { ...mark, body: "First, edited" });
  const unsentOne = await send(201, "PUT", draft, guest, { ...mark, body: "Draft" });
  const never = await send(201, "PUT", discarded, guest, { ...mark, body: "Never mind" });
  await send(204, "DELETE", discarded, guest);
  const guestList = await send(200, "GET", comments, guest);
  const guestId = guestList.participant.participantId;
  const before = await a.changes();
  expect(before.cursor).toBe(6);
  const ownBefore = await person(own.participantId);

  // Signing in on the laptop: the account's participant answers, under its own name.
  expect(await send(200, "POST", claimPath, { ...guest, ...ada })).toEqual({ participant: own });

  // The author gets again what they had of the guest, as it was sent, under the account's
  // participant: new sequence numbers in the order of the old ones. Nothing the guest had not
  // sent is in it.
  const had: Entry[] = before.changes.filter(
    (change: Entry) => change.type === "comment" && change.comment.participantId === guestId,
  );
  expect(had.map((change) => change.comment.body).sort()).toEqual(["First", "Removed", "Second"]);
  const seen = { ...own, email: "ada@example.org" };
  expect(await a.changes(6)).toEqual({
    changes: had.map((change, i) => ({
      ...change,
      seq: 7 + i,
      comment: { ...change.comment, participantId: own.participantId },
    })),
    participants: [seen],
    cursor: 9,
    more: false,
  });
  // The guest is gone from the feed and the list; the account's participant did not change.
  const feed = await a.changes();
  expect(feed.changes.map((change: Entry) => [change.type, change.seq])).toEqual([
    ["participant", 1],
    ["comment", 2],
    ["comment", 7],
    ["comment", 8],
    ["comment", 9],
  ]);
  for (const hidden of [guestId, "First, edited", "Draft", "Never mind", never.commentId])
    expect(JSON.stringify(feed)).not.toContain(hidden);
  expect(await people()).toEqual([ownBefore]);
  expect((await a.seen()).participants).toEqual([{ ...seen, commentCount: 4 }]);

  // Nothing is dropped, and what was not sent is still not sent. The moved comment whose client
  // id was taken has a new one.
  const list = await send(200, "GET", comments, here);
  expect(list.participant).toEqual(own);
  expect(list.unsentDeletions).toBe(1);
  expect(list.comments).toHaveLength(4);
  expect(list.comments).toContainEqual(mine);
  const edited = guestList.comments.find((c: Listed) => c.commentId === first.commentId);
  expect(edited).toMatchObject({ body: "First, edited", sentAt, pending: true });
  for (const comment of guestList.comments)
    if (comment !== edited) expect(list.comments).toContainEqual(comment);
  const moved = list.comments.find((c: Listed) => c.commentId === first.commentId);
  expect(moved).toEqual({ ...edited, clientId: expect.any(String) });
  expect(moved.clientId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(moved.clientId).not.toBe(mine.clientId);

  // One send from the account delivers what the guest left unsent: the new wording, the deletion
  // and the new comment.
  expect(await deliver(here)).toMatchObject({ changes: 3 });
  const delivered: Entry[] = (await a.changes(9)).changes;
  expect(delivered.map((change) => change.seq)).toEqual([10, 11, 12]);
  expect(
    delivered.map(({ comment }) => [comment.commentId, comment.body, comment.deleted]).sort(),
  ).toEqual(
    [
      [first.commentId, "First, edited", false],
      [tombstone.commentId, "", true],
      [unsentOne.commentId, "Draft", false],
    ].sort(),
  );
  expect(JSON.stringify(await a.changes())).not.toContain(never.commentId);
  expect((await a.seen()).participants).toEqual([{ ...seen, commentCount: 4 }]);

  // Each client id names one comment: the phone's under the shared one, the moved under its new one.
  expect((await send(200, "PUT", shared, here, { ...mark, body: "Phone, edited" })).commentId).toBe(
    mine.commentId,
  );
  expect(
    (await send(200, "PUT", comments + "/" + moved.clientId, here, { ...mark, body: "Laptop" }))
      .commentId,
  ).toBe(first.commentId);
  // A deleted comment's client id stays taken.
  for (const path of [removed, discarded])
    expect((await send(409, "PUT", path, here, mark)).code).toBe("deleted");

  // The guest's token is spent, and claiming again changes nothing.
  await send(404, "GET", comments, guest);
  await send(404, "PUT", second, guest, mark);
  await send(404, "POST", sendPath, guest);
  const after = (await a.changes()).cursor;
  expect(after).toBe(12);
  for (const headers of [{ ...guest, ...ada }, here])
    expect(await send(200, "POST", claimPath, headers)).toEqual({ participant: own });
  expect((await a.changes()).cursor).toBe(after);

  // A guest who never sent is removed and their comment moves, and the author hears nothing of it.
  const silent = await a.join("Silent");
  await send(201, "PUT", client(), silent, { ...mark, body: "Silent's" });
  expect(await send(200, "POST", claimPath, { ...silent, ...ada })).toEqual({ participant: own });
  expect(await people()).toHaveLength(1);
  expect((await a.changes()).cursor).toBe(after);
  expect((await db.select().from(relayShares))[0]!.nextSeq).toBe(after);
  expect((await send(200, "GET", comments, here)).comments).toContainEqual(
    expect.objectContaining({ body: "Silent's", ...unsent }),
  );
});

it("shows the author a guest who signed in, and nothing of what the account wrote elsewhere without sending", async () => {
  // A guest the author has, as sequence 1 with a comment as 2, signs in. `elsewhere` says whether
  // the account had joined the share on another device before, signed in, and written there
  // without sending. Nothing the author can read may tell the two apart.
  const run = async (elsewhere: boolean) => {
    const a = await create(elsewhere ? "owner" : "other");
    await a.upload();
    const ada = await signInAs(elsewhere ? "user_ada" : "user_eve", "Ada", "ada@example.org");
    const here = { ...a.link, ...ada };
    const [shared, removed] = [client(), client()];
    if (elsewhere) {
      await send(201, "POST", participants, here, { displayName: "Ada" });
      // One of them under a client id the guest uses too, and one deleted again.
      await send(201, "PUT", shared, here, { ...mark, body: "Elsewhere, same client id" });
      await send(201, "PUT", client(), here, { ...mark, page: 1, body: "Elsewhere" });
      await send(201, "PUT", removed, here, { ...mark, body: "Elsewhere, removed" });
      await send(204, "DELETE", removed, here);
    }
    const guest = await a.join("Guest");
    const sent = await send(201, "PUT", shared, guest, { ...mark, body: "Sent" });
    const { sentAt } = await deliver(guest);
    await send(201, "PUT", client(), guest, { ...mark, body: "Not sent" });
    const guestId: string = (await send(200, "GET", comments, guest)).participant.participantId;
    const claimed = await send(200, "POST", claimPath, { ...guest, ...ada });
    // Everything the author can ask for, with this share's ids and its one time named.
    const named = (answer: unknown) =>
      JSON.parse(
        JSON.stringify(answer)
          .replaceAll(guestId, "the guest")
          .replaceAll(sent.commentId, "the sent comment")
          .replaceAll(sentAt, "the send"),
      );
    const author = async () =>
      named({
        feed: await a.changes(),
        reviewers: (await a.seen()).participants,
        counter: (await db.select().from(relayShares).where(eq(relayShares.id, a.shareId)))[0]!
          .nextSeq,
      });
    return { a, here, guest, guestId, shared, removed, sent, claimed: named(claimed), author };
  };
  const [plain, merged] = [await run(false), await run(true)];
  const who = { participantId: "the guest", displayName: "Guest" };
  const seen = { ...who, email: "ada@example.org" };
  const afterClaim = await plain.author();
  // The guest keeps its id and name and gets the address: one number, for the participant.
  expect(afterClaim).toEqual({
    feed: {
      changes: [
        {
          type: "comment",
          seq: 2,
          comment: {
            ...markOnly,
            body: "Sent",
            commentId: "the sent comment",
            participantId: "the guest",
            version: 1,
            sentAt: "the send",
            deleted: false,
          },
        },
        { type: "participant", seq: 3, participant: seen },
      ],
      participants: [seen],
      cursor: 3,
      more: false,
    },
    reviewers: [{ ...seen, commentCount: 1 }],
    counter: 3,
  });
  expect(await merged.author()).toEqual(afterClaim);
  for (const { claimed } of [plain, merged]) expect(claimed).toEqual({ participant: who });

  // The account is the guest's participant now, on every device, and the one it had is gone.
  const { a, here, guest, guestId, shared, removed, sent } = merged;
  const rows = (await people()).filter((row) => row.shareId === a.shareId);
  expect(rows).toMatchObject([{ id: guestId, tokenHash: null, accountUserId: "user_ada", seq: 3 }]);
  await send(404, "GET", comments, guest);
  // It has every comment of both, sent or not as they were, each under a client id of its own:
  // the guest's keeps the one both used, and the other got a new one.
  const list = await send(200, "GET", comments, here);
  expect(list).toMatchObject({ participant: { participantId: guestId, displayName: "Guest" } });
  expect(list.unsentDeletions).toBe(0);
  expect(list.comments.map((c: Listed) => [c.body, c.pending]).sort()).toEqual([
    ["Elsewhere, same client id", true],
    ["Elsewhere", true],
    ["Not sent", true],
    ["Sent", false],
  ]);
  const clientIds: string[] = list.comments.map((c: Listed) => c.clientId);
  expect(new Set(clientIds).size).toBe(4);
  const moved = list.comments.find((c: Listed) => c.body === "Elsewhere, same client id");
  expect(moved.clientId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect((await send(200, "PUT", shared, here, { ...mark, body: "Sent" })).commentId).toBe(
    sent.commentId,
  );
  // The comment deleted elsewhere came along, so its client id stays taken.
  expect((await send(409, "PUT", removed, here, mark)).code).toBe("deleted");
  expect(await db.select().from(relayShareComments).where(eq(relayShareComments.shareId, a.shareId)))
    .toHaveLength(5);

  // Claiming again changes nothing, and neither run has told the author more since.
  for (const headers of [{ ...guest, ...here }, here])
    expect(await send(200, "POST", claimPath, headers)).toMatchObject({
      participant: { participantId: guestId },
    });
  expect(await merged.author()).toEqual(afterClaim);
  // What was not sent goes with the account's next send, under the participant the author has.
  expect(await deliver(plain.here)).toMatchObject({ changes: 1 });
  expect(await deliver(here)).toMatchObject({ changes: 3 });
  const delivered: Entry[] = (await a.changes(3)).changes;
  expect(delivered.map((change) => [change.seq, change.comment.participantId])).toEqual([
    [4, guestId],
    [5, guestId],
    [6, guestId],
  ]);
  expect((await a.seen()).participants).toMatchObject([{ participantId: guestId, commentCount: 4 }]);
});

it("keeps the account's participant when its two become one, unless the author has only the guest", async () => {
  const a = await create();
  await a.upload();
  const ada = await signInAs("user_ada", "Ada Lovelace", "ada@example.org");
  const here = { ...a.link, ...ada };
  const counter = async () => (await db.select().from(relayShares))[0]!.nextSeq;

  // Neither has sent. The account's participant has written, and so has a guest.
  const one = await send(201, "POST", participants, here, { displayName: "Ada" });
  const adaId = one.participantId;
  await send(201, "PUT", client(), here, { ...mark, body: "Unsent, signed in" });
  const quiet = await a.join("Quiet");
  await send(201, "PUT", client(), quiet, { ...mark, body: "Unsent, as a guest" });
  // The account's participant stays, with the comments of both, and the author hears nothing.
  expect(await send(200, "POST", claimPath, { ...quiet, ...ada })).toEqual({ participant: one });
  expect(await a.changes()).toEqual(nothing);
  expect((await a.seen()).participants).toEqual([]);
  expect(await counter()).toBe(0);
  expect(await people()).toMatchObject([
    { id: adaId, seq: null, tokenHash: null, accountUserId: "user_ada", displayName: "Ada" },
  ]);
  await send(404, "GET", comments, quiet);
  const both = await send(200, "GET", comments, here);
  expect(both.participant).toEqual(one);
  expect(both.comments.map((c: Listed) => [c.body, c.pending]).sort()).toEqual([
    ["Unsent, as a guest", true],
    ["Unsent, signed in", true],
  ]);
  // The author meets one reviewer, with the address, at the first send.
  expect(await deliver(here)).toMatchObject({ changes: 2 });
  const seen = { ...one, email: "ada@example.org" };
  const feed = await a.changes();
  expect(feed).toMatchObject({
    changes: [
      { type: "participant", seq: 1, participant: seen },
      { type: "comment", seq: 2, comment: { participantId: adaId } },
      { type: "comment", seq: 3, comment: { participantId: adaId } },
    ],
    participants: [seen],
    cursor: 3,
  });

  // Now the author has the account's participant. A guest who has not sent moves to it without
  // a trace: the author's answers are the same, to the last number.
  const [reviewers, rows] = [(await a.seen()).participants, await people()];
  const silent = await a.join("Silent");
  await send(201, "PUT", client(), silent, { ...mark, body: "Silent's" });
  expect(await send(200, "POST", claimPath, { ...silent, ...ada })).toEqual({ participant: one });
  expect(await a.changes()).toEqual(feed);
  expect((await a.seen()).participants).toEqual(reviewers);
  expect(await counter()).toBe(3);
  expect(await people()).toEqual(rows);
  expect((await send(200, "GET", comments, here)).comments).toContainEqual(
    expect.objectContaining({ body: "Silent's", ...unsent }),
  );
  await send(404, "GET", comments, silent);
});

it("moves many comments in the same statements, up to the comment limit and not past it", async () => {
  // Every third comment was never sent. The others have their place in the feed.
  const sentOf = (i: number) => i % 3 !== 0;
  const sentUpTo = (i: number) => i - Math.floor(i / 3);
  // A guest with `size` comments and an account's participant with `held`, under client ids the
  // guest's first ones use too. The author has both reviewers.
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
    await db.execute(sql`update relay_share_participants
      set seq = case when id = ${guestId} then 998 else 999 end where share_id = ${a.shareId}`);
    const insert = (prefix: string, participantId: string, count: number) =>
      db.execute(sql`insert into relay_share_comments
        (id,share_id,participant_id,client_id,version,page,rect,rects,quote,body,
          seq,sent_body,sent_at,deleted_at)
        select ${prefix}||i, ${a.shareId}, ${participantId},
          ('00000000-0000-4000-8000-'||lpad(i::text, 12, '0'))::uuid, 1, 0, '[0,0,1,1]', '[]', '',
          i::text,
          case when i % 3 <> 0 then 1000 + i end,
          case when i % 3 <> 0 then i::text end,
          case when i % 3 <> 0 then now() end,
          case when i % 7 = 0 then now() end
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
    // The sent ones follow the share's counter in the order they had (their text is their old
    // place), and the others still have no number.
    expect(merged.moved).toHaveLength(size);
    expect(
      merged.moved.every(
        (row) =>
          row.seq === (sentOf(Number(row.body)) ? 5000 + sentUpTo(Number(row.body)) : null),
      ),
    ).toBe(true);
    expect(merged.moved.filter((row) => row.deletedAt).length).toBe(Math.floor(size / 7));
    expect((await merged.a.changes(5000 + sentUpTo(size) - 1)).cursor).toBe(5000 + sentUpTo(size));
    const [share] = await db
      .select()
      .from(relayShares)
      .where(eq(relayShares.id, merged.a.shareId));
    expect(share!.nextSeq).toBe(5000 + sentUpTo(size));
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
  expect(
    over.rows.every(
      (row) => row.seq === (sentOf(Number(row.body)) ? 1000 + Number(row.body) : null),
    ),
  ).toBe(true);
  expect((await over.a.changes(4999)).cursor).toBe(4999);
  expect((await send(200, "GET", comments, over.guest)).participant.participantId).toBe(
    over.guestId,
  );
  expect((await send(200, "GET", comments, over.here)).participant.participantId).toBe(
    over.own.participantId,
  );
});

it("stores where earlier comments sit in a newer version, for the reviewers who made them", async () => {
  const a = await create();
  const third = "%PDF-1.5 third";
  await a.upload();
  const who = await a.join();
  const bo = await a.join("Bo");
  const c1 = await send(201, "PUT", client(), who, mark);
  const c2 = await send(201, "PUT", client(), who, { ...mark, page: 1 });
  const theirs = await send(201, "PUT", client(), bo, mark);
  await deliver(who);
  // The second version has three pages, the third two.
  await a.upload(other, 200, { "X-Pdf-Pages": "3" }, 2);
  const spot = [0.1, 0.1, 0.2, 0.2];
  const at = (comment: { commentId: string }, patch: object = {}) => ({
    commentId: comment.commentId,
    page: 2,
    rect: spot,
    rects: [spot],
    ...patch,
  });
  const placed = async (reviewer: Headers) =>
    Object.fromEntries(
      (await send(200, "GET", comments, reviewer)).comments.map(
        (c: { commentId: string; placements: unknown }) => [c.commentId, c.placements],
      ),
    );
  expect(await placed(who)).toEqual({ [c1.commentId]: [], [c2.commentId]: [] });

  // The author's Papilot says where it found them: a comment the author has, and one it does
  // not have, answered alike.
  const authorHas = async () => JSON.stringify([(await a.seen()).participants, await a.changes()]);
  const authorBefore = await authorHas();
  await a.place(2, [at(c1), at(theirs, { page: 0, rects: [] })]);
  const on2 = { version: 2, page: 2, rect: spot, rects: [spot] };
  expect(await placed(who)).toEqual({ [c1.commentId]: [on2], [c2.commentId]: [] });
  expect(await placed(bo)).toEqual({
    [theirs.commentId]: [{ version: 2, page: 0, rect: spot, rects: [] }],
  });
  // A place given again replaces the one stored, and an empty list changes nothing.
  await a.place(2, [at(c1, { page: 1, rects: [] })]);
  await a.place(2, []);
  const moved = { version: 2, page: 1, rect: spot, rects: [] };
  expect(await placed(who)).toEqual({ [c1.commentId]: [moved], [c2.commentId]: [] });
  expect(await db.select().from(relaySharePlacements)).toHaveLength(2);

  // Each later version has places of its own, listed in the order of the versions. A comment
  // made on the second version has a place in the third and none in its own.
  const c3 = await send(201, "PUT", client(), who, { ...mark, version: 2, page: 2 });
  await a.upload(third, 200, {}, 3);
  await a.place(3, [at(c1, { page: 0 }), at(c3, { page: 1 })]);
  expect(await placed(who)).toEqual({
    [c1.commentId]: [moved, { ...on2, version: 3, page: 0 }],
    [c2.commentId]: [],
    [c3.commentId]: [{ ...on2, version: 3, page: 1 }],
  });
  // A place is the service's note for the reviewer: it changes nothing else of the comment,
  // nothing that is waiting to be sent, and nothing the author reads.
  const listed = new Map<string, object>(
    (await send(200, "GET", comments, who)).comments.map((c: Listed) => [c.commentId, c]),
  );
  const sent = { sentAt: expect.any(String), pending: false };
  expect(listed.get(c1.commentId)).toEqual({ ...c1, ...sent, placements: expect.any(Array) });
  expect(listed.get(c2.commentId)).toEqual({ ...c2, ...sent });
  expect(listed.get(c3.commentId)).toEqual({ ...c3, placements: expect.any(Array) });
  expect(await authorHas()).toBe(authorBefore);
  // A deleted comment takes a place like any other: the answer says nothing about the reviewer.
  await send(204, "DELETE", comments + "/" + c2.clientId, who);
  await a.place(3, [at(c2, { page: 0 })]);
});

it("refuses a placement that names no version, page or comment of the share, and takes all of a request or none", async () => {
  const a = await create();
  const b = await create("other");
  await a.upload();
  await b.upload(other);
  const who = await a.join();
  const c1 = await send(201, "PUT", client(), who, mark);
  const c2 = await send(201, "PUT", client(), who, mark);
  const elsewhere = await send(201, "PUT", client(), await b.join(), mark);
  await a.upload(other, 200, { "X-Pdf-Pages": "3" }, 2);
  const made2 = await send(201, "PUT", client(), who, { ...mark, version: 2 });
  await a.upload("%PDF-1.5 third", 200, {}, 3);
  const at = (comment: { commentId: string }, patch: object = {}) => ({
    commentId: comment.commentId,
    page: 0,
    rect: mark.rect,
    rects: [],
    ...patch,
  });
  for (const [version, placements] of [
    // A version the share does not have.
    [4, [at(c1)]],
    [0, [at(c1)]],
    [2 ** 31, [at(c1)]],
    // A page the version does not have: the second has three, the third two.
    [2, [at(c1, { page: 3 })]],
    [3, [at(c1, { page: 2 })]],
    [2, [at(c1, { page: -1 })]],
    [2, [at(c1, { page: 0.5 })]],
    [2, [at(c1, { rect: [0, 0, 2, 1] })]],
    [2, [at(c1, { rect: [0, 0, 1] })]],
    [2, [at(c1, { rects: [[0.5, 0, 0.4, 1]] })]],
    // A comment named twice, one nobody made, another share's, and one made on that version.
    [2, [at(c1), at(c1, { page: 1 })]],
    [2, [at({ commentId: "cmt_" + "a".repeat(20) })]],
    [2, [at(elsewhere)]],
    [1, [at(c1)]],
    [2, [at(made2)]],
    // One bad place refuses the others with it.
    [2, [at(c1), at(c2, { page: 9 })]],
    [2, [at(c1), at(elsewhere)]],
    [2, [at(c1, { extra: true })]],
    [2, [{ commentId: c1.commentId }]],
  ] as const)
    expect((await a.place(version, [...placements], 400)).code).toBe("invalid_request");
  const path = (version: number | string) => a.path + "/versions/" + version + "/placements";
  for (const body of [{}, { placements: {} }, { placements: null }, "bad json", "null", "[]"])
    expect((await send(400, "PUT", path(2), a.author, body)).code).toBe("invalid_request");
  // Only whole numbers name a version, and only PUT places anything.
  for (const version of ["x", "-1", "1.5", ""]) await send(404, "PUT", path(version), a.author, {});
  for (const method of ["GET", "POST", "DELETE", "PATCH"])
    await send(404, method, path(2), a.author);
  expect(await db.select().from(relaySharePlacements)).toEqual([]);

  // A request holds at most a hundred places, each with at most the rects a comment may have.
  // That is more than other JSON bodies may hold, and it has a limit of its own.
  await db.execute(sql`insert into relay_share_comments
    (id,share_id,participant_id,client_id,version,page,rect,rects,quote,body)
    select 'c'||i, share_id,id,gen_random_uuid(),1,0,'[0,0,1,1]','[]','','a'
    from relay_share_participants cross join generate_series(1,101) i
    where share_id = ${a.shareId}`);
  const precise = [0.123456789, 0.123456789, 0.987654321, 0.987654321];
  const full = (n: number, rects: number = limits.rectsPerComment) =>
    Array.from({ length: n }, (_, i) =>
      at({ commentId: "c" + (i + 1) }, { rects: Array(rects).fill(precise) }),
    );
  const most = full(limits.placementsPerRequest);
  expect(JSON.stringify({ placements: most }).length).toBeGreaterThan(limits.jsonBodyBytes);
  await a.place(2, most);
  expect(await db.select().from(relaySharePlacements)).toHaveLength(limits.placementsPerRequest);
  expect((await a.place(3, full(limits.placementsPerRequest + 1, 0), 413)).code).toBe("too_large");
  expect((await a.place(3, full(1, limits.rectsPerComment + 1), 413)).code).toBe("too_large");
  const padded = JSON.stringify({ placements: [at(c1)] }).padEnd(1024 * 1024);
  await send(204, "PUT", path(3), a.author, padded);
  expect((await send(413, "PUT", path(3), a.author, padded + " ")).code).toBe("too_large");
  expect(
    (await db.select().from(relaySharePlacements)).filter((row) => row.version === 3),
  ).toMatchObject([{ commentId: c1.commentId }]);

  // A place goes with its comment: to the account that takes the guest over, and away with the share.
  const ada = await signInAs("user_ada");
  await send(200, "POST", claimPath, { ...who, ...ada });
  expect(
    (await send(200, "GET", comments, { ...a.link, ...ada })).comments.find(
      (c: Listed) => c.commentId === c1.commentId,
    ).placements,
  ).toEqual([{ version: 3, page: 0, rect: mark.rect, rects: [] }]);
  await Effect.runPromise(transaction((tx) => deleteAccountShares(tx, "owner")));
  expect(await db.select().from(relaySharePlacements)).toEqual([]);
});

// Every value of a JSON answer with its path, an array's items under `[]`.
const leaves = (value: unknown, at = ""): [string, unknown][] =>
  Array.isArray(value)
    ? value.flatMap((item) => leaves(item, at + "[]"))
    : value !== null && typeof value === "object"
      ? Object.entries(value).flatMap(([key, item]) => leaves(item, at ? at + "." + key : key))
      : [[at, value]];
const keys = (answer: unknown) => [...new Set(leaves(answer).map(([path]) => path))].sort();
// The headers of an author answer: the fixed ones every API answer has.
const authorHeaders = [
  "cache-control",
  "content-type",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "referrer-policy",
  "x-content-type-options",
];

it("names reviewers by their random ids, in the author's list and in the feed, whoever joined first", async () => {
  const a = await create();
  await a.upload();
  for (const name of ["First", "Second", "Third"]) {
    const who = await a.join(name);
    await send(201, "PUT", client(), who, mark);
    await deliver(who);
  }
  // Whatever their ids are, they joined in the opposite order.
  const ids = (await db.select().from(relayShareParticipants)).map((row) => row.id).sort();
  for (const [at, id] of ids.entries())
    await db
      .update(relayShareParticipants)
      .set({ createdAt: new Date(Date.UTC(2020, 0, ids.length - at)) })
      .where(eq(relayShareParticipants.id, id));
  const named = (list: { participantId: string }[]) => list.map((who) => who.participantId);
  expect(named((await a.seen()).participants)).toEqual(ids);
  // The feed names the reviewers of a page's comments the same way.
  expect(named((await a.changes()).participants)).toEqual(ids);
});

it("gives the author no time of a reviewer's and no sign of unsent work, in any answer", async () => {
  const a = await create();
  const uploaded = await a.upload();
  const ada = await signInAs("user_ada", "Ada Lovelace", "ada@example.org");
  const here = { ...a.link, ...ada };
  await send(201, "POST", participants, here, { displayName: "Ada" });
  const guest = await a.join("Guest");
  const [kept, taken, reworded] = [client(), client(), client()];
  const first = await send(201, "PUT", kept, here, mark);
  await send(201, "PUT", taken, guest, { ...mark, kind: "point", page: 1 });
  await send(201, "PUT", reworded, guest, mark);
  await send(201, "PUT", client(), guest, { ...mark, body: "Left as it was sent" });
  // Every kind of entry the author gets: reviewers with and without an address, comments, a new
  // wording, a deletion and a rename.
  const sends = [await deliver(here), await deliver(guest)];
  await send(204, "DELETE", taken, guest);
  await send(200, "PUT", reworded, guest, { ...mark, body: "Reworded" });
  sends.push(await deliver(guest));
  await send(200, "PATCH", me, guest, { displayName: "Guest, renamed" });
  const again = [await a.upload(other, 200, {}, 2), await a.upload(other, 200, {}, 2)];

  // What reviewers do without sending: join, write on either version, reword, delete, rename,
  // sign in, read. The author's answers are the same to the byte, and no number is taken.
  const author = async () =>
    JSON.stringify([await a.seen(), await a.changes(), await a.changes(2, 2), await a.changes(99)]);
  const counter = async () => (await db.select().from(relayShares))[0]!.nextSeq;
  const [before, taken0] = [await author(), await counter()];
  const lurker = await a.join("Lurker");
  const draft = client();
  await send(201, "PUT", draft, lurker, { ...mark, version: 2 });
  await send(200, "PUT", draft, lurker, { ...mark, body: "Again" });
  await send(201, "PUT", client(), lurker, mark);
  await send(200, "PATCH", me, lurker, { displayName: "Lurker, renamed" });
  await send(204, "DELETE", draft, lurker);
  await send(200, "PUT", kept, here, { ...mark, body: "Edited after it was sent" });
  await send(204, "DELETE", reworded, guest);
  await send(201, "PUT", client(), guest, { ...mark, version: 2 });
  const bo = await signInAs("user_bo", "Bo", "bo@example.org");
  await send(200, "POST", claimPath, { ...lurker, ...bo });
  for (const reader of [here, guest, { ...a.link, ...bo }]) {
    await send(200, "GET", comments, reader);
    await send(200, "GET", view, reader);
    await send(200, "GET", file, reader);
  }
  expect(await author()).toBe(before);
  expect(await counter()).toBe(taken0);

  // Every time a reviewer left behind, moved to years no answer may name.
  await db.execute(sql`update relay_share_participants set created_at = '2001-01-01T00:00:00Z'`);
  await db.execute(sql`update relay_share_comments set created_at = '2002-02-02T00:00:00Z',
    updated_at = '2003-03-03T00:00:00Z',
    deleted_at = case when deleted_at is not null then '2004-04-04T00:00:00Z'::timestamptz end`);
  await db.execute(sql`update relay_share_sessions set created_at = '2005-05-05T00:00:00Z'`);
  const place = { commentId: first.commentId, page: 0, rect: mark.rect, rects: [] };
  // Everything the author API answers, while the share is live and after it ended.
  const answers = {
    upload: uploaded,
    version: again[0],
    repeated: again[1],
    view: await a.seen(),
    feed: await a.changes(),
    page: await a.changes(2, 2),
    end: await a.changes(99),
    placed: await a.place(2, [place]),
    revoked: await send(204, "POST", a.path + "/revoke", a.author),
    after: await a.seen(),
    feedAfter: await a.changes(),
  };
  expect([answers.placed, answers.revoked]).toEqual([null, null]);
  const text = JSON.stringify(answers);
  for (const year of ["2001", "2002", "2003", "2004", "2005"]) expect(text).not.toContain(year + "-");
  for (const unsentText of ["Again", "Edited after it was sent", "Lurker"])
    expect(text).not.toContain(unsentText);

  // The answers have these fields and no others, so one added later has to be allowed here.
  const under = (prefix: string, names: string[]) => names.map((name) => prefix + name);
  const version = ["createdAt", "pdf.byteSize", "pdf.pageCount", "pdf.sha256", "version"];
  const reviewer = ["displayName", "email", "participantId"];
  const viewKeys = [
    ...["authorName", "createdAt", "expiresAt", "shareId", "status", "title"],
    ...under("versions[].", version),
    ...under("participants[].", [...reviewer, "commentCount"]),
  ].sort();
  const feedKeys = [
    ...["cursor", "more", "changes[].seq", "changes[].type"],
    ...under("changes[].participant.", reviewer),
    ...under("changes[].comment.", [
      ...["body", "commentId", "deleted", "kind", "page", "participantId"],
      ...["quote", "rect[]", "rects[][]", "sentAt", "version"],
    ]),
    ...under("participants[].", reviewer),
  ].sort();
  for (const answer of [answers.upload, answers.version, answers.repeated])
    expect(keys(answer)).toEqual(version);
  for (const answer of [answers.view, answers.after]) expect(keys(answer)).toEqual(viewKeys);
  for (const answer of [answers.feed, answers.feedAfter]) expect(keys(answer)).toEqual(feedKeys);
  for (const answer of [answers.page, answers.end])
    expect(feedKeys).toEqual(expect.arrayContaining(keys(answer)));

  // The only times in them are the share's own, each version's, and the time of a send, which is
  // the one the reviewer who sent was given. No number is large enough to be a time.
  const times = leaves(answers).filter(
    ([, value]) => typeof value === "string" && /\d\d:\d\d|\d{4}-\d\d/.test(value),
  );
  expect(new Set(times.map(([path]) => path.replace(/^\w+\./, "")))).toEqual(
    new Set(["createdAt", "expiresAt", "versions[].createdAt", "changes[].comment.sentAt"]),
  );
  expect(
    new Set(times.filter(([path]) => path.endsWith(".sentAt")).map(([, value]) => value)),
  ).toEqual(new Set(sends.map((sent) => sent.sentAt)));
  expect(
    leaves(answers).filter(([, value]) => typeof value === "number" && value > 1e6),
  ).toEqual([]);
  // Nor do the headers date anything.
  for (const path of [a.path, a.path + "/changes"]) {
    const response = await Effect.runPromise(
      handle(service, new Request(origin + path, { headers: a.author })),
    );
    expect([...response.headers.keys()].sort()).toEqual(authorHeaders);
  }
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
  // She sent her comments on the first paper, and so did Bo. The guest there sent nothing.
  const onA = await join(a, ada, "Ada");
  const path = client();
  await send(201, "PUT", path, { ...a.link, ...ada }, mark);
  await deliver({ ...a.link, ...ada });
  const guest = await a.join("Guest");
  await send(201, "PUT", client(), guest, mark);
  const boOnA = await join(a, bo, "Bo");
  await send(201, "PUT", client(), { ...a.link, ...bo }, mark);
  await deliver({ ...a.link, ...bo });
  // On the second paper she was a guest first, and has written without sending.
  const guestOnC = await c.join("Ada as guest");
  await send(201, "PUT", client(), guestOnC, mark);
  const { participant: onC } = await send(200, "POST", claimPath, { ...guestOnC, ...laptop });
  await join(own, ada, "Ada");
  const cursor = (await a.changes()).cursor;
  expect(cursor).toBe(4);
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
  expect((await a.changes()).cursor).toBe(cursor);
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

  // The author who has her sees her without an address on the next pull. The comments stay.
  expect(await a.changes(cursor)).toEqual({
    changes: [{ type: "participant", seq: cursor + 1, participant: { ...onA, email: null } }],
    participants: [],
    cursor: cursor + 1,
    more: false,
  });
  expect((await a.seen()).participants).toEqual(
    [
      { ...onA, email: null, commentCount: 1 },
      { ...boOnA, email: "bo@example.org", commentCount: 1 },
    ].sort(byId),
  );
  // The author who never had her still hears nothing: she had not sent, and takes no number.
  expect(await c.changes()).toEqual(nothing);
  expect((await c.seen()).participants).toEqual([]);
  expect(
    (await db.select().from(relayShares).where(eq(relayShares.id, c.shareId)))[0]!.nextSeq,
  ).toBe(0);
  expect((await person(onC.participantId)).seq).toBeNull();
  expect(await db.select().from(relayShareComments)).toEqual(
    written.filter((row) => row.shareId !== own.shareId),
  );
  // No account and no token: no one can change or send those comments any more.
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
  expect([(await a.changes()).cursor, (await c.changes()).cursor]).toEqual([cursor + 1, 0]);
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
