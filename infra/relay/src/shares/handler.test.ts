import { createHash } from "node:crypto";
import { beforeAll, afterAll, beforeEach, expect, it } from "@effect/vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { SHARE_LIMITS as limits } from "../../../../src/share-contract.ts";
import { pgliteTransaction } from "../persistence/pglite.ts";
import { relayShares, relayShareGc, relayShareSnapshots } from "../persistence/schema.ts";
import { accounts, deleteAccountShares } from "./accounts.ts";
import { day, Failure, matches } from "./core.ts";
import { collect } from "./objects.ts";
import { handle, type Service } from "./handler.ts";

const pg = new PGlite();
const db = drizzle({ client: pg });
const transaction = pgliteTransaction(db);
const origin = "https://share.test";
const account = accounts(transaction, { shareOrigin: origin, shortOrigin: origin });
const pdf = "%PDF-1.7";
const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const objects = new Map<string, string>();
let duringPut: (() => Promise<void>) | undefined;
let rejectDelete = false;
let blocked = "";
const service: Service = {
  transaction,
  shareOrigin: origin,
  shortOrigin: origin,
  async allow(scope) {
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
      objects.set(key, content);
      await duringPut?.();
      return content.length;
    },
    async get(key, size) {
      const content = objects.get(key);
      return content ? new Response(content.slice(0, size)).body : null;
    },
    async delete(key) {
      if (rejectDelete) throw Error("busy");
      objects.delete(key);
    },
  },
};

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./migrations/postgres" });
}, 20000);
afterAll(() => pg.close());
beforeEach(async () => {
  await db.execute(sql`truncate relay_shares, relay_share_gc cascade`);
  objects.clear();
  blocked = "";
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
  if (path.startsWith("/api/"))
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  if (text.startsWith("%PDF")) {
    expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="paper.pdf"');
    return text;
  }
  if (text === "Viewer") {
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    return text;
  }
  return text ? JSON.parse(text) : null;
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
  const author = { authorization: "Bearer " + share.authorKey };
  const path = "/api/author/shares/" + share.shareId;
  const link = { "X-Share-Token": share.linkToken };
  const join = async () => {
    const who = await send(201, "POST", "/api/s/participants", link, { displayName: "Ada" });
    return { ...link, "X-Participant-Token": who.participantToken };
  };
  const reserve = (bytes = pdf, uploadId = crypto.randomUUID(), status = 201) =>
    send(status, "POST", path + "/snapshots", author, {
      uploadId,
      byteSize: bytes.length,
      pageCount: 2,
      sha256: sha(bytes),
    });
  const put = (id: string, bytes = pdf, expected = 200) =>
    send(
      expected,
      "PUT",
      path + "/snapshots/" + id + "/pdf",
      { ...author, "content-length": String(bytes.length) },
      bytes,
    );
  const publish = async () => (await put((await reserve()).snapshotId)).snapshotId as string;
  return { ...share, author, path, link, join, reserve, put, publish };
};
const mark = (snapshotId: string) => ({
  snapshotId,
  page: 0,
  rect: [0, 0, 1, 1],
  rects: [],
  kind: null,
  quote: "Text",
  body: "Expand",
});
const comments = "/api/s/comments";
const client = () => comments + "/" + crypto.randomUUID();
const participants = "/api/s/participants";
const view = "/api/s/share";
const runGc = (now?: Date) => Effect.runPromise(collect(transaction, service.objects, now));

it("logs safe SQL and object store failure categories without request or driver secrets", async () => {
  const share = await create();
  const reserved = await share.reserve();
  const messages: unknown[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Error") messages.push(message);
  });
  const sensitive = [share.linkToken, share.authorKey, "private-driver-message", pdf];
  const cause = new Error(sensitive.join(" "));
  const request = () =>
    new Request(
      origin + share.path + "/snapshots/" + reserved.snapshotId + "/pdf?token=" + share.linkToken,
      {
        method: "PUT",
        headers: { ...share.author, "content-length": String(pdf.length) },
        body: pdf,
      },
    );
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
    await send(404, method, "/api/unknown");
  }
  await send(404, "POST", "/s");
  await send(404, "POST", "/s/deep/link");
});

