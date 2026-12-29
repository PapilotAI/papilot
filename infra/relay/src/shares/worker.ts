import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import type * as cf from "@cloudflare/workers-types";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { clerkFrontendApiOrigin, shareOAuthClientIdConfig } from "../Config.ts";
import { RelayHyperdrive } from "../db.ts";
import { relayWorkerPlacementRegionConfig } from "../dbConfig.ts";
import { relayResourceNameForStage, RELAY_WORKER_OBSERVABILITY } from "../deploymentConfig.ts";
import { RelayApiZone, RelayDeploymentConfig } from "../zone.ts";
import { Failure, transactionFor } from "./core.ts";
import { handle } from "./handler.ts";
import { signInAt } from "./identity.ts";
import { collect, type Objects } from "./objects.ts";

function r2(bucket: cf.R2Bucket): Objects {
  return {
    async put(key, stream, sha256) {
      try {
        return (await bucket.put(key, stream as unknown as cf.ReadableStream, { sha256 })).size;
      } catch (error) {
        if (error instanceof Error && /checksum|digest|10037/i.test(error.message)) {
          throw new Failure({ code: "hash_mismatch" });
        }
        throw error;
      }
    },
    async get(key, length) {
      const item = await bucket.get(key, length ? { range: { offset: 0, length } } : {});
      return (item?.body ?? null) as unknown as ReadableStream<Uint8Array> | null;
    },
    async delete(key) {
      if (!key.endsWith("/")) return bucket.delete(key);
      // Each pass deletes what it lists, so the next one starts over.
      for (;;) {
        const page = await bucket.list({ prefix: key });
        if (page.objects.length) await bucket.delete(page.objects.map((object) => object.key));
        if (!page.truncated) return;
      }
    },
  };
}

// Reserve adjacent namespace IDs per stage, outside the Relay's 1000 range.
export function namespace(stage: string) {
  let hash = 0;
  for (const char of stage) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return 2000 + (hash % 1_000_000_000) * 2;
}

export class Share extends Cloudflare.Worker<Share, {}>()("Share") {}
export const layer = Share.make(
  Effect.gen(function* () {
    const { shareDomain } = yield* RelayDeploymentConfig;
    return {
      main: import.meta.filename,
      compatibility: { date: "2026-05-22", flags: ["nodejs_compat"] },
      domain: shareDomain,
      placement: { region: yield* relayWorkerPlacementRegionConfig },
      assets: {
        directory: "../../dist-share",
        runWorkerFirst: true,
        htmlHandling: "none" as const,
      },
      observability: RELAY_WORKER_OBSERVABILITY,
    };
  }).pipe(Effect.orDie),
  Effect.gen(function* () {
    const { shareDomain, stage } = yield* RelayDeploymentConfig;
    const zone = yield* RelayApiZone;
    yield* yield* zone.zoneId;
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(yield* RelayHyperdrive);
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString, { client: { prepare: false } });
    const transaction = transactionFor(db);
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(
      yield* Cloudflare.R2.Bucket("SharePdfs", {
        name: relayResourceNameForStage("papilot-share-pdfs", stage),
        forceDestroy: stage !== "prod",
      }),
    );
    const ip = yield* Cloudflare.RateLimit("SHARE_IP", {
      namespaceId: namespace(stage),
      simple: { limit: 60, period: 60 },
    });
    const participant = yield* Cloudflare.RateLimit("SHARE_PARTICIPANT", {
      namespaceId: namespace(stage) + 1,
      simple: { limit: 120, period: 60 },
    });
    const runtime = yield* Cloudflare.Worker;
    yield* Cloudflare.Workers.cron("*/15 * * * *", () =>
      Effect.gen(function* () {
        yield* collect(transaction, r2(yield* bucket.raw));
      }).pipe(Effect.provideService(Alchemy.RuntimeContext, runtime), Effect.orDie),
    );
    const shareOrigin = "https://" + shareDomain;
    // Reviewers sign in with the Connect account, through the viewer's own public
    // OAuth client. Both values are public, and without the client id the
    // service offers no sign-in.
    const clientId = yield* shareOAuthClientIdConfig;
    const publishableKey = clientId
      ? yield* Config.option(Config.String("CLERK_PUBLISHABLE_KEY"))
      : Option.none();
    const account = signInAt({
      issuer: Option.getOrNull(
        Option.flatMap(publishableKey, Option.liftThrowable(clerkFrontendApiOrigin)),
      ),
      clientId,
      shareOrigin,
      fetch: (url, init) => fetch(url, init),
    });
    return {
      fetch: Effect.gen(function* () {
        const request = yield* Cloudflare.Workers.Request;
        const assets: cf.Fetcher = (yield* Cloudflare.Workers.WorkerEnvironment).ASSETS;
        const limiters = { ip: yield* ip.raw, participant: yield* participant.raw };
        const response = yield* handle(
          {
            transaction,
            objects: r2(yield* bucket.raw),
            allow: async (scope, key) => (await limiters[scope].limit({ key })).success,
            asset: (path) => assets.fetch(shareOrigin + "/" + path) as unknown as Promise<Response>,
            account,
          },
          request,
        );
        return HttpServerResponse.fromWeb(response);
      }).pipe(Effect.provideService(Alchemy.RuntimeContext, runtime)),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.Hyperdrive.ConnectBinding,
        Cloudflare.Workers.CronEventSourceLive,
        Cloudflare.Workers.RateLimitBinding,
        Cloudflare.R2.ReadWriteBucketBinding,
      ),
    ),
  ),
);

export default layer;
