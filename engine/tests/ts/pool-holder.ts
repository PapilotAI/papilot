// Another process of the TeX pool, for pool.test.ts: takes a lease at the
// given priority and lets go when its input closes. Only signal tests need
// a stand-in compiler in its own process group.
import { spawn } from "node:child_process";
import { Lease, type PoolPriority } from "../../src/core/pool.ts";
const lease = new Lease(() => process.argv[2] as PoolPriority);
await lease.ready;
const child = process.argv.includes("--lease-only") ? undefined : spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
if (child) lease.attach(child);
process.stdout.write(JSON.stringify({ slot: lease.slot, borrowed: lease.borrowed, pgid: child?.pid }) + "\n");
process.stdin.resume();
process.stdin.on("end", async () => {
  if (child?.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already gone. */ }
  await lease.release();
  process.exit(0);
});
