import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as Effect from "effect/Effect";
import { pgliteTransaction } from "../src/persistence/pglite.ts";
import { accounts } from "../src/shares/accounts.ts";
import { Failure, json } from "../src/shares/core.ts";
import { handle, secure, type Service } from "../src/shares/handler.ts";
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

export async function createShareDev(data: string, origin: string) {
  if (process.env.NODE_ENV === "production")
    throw new Error("Share development server disabled in production");
  await mkdir(data, { recursive: true });
  const pg = await PGlite.create(join(data, "postgres"));
  const db = drizzle({ client: pg });
  await migrate(db, { migrationsFolder: resolve(import.meta.dirname, "../migrations/postgres") });
  const hits = new Map<string, number>();
  let minute = 0;
  const svc: Service = {
    transaction: pgliteTransaction(db),
    objects: files(join(data, "objects")),
    asset,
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
      if (new URL(request.url).pathname === "/v1/client/shares" && request.method === "POST") {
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