it("scopes bearer, link, participant and snapshot credentials, and rotates links", async () => {
  expect(matches("a".repeat(64), "a".repeat(64))).toBe(true);
  expect(matches("a".repeat(64), "a".repeat(63) + "b")).toBe(false);
  expect(matches("", "")).toBe(false);
  const a = await create();
  const b = await create("other");
  const user = await a.join();
  const outsider = await b.join();
  const mixed = { ...outsider, ...a.link };
  const onlyPerson = { "X-Participant-Token": user["X-Participant-Token"] };
  await send(404, "GET", a.path, b.author);
  await send(404, "PATCH", a.path, b.author, "bad json");
  await send(404, "PUT", client(), mixed, "bad json");
  await send(404, "GET", a.path, a.link);
  await send(404, "GET", view, a.author);
  await send(404, "POST", participants, onlyPerson, { displayName: "Ada" });
  for (const headers of [mixed, onlyPerson, a.link, a.author, {}]) {
    await send(404, "GET", comments, headers);
    await send(404, "PATCH", participants + "/me", headers, { displayName: "Jan" });
    await send(404, "PUT", client(), headers, {});
    await send(404, "DELETE", client(), headers);
  }
  expect((await send(200, "GET", view, a.link)).snapshot).toBeNull();
  const snapshot = await a.publish();
  const file = "/api/s/snapshots/" + snapshot + "/pdf";
  await send(404, "GET", file, b.link);
  await send(404, "GET", file);
  await send(404, "PUT", b.path + "/snapshots/" + snapshot + "/pdf", b.author, pdf);
  expect(await send(200, "GET", file, a.link)).toBe(pdf);
  await send(409, "PUT", client(), outsider, mark(snapshot));
  const path = client();
  const created = await send(201, "PUT", path, user, mark(snapshot));
  const second = await a.join();
  await send(404, "PUT", path, second, { baseRevision: 1, body: "Steal" });
  await send(404, "DELETE", path + "?revision=1", second);
  expect((await send(200, "GET", comments, second)).comments).toEqual([]);
  const rotation = await send(200, "POST", a.path + "/rotate-link", a.author);
  await send(404, "GET", view, a.link);
  const rotated = { ...user, "X-Share-Token": rotation.linkToken };
  expect((await send(200, "GET", comments, rotated)).comments).toEqual([created]);
  await send(200, "PATCH", a.path, a.author, { acceptingComments: false, authorName: null });
  await send(403, "POST", participants, rotated, { displayName: "B" });
  await send(403, "DELETE", path + "?revision=1", rotated);
  await send(200, "GET", comments, rotated);
  await send(200, "PATCH", a.path, a.author, { acceptingComments: true });
  for (blocked of ["ip", "participant"]) await send(429, "PUT", path, rotated, mark(snapshot));
  expect(JSON.stringify(await db.select().from(relayShares))).not.toContain(a.authorKey);
});

it("merges renames and edits into one window without advancing over referenced names", async () => {
  const a = await create();
  const snap = await a.publish();
  const who = await a.join();
  const first = client();
  const c1 = await send(201, "PUT", first, who, mark(snap));
  await send(201, "PUT", client(), who, mark(snap));
  const name = await send(200, "PATCH", participants + "/me", who, { displayName: "Grace" });
  await send(201, "PUT", client(), who, mark(snap));
  const changes = (after: number, limit: number) =>
    send(200, "GET", a.path + "/changes?after=" + after + "&limit=" + limit, a.author);
  expect(await changes(0, 2)).toMatchObject({
    changes: [
      { type: "comment", seq: 2 },
      { type: "comment", seq: 3 },
    ],
    participants: [name],
    cursor: 3,
    more: true,
  });
  expect(await changes(3, 1)).toEqual({
    changes: [{ type: "participant", seq: 4, participant: name }],
    participants: [],
    cursor: 4,
    more: true,
  });
  expect(await changes(4, 1)).toMatchObject({ changes: [{ seq: 5 }], cursor: 5, more: false });
  expect(await changes(5, 500)).toEqual({ changes: [], participants: [], cursor: 5, more: false });
  const firstPage = await send(200, "GET", comments + "?limit=1", who);
  expect(firstPage).toEqual({ comments: [c1], next: c1.commentId });
  expect(
    (await send(200, "GET", comments + "?after=" + c1.commentId + "&limit=2", who)).next,
  ).toBeNull();
  for (const n of [0, 501, 1.5]) {
    await send(400, "GET", comments + "?limit=" + n, who);
    await send(400, "GET", a.path + "/changes?limit=" + n, a.author);
  }
});

