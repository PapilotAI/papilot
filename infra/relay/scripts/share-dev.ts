import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PGlite } from "@electric-sql/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as Effect from "effect/Effect";
import { pgliteTransaction } from "../src/persistence/pglite.ts";
import { accounts } from "../src/shares/accounts.ts";
import { Failure, json } from "../src/shares/core.ts";
import { handle, secure, type Service } from "../src/shares/handler.ts";
import { signInAt } from "../src/shares/identity.ts";
import { collect, type Objects } from "../src/shares/objects.ts";

function files(root: string): Objects {
  return {
    async put(key, stream, sha256) {
      const target = join(root, key);
      await mkdir(dirname(target), { recursive: true });
      const tmp = target + "." + randomUUID();
      const digest = createHash("sha256");
      try {
        const writer = createWriteStream(tmp);
        await pipeline(
          stream,
          async function* (input) {
            for await (const chunk of input) {
              digest.update(chunk);
              yield chunk;
            }
          },
          writer,
        );
        if (digest.digest("hex") !== sha256) throw new Failure({ code: "hash_mismatch" });
        await rename(tmp, target);
        return writer.bytesWritten;
      } finally {
        await rm(tmp, { force: true });
      }
    },
    async get(key, length) {
      const path = join(root, key);
      if (!(await stat(path).catch(() => null))?.isFile()) return null;
      return Readable.toWeb(
        createReadStream(path, length ? { end: length - 1 } : {}),
      ) as ReadableStream<Uint8Array>;
    },
    delete: (key) => rm(join(root, key), { recursive: key.endsWith("/"), force: true }),
  };
}

const mime: Record<string, string> = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
};
const dist = resolve(import.meta.dirname, "../../../dist-share");
async function asset(name: string) {
  let decoded: string | null = null;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // Not a path: it names no file.
  }
  const path = decoded === null ? "" : resolve(dist, decoded);
  const data = path.startsWith(dist + sep) ? await readFile(path).catch(() => null) : null;
  return data
    ? new Response(data, {
        headers: { "content-type": mime[extname(path)] ?? "application/octet-stream" },
      })
    : new Response(null, { status: 404 });
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => "&#" + char.charCodeAt(0) + ";");

interface Person {
  sub: string;
  name: string;
  email: string;
  email_verified: boolean;
}

// An unchecked box sends nothing, so the hidden field before it says "false".
const signInPage = (carried: [string, string][], name: string) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Development sign-in</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 24rem; margin: 12vh auto; padding: 0 1rem; }
  h1 { font-size: 1.25rem; }
  label { display: block; margin-top: 1rem; }
  input[type="text"], input[type="email"] { box-sizing: border-box; width: 100%; padding: 0.5rem; font: inherit; }
  button { margin-top: 1.5rem; padding: 0.5rem 1rem; font: inherit; }
</style>
<h1>Development sign-in</h1>
<p>This server stands in for the account provider. Type who signs in.</p>
<form method="get" action="/dev/idp/oauth/authorize">
${carried.map(([key, value]) => `  <input type="hidden" name="${key}" value="${escapeHtml(value)}">`).join("\n")}
  <label for="name">Name</label>
  <input id="name" name="name" type="text" autocomplete="name" value="${escapeHtml(name)}">
  <label for="email">Email address</label>
  <input id="email" name="email" type="email" autocomplete="email" required>
  <input type="hidden" name="email_verified" value="false">
  <label><input type="checkbox" name="email_verified" value="true" checked> Email verified</label>
  <button>Sign in</button>
