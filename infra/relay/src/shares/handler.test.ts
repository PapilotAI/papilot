import { createHash } from "node:crypto";
import { beforeAll, afterAll, beforeEach, expect, it } from "@effect/vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { SHARE_LIMITS as limits } from "../../../../src/share-contract.ts";
import { pgliteTransaction } from "../persistence/pglite.ts";
import { relayShareGc, relayShareParticipants, relayShares } from "../persistence/schema.ts";
import { accounts, deleteAccountShares } from "./accounts.ts";
import { day, Failure, matches } from "./core.ts";
import { collect } from "./objects.ts";
import { handle, type Service } from "./handler.ts";

const pg = new PGlite();
const db = drizzle({ client: pg });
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
const service: Service = {
  transaction,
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
  await db.execute(sql`truncate relay_shares, relay_share_gc cascade`);
  objects.clear();
  puts = 0;
  blocked = "";
  limited.length = 0;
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
    headers,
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
  const linkToken = share.linkUrl.slice((origin + "/s/#").length);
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

it("redirects viewer entry points and limits SPA fallback to extensionless GET and HEAD paths", async () => {
  for (const method of ["GET", "HEAD"]) {
    for (const path of ["/", "/s"]) {
      const response = await Effect.runPromise(
        handle(service, new Request(origin + path + "?old=1#secret", { method })),
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/s/");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.body).toBeNull();
    }
    for (const path of ["/s/", "/s/deep/link"]) {
      const response = await Effect.runPromise(
        handle(service, new Request(origin + path, { method })),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      if (method === "HEAD") expect(response.body).toBeNull();
      else expect(await response.text()).toBe("Viewer");
    }
    await send(404, method, "/s/assets/viewer-missing.js?v=1");
    await send(404, method, "/s/assets/missing%2Ecss");
    // Only the last segment decides, however long the path before it is.
    await send(200, method, "/s/v1.2/deep");
    await send(200, method, "/s/" + ".".repeat(200_000) + "/");
    await send(404, method, "/s/" + "%2e".repeat(60_000) + "/x.js");
    await send(404, method, "/api/unknown");
  }
  await send(404, "POST", "/s");
  await send(404, "POST", "/s/deep/link");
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
  await send(201, "PUT", client(), who, mark);
  const bo = await a.join("Bo");
  // Joining took sequence 1; the rename moved that participant row to 4.
  expect(await a.changes(0, 2)).toMatchObject({
    changes: [
      { type: "comment", seq: 2, comment: { participantId: name.participantId } },
      { type: "comment", seq: 3 },
    ],
    participants: [name],
    cursor: 3,
    more: true,
  });
  expect(await a.changes(3, 1)).toEqual({
    changes: [{ type: "participant", seq: 4, participant: name }],
    participants: [],
    cursor: 4,
    more: true,
  });
  expect(await a.changes(4, 1)).toMatchObject({
    changes: [{ type: "comment", seq: 5 }],
    participants: [name],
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
      { type: "participant", seq: 1, participant: { participantId, displayName: "Ada" } },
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
    participants: [{ participantId, displayName: "Ada" }],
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
    changes: [{ type: "participant", seq: cursor + 1, participant: joined }],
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