it("distinguishes create retries, conflicts, stale snapshots, edits and terminal deletes", async () => {
  const a = await create();
  const snap = await a.publish();
  const who = await a.join();
  const path = client();
  const input = mark(snap);
  const edit = { baseRevision: 1, body: "Edited" };
  await send(404, "PUT", path, who, edit);
  const current = await send(201, "PUT", path, who, input);
  expect(await send(200, "PUT", path, who, input)).toEqual(current);
  expect(await send(409, "PUT", path, who, { ...input, page: 1 })).toMatchObject({
    code: "revision_conflict",
    current,
  });
  await a.publish();
  expect((await send(409, "PUT", client(), who, input)).code).toBe("stale_snapshot");
  await send(200, "GET", "/api/s/snapshots/" + snap + "/pdf", a.link);
  await send(400, "PUT", path, who, { ...edit, page: 1 });
  const edited = await send(200, "PUT", path, who, edit);
  expect(edited).toMatchObject({ ...input, body: "Edited", revision: 2 });
  expect((await send(409, "PUT", path, who, edit)).current).toEqual(edited);
  expect((await send(409, "DELETE", path + "?revision=1", who)).current).toEqual(edited);
  await send(400, "DELETE", path, who);
  await send(204, "DELETE", path + "?revision=2", who);
  await send(204, "DELETE", path + "?revision=2", who);
  for (const body of [input, edit])
    expect((await send(409, "PUT", path, who, body)).code).toBe("deleted");
  expect((await send(200, "GET", comments, who)).comments).toEqual([]);
  expect((await send(200, "GET", a.path + "/changes", a.author)).changes).toMatchObject([
    { seq: 1 },
    { seq: 4, comment: { revision: 3, deletedAt: expect.any(String), body: "Edited" } },
  ]);
});

it("counts each reviewer's live comments for the author and the account", async () => {
  const a = await create();
  const other = await create();
  const snap = await a.publish();
  const ada = await a.join();
  const jan = await a.join();
  await a.join();
  const kept = client();
  const removed = client();
  await send(201, "PUT", kept, ada, mark(snap));
  await send(201, "PUT", client(), ada, mark(snap));
  await send(201, "PUT", removed, jan, mark(snap));
  await send(204, "DELETE", removed + "?revision=1", jan);
  await send(201, "PUT", client(), await other.join(), mark(await other.publish()));
  const counts = (await send(200, "GET", a.path, a.author)).participants.map(
    (p: { commentCount: number }) => p.commentCount,
  );
  expect(counts).toEqual([2, 0, 0]);
  const listed = await Effect.runPromise(account.list("owner"));
  expect(
    listed.shares.map(({ shareId, participantCount, commentCount }) => ({
      shareId,
      participantCount,
      commentCount,
    })),
  ).toEqual([
    { shareId: other.shareId, participantCount: 1, commentCount: 1 },
    { shareId: a.shareId, participantCount: 3, commentCount: 2 },
  ]);
  expect((await Effect.runPromise(account.list("nobody"))).shares).toEqual([]);
});