</form>
`;

/**
 * The account provider of a checkout: an OAuth 2.0 authorization server for one
 * public client, with PKCE, where the developer types who signs in. Codes and
 * tokens live in memory for ten minutes, so a restart ends a sign-in in flight.
 */
function identityProvider(origin: string) {
  const clientId = "papilot-share-dev";
  const redirectUri = origin + "/";
  const lifetime = 10 * 60_000;
  const codes = new Map<string, { person: Person; challenge: string; expires: number }>();
  const tokens = new Map<string, { person: Person; expires: number }>();
  const oauth = [
    "response_type",
    "client_id",
    "redirect_uri",
    "scope",
    "state",
    "code_challenge",
    "code_challenge_method",
  ];

  function authorize(query: URLSearchParams, now: number) {
    const challenge = query.get("code_challenge") ?? "";
    const problem =
      query.get("response_type") !== "code"
        ? "response_type must be code"
        : query.get("client_id") !== clientId
          ? "client_id must be " + clientId
          : query.get("redirect_uri") !== redirectUri
            ? "redirect_uri must be " + redirectUri
            : query.get("code_challenge_method") !== "S256"
              ? "code_challenge_method must be S256"
              : !/^[A-Za-z0-9_-]{43}$/.test(challenge)
                ? "code_challenge must be the base64url SHA-256 of the verifier"
                : null;
    if (problem)
      return new Response(problem + "\n", {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    const name = (query.get("name") ?? "").trim();
    const email = (query.get("email") ?? "").trim();
    if (!email) {
      const carried = oauth.flatMap((key): [string, string][] => {
        const value = query.get(key);
        return value === null ? [] : [[key, value]];
      });
      return new Response(signInPage(carried, name), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    const code = randomBytes(24).toString("base64url");
    // The same address is the same account on every sign-in.
    const digest = createHash("sha256").update(email.toLowerCase()).digest("hex");
    codes.set(code, {
      person: {
        sub: "user_dev_" + digest.slice(0, 16),
        name,
        email,
        email_verified: query.getAll("email_verified").at(-1) !== "false",
      },
      challenge,
      expires: now + lifetime,
    });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    const state = query.get("state");
    if (state !== null) back.searchParams.set("state", state);
    return new Response(null, { status: 302, headers: { location: back.href } });
  }

  async function token(request: Request, now: number) {
    const form = new URLSearchParams(await request.text());
    const code = form.get("code") ?? "";
    const grant = codes.get(code);
    // A code is spent by its first use, also one with the wrong verifier.
    codes.delete(code);
    const proof = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    if (
      !grant ||
      form.get("grant_type") !== "authorization_code" ||
      form.get("client_id") !== clientId ||
      form.get("redirect_uri") !== redirectUri ||
      proof !== grant.challenge
    )
      return json({ error: "invalid_grant" }, 400);
    const accessToken = randomBytes(32).toString("base64url");
    tokens.set(accessToken, { person: grant.person, expires: now + lifetime });
    return json({ access_token: accessToken, token_type: "Bearer" });
  }

  return async (request: Request) => {
    const url = new URL(request.url);
    const route = request.method + " " + url.pathname.slice("/dev/idp".length);
    const now = Date.now();
    for (const issued of [codes, tokens])
      for (const [key, { expires }] of issued) if (expires <= now) issued.delete(key);
    if (route === "GET /oauth/authorize") {
      const response = secure(authorize(url.searchParams, now));
      // The viewer's policy forbids forms. This page is one, and has no script.
      if (response.headers.get("content-type")?.startsWith("text/html"))
        response.headers.set(
          "content-security-policy",
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        );
      return response;
    }
    if (route === "POST /oauth/token") return secure(await token(request, now));
    if (route === "GET /oauth/userinfo") {
      const bearer = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      const granted = bearer ? tokens.get(bearer) : undefined;
      return secure(granted ? json(granted.person) : new Response(null, { status: 401 }));
    }
    return secure(new Response(null, { status: 404 }));
  };
}

/**
 * Whether the database was made from the migrations of this checkout. The migrator knows a
 * migration by its name, so a database made from another text of one keeps the tables it has:
 * that happens when a migration that was never deployed is rewritten, as the share tables' was.
 */
async function madeFromThese(pg: PGlite, migrationsFolder: string) {
  const known = await pg.query<{ name: string | null }>(
    "select to_regclass('drizzle.__drizzle_migrations')::text as name",
  );
  if (!known.rows[0]?.name) return true;
  const local = new Map(readMigrationFiles({ migrationsFolder }).map((m) => [m.name, m.hash]));
  const applied = await pg.query<{ name: string | null; hash: string }>(
    "select name, hash from drizzle.__drizzle_migrations",
  );
  return applied.rows.every((row) => row.name !== null && local.get(row.name) === row.hash);
}

export async function createShareDev(data: string, origin: string) {
  if (process.env.NODE_ENV === "production")
    throw new Error("Share development server disabled in production");
  await mkdir(data, { recursive: true });
  const pg = await PGlite.create(join(data, "postgres"));
  const migrationsFolder = resolve(import.meta.dirname, "../migrations/postgres");
  // Development data is not carried over to other tables: say so, and leave it where it is.
  if (!(await madeFromThese(pg, migrationsFolder))) {
    await pg.close();
    throw new Error(
      "The share development data in " +
        data +
        " was made with other share tables. Delete that directory, or set PAPILOT_SHARE_DATA to a new one.",
    );
  }
  const db = drizzle({ client: pg });
  await migrate(db, { migrationsFolder });
  const hits = new Map<string, number>();
  let minute = 0;
  const provider = identityProvider(origin);
  const svc: Service = {
    transaction: pgliteTransaction(db),
    objects: files(join(data, "objects")),
    asset,
    // The same exchange as the Worker's, answered in process by the provider above.
    account: signInAt({
      issuer: origin + "/dev/idp",
      clientId: "papilot-share-dev",
      shareOrigin: origin,
      fetch: (url, init) => provider(new Request(url, init)),
    }),
    async allow(scope, key) {
      const current = Math.floor(Date.now() / 60000);
      if (current !== minute) {
        hits.clear();
        minute = current;
      }
      const name = scope + ":" + key;
      const n = (hits.get(name) ?? 0) + 1;
      hits.set(name, n);
      return n <= (scope === "ip" ? 60 : 120);
    },
  };
  const account = accounts(svc.transaction, origin);
  const owner = "development-" + randomUUID();
  return {
    close: () => pg.close(),
    gc: () => Effect.runPromise(collect(svc.transaction, svc.objects)),
    async fetch(request: Request) {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith("/dev/idp/")) return provider(request);
      if (pathname === "/v1/client/shares" && request.method === "POST") {
        if (request.headers.get("authorization") !== "Bearer papilot-share-dev") {
          return secure(new Response(null, { status: 401 }));
        }
        return Effect.runPromise(
          account.create(owner, request).pipe(
            Effect.map((result) => secure(json(result, 201))),
            Effect.catch((error) =>
              error instanceof Failure
                ? Effect.succeed(secure(error.response()))
                : Effect.die(error),
            ),
          ),
        );
      }
      return Effect.runPromise(handle(svc, request));
    },
  };
}

async function start() {
  const port = Number(process.env.PAPILOT_SHARE_PORT ?? 8791);
  const origin = "http://127.0.0.1:" + port;
  const app = await createShareDev(
    process.env.PAPILOT_SHARE_DATA ?? join(homedir(), ".papilot-share-dev"),
    origin,
  );
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.host !== new URL(origin).host) {
        res.writeHead(403, Object.fromEntries(secure(new Response()).headers)).end();
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value && key !== "cf-connecting-ip") headers.set(key, String(value));
      }
      const init = {
        method: req.method ?? "GET",
        headers,
        duplex: "half",
        ...(req.method === "GET" || req.method === "HEAD"
          ? {}
          : { body: Readable.toWeb(req) as ReadableStream<Uint8Array> }),
      };
      const response = await app.fetch(new Request(origin + req.url, init));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(response.body, res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(500, Object.fromEntries(secure(new Response()).headers));
      res.end();
    }
  });
  const timer = setInterval(
    () => void app.gc().catch(() => console.error("Share cleanup failed")),
    900000,
  );
  server.listen(port, "127.0.0.1", () => console.log("Share dev server listening at " + origin));
  const stop = () => {
    clearInterval(timer);
    server.close(() => void app.close());
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await start();
