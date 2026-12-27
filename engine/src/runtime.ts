import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { listFiles } from "./core/files.ts";
import { poolSlots } from "./core/pool.ts";
export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const WEB = path.join(ROOT, "dist/web");
// Resolve the pool before the child changes its working directory to the paper.
// A detached server can outlive its parent, so reuse it only for the same pool.
export function poolEnvironment(env: NodeJS.ProcessEnv = process.env) {
  return {
    PAPILOT_TEX_POOL: env.PAPILOT_TEX_POOL ? path.resolve(env.PAPILOT_TEX_POOL) : undefined,
    PAPILOT_TEX_POOL_SLOTS: String(poolSlots({ env })),
  };
}
export function environmentVersion(env: NodeJS.ProcessEnv = process.env) {
  const keys = [
    "PATH",
    "PAPILOT_DATA",
    "WSL_DISTRO_NAME",
    "PYTHONHOME",
    "PYTHONPATH",
    "BIBINPUTS",
    "BSTINPUTS",
    ...Object.keys(env).filter((key) => key.startsWith("TEX")),
  ].sort();
  return createHash("sha256")
    .update(JSON.stringify(keys.map((key) => [key, env[key] ?? null])))
    .update(JSON.stringify(poolEnvironment(env)))
    .digest("hex")
    .slice(0, 16);
}
let version: string | undefined;
export function codeVersion() {
  if (!version) {
    const digest = createHash("sha256");
    for (const file of [
      ...listFiles(path.join(ROOT, "src")),
      ...listFiles(WEB),
      path.join(ROOT, "package-lock.json"),
    ].sort())
      digest
        .update(path.relative(ROOT, file) + "\0")
        .update(fs.readFileSync(file));
    version = digest.digest("hex").slice(0, 16);
  }
  return version;
}