it("validates geometry, text, streamed JSON and all row quotas, counting tombstones", async () => {
  const a = await create();
  const snap = await a.publish();
  const who = await a.join();
  const input = mark(snap);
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
  ])
    await send(400, "PUT", client(), who, { ...input, ...patch });
  await send(
    400,
    "PUT",
    client(),
    who,
    JSON.stringify(input).replace("[0,0,1,1]", "[0,0,1e999,1]"),
  );
  for (const patch of [
    { rects: Array(65).fill(input.rect) },
    { body: "a".repeat(10001) },
    { quote: "b".repeat(4001) },
  ])
    await send(413, "PUT", client(), who, { ...input, ...patch });
  await send(413, "POST", participants, who, { displayName: "a".repeat(81) });
  const rename = JSON.stringify({ displayName: "a".repeat(80) }).padEnd(65536);
  await send(200, "PATCH", participants + "/me", who, rename);
  await send(413, "PATCH", participants + "/me", who, rename + " ");
  await send(413, "PATCH", participants + "/me", who, "界".repeat(22000));
  const path = client();
  await send(201, "PUT", path, who, {
    ...input,
    page: 1,
    kind: "delete",
    body: "",
    quote: "a".repeat(4000),
    rects: Array(64).fill(input.rect),
  });
  await send(413, "PUT", path, who, { body: "a".repeat(10001), baseRevision: 1 });
  await send(204, "DELETE", path + "?revision=1", who);
  await db.execute(sql`insert into relay_share_comments
    (id,share_id,participant_id,snapshot_id,client_id,page,rect,rects,quote,body,seq)
    select 'c'||i, share_id,id,${snap},gen_random_uuid(),0,'[0,0,1,1]','[]','','a',i
    from relay_share_participants cross join generate_series(1,1998) i`);
  await send(201, "PUT", client(), who, { ...input, body: "a".repeat(10000) });
  await send(429, "PUT", client(), who, input);
  await db.execute(sql`insert into relay_share_participants (id,share_id,token_hash,display_name,seq)
    select 'p'||i,${a.shareId},'hash'||i,'x',i from generate_series(1,198) i`);
  await a.join();
  await send(429, "POST", participants, a.link, { displayName: "new" });
  const uploadId = crypto.randomUUID();
  const metadata = { uploadId, byteSize: limits.pdfBytes, pageCount: 1, sha256: sha(pdf) };
  await send(413, "POST", a.path + "/snapshots", a.author, {
    ...metadata,
    byteSize: limits.pdfBytes + 1,
  });
  await send(400, "POST", a.path + "/snapshots", a.author, { ...metadata, pageCount: 0 });
  for (let version = 2; version < 20; version++) expect((await a.reserve()).version).toBe(version);
  await send(201, "POST", a.path + "/snapshots", a.author, metadata);
  await send(200, "POST", a.path + "/snapshots", a.author, metadata);
  await a.reserve(pdf, crypto.randomUUID(), 429);
});

it("checksums streamed uploads, retries pending ones, validates magic, and keeps the highest ready version", async () => {
  const a = await create();
  const uid = crypto.randomUUID();
  const first = await a.reserve(pdf, uid);
  expect(await a.reserve(pdf, uid, 200)).toEqual(first);
  expect((await a.reserve(pdf + "x", uid, 409)).code).toBe("upload_conflict");
  const path = a.path + "/snapshots/" + first.snapshotId + "/pdf";
  await send(400, "PUT", path, a.author, pdf);
  await send(413, "PUT", path, { ...a.author, "content-length": String(limits.pdfBytes + 1) }, pdf);
  expect((await a.put(first.snapshotId, "%PDF-1.6", 400)).code).toBe("hash_mismatch");
  expect(await a.reserve(pdf, uid, 200)).toEqual(first);
  const second = await a.publish();
  const ready = await a.put(first.snapshotId);
  expect(await a.put(first.snapshotId)).toEqual(ready);
  expect((await a.reserve(pdf, uid, 200)).status).toBe("ready");
  expect((await send(200, "GET", view, a.link)).snapshot.snapshotId).toBe(second);
  const invalid = await a.reserve("garbage");
  expect((await a.put(invalid.snapshotId, "garbage", 400)).code).toBe("not_pdf");
  await send(404, "GET", "/api/s/snapshots/" + invalid.snapshotId + "/pdf", a.link);
  const stale = await a.reserve();
  await db
    .update(relayShareSnapshots)
    .set({ createdAt: new Date(Date.now() - 2 * day) })
    .where(eq(relayShareSnapshots.id, stale.snapshotId));
  rejectDelete = true;
  await runGc();
  expect((await db.select().from(relayShareGc)).map((r) => r.attempts)).toEqual([1, 1]);
  expect(
    (await db.select().from(relayShareSnapshots)).filter((r) => r.status === "failed"),
  ).toHaveLength(2);
  rejectDelete = false;
  await runGc();
  expect(await db.select().from(relayShareGc)).toHaveLength(0);
  expect(objects.size).toBe(2);
});

it("does not finalize a PUT racing revoke and keeps its cleanup even when the upload fails", async () => {
  const a = await create();
  const pending = await a.reserve();
  duringPut = async () => {
    await send(204, "POST", a.path + "/revoke", a.author);
  };
  expect((await a.put(pending.snapshotId, pdf, 410)).code).toBe("revoked");
  expect(await db.select().from(relayShareGc)).toHaveLength(1);
  expect((await db.select().from(relayShareSnapshots))[0]?.status).toBe("failed");
  await runGc();
  expect(objects.size).toBe(0);
});

it.each(["expired", "revoked"])(
  "ends access for %s shares while preserving final sync until purge",
  async (lifecycle) => {
    const a = await create();
    const snap = await a.publish();
    const who = await a.join();
    await send(201, "PUT", client(), who, mark(snap));
    if (lifecycle === "revoked") await send(204, "POST", a.path + "/revoke", a.author);
    else {
      const now = Date.now();
      await db
        .update(relayShares)
        .set({ expiresAt: new Date(now - 1), purgeAfter: new Date(now + 30 * day) });
    }
    expect((await send(410, "GET", view, a.link)).code).toBe(lifecycle);
    await send(410, "GET", comments, who);
    await send(410, "GET", "/api/s/snapshots/" + snap + "/pdf", who);
    await send(410, "PATCH", a.path, a.author, {
      expiresAt: new Date(Date.now() + 10 * day).toISOString(),
    });
    await send(410, "POST", a.path + "/rotate-link", a.author);
    await send(410, "POST", a.path + "/revoke", a.author);
    expect((await send(200, "GET", a.path, a.author)).status).toBe(lifecycle);
    expect((await send(200, "GET", a.path + "/changes", a.author)).changes).toHaveLength(2);
    await runGc(new Date(Date.now() + 29 * day));
    expect(objects.size).toBe(1);
    rejectDelete = true;
    await runGc(new Date(Date.now() + 31 * day));
    await send(404, "GET", a.path + "/changes", a.author);
    expect(await db.select().from(relayShareSnapshots)).toEqual([]);
    expect(await db.select().from(relayShareGc)).toHaveLength(1);
    rejectDelete = false;
    await runGc();
    expect(objects.size).toBe(0);
  },
);

it("rolls back account cleanup with the parent transaction and enqueues every owned key on commit", async () => {
  const a = await create();
  const b = await create("other");
  await a.publish();
  await a.reserve();
  await b.publish();
  await Effect.runPromise(
    transaction((tx) =>
      Effect.gen(function* () {
        yield* deleteAccountShares(tx, "owner");
        return yield* Effect.fail("rollback");
      }),
    ).pipe(Effect.flip),
  );
  expect(await db.select().from(relayShareGc)).toHaveLength(0);
  await send(200, "GET", view, a.link);
  await Effect.runPromise(transaction((tx) => deleteAccountShares(tx, "owner")));
  await send(404, "GET", view, a.link);
  await send(200, "GET", view, b.link);
  expect(await db.select().from(relayShareGc)).toHaveLength(2);
  await runGc();
  expect(objects.size).toBe(1);
});
