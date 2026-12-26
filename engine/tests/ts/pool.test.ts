import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Lease, poolSlots } from "../../src/core/pool.ts";
import { Builder } from "../../src/core/build.ts";
import { Fixture } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const posix = process.platform !== "win32";
const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => boolean | Promise<boolean>, ms = 10000) => {
  for (const end = Date.now() + ms; !(await check()) && Date.now() < end; ) await sleep(50);
  expect(await check()).toBe(true);
};
const processState = async (pid: number): Promise<string | null> => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = (await execFileAsync("ps", ["-o", "stat=", "-p", String(pid)])).stdout.trim();
    return stat || null;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 1) return null;
    throw error;
  }
};
const stopped = async (pid: number) => {
  const stat = await processState(pid);
  return stat !== null && stat.startsWith("T");
};
const running = async (pid: number) => {
  const stat = await processState(pid);
  return stat !== null && !stat.startsWith("T") && !stat.startsWith("Z");
};
let dir = "", previous: string | undefined, previousSlots: string | undefined, leases: Lease[] = [], children: ChildProcess[] = [], groups: number[] = [];
const lease = (priority: "foreground" | "normal" | "background") => { const made = new Lease(() => priority); leases.push(made); return made; };
// A stand-in compiler in its own process group, as latexmk runs.
const compiler = (held: Lease) => { const child = spawn("sleep", ["120"], { detached: true, stdio: "ignore" }); groups.push(child.pid!); held.attach(child); return child.pid!; };
// A lease held by another process.
async function holder(priority: string, stale = "20000") {
  const child = spawn(process.execPath, ["--import", "tsx", path.join(ENGINE, "tests/ts/pool-holder.ts"), priority], { cwd: ENGINE, env: { ...process.env, PAPILOT_TEX_POOL: dir, PAPILOT_TEX_POOL_STALE: stale }, stdio: ["pipe", "pipe", "inherit"] });
  children.push(child);
  const line = await new Promise<string>((resolve, reject) => {
    createInterface({ input: child.stdout! }).once("line", resolve);
    child.once("exit", () => reject(new Error("The other process ended before it held a lease.")));
  });
  const held = JSON.parse(line) as { slot: number; borrowed: boolean; pgid: number };
  groups.push(held.pgid);
  return { child, ...held };
}
beforeEach(() => {
  previous = process.env.PAPILOT_TEX_POOL;
  previousSlots = process.env.PAPILOT_TEX_POOL_SLOTS;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-pool-test-"));
  process.env.PAPILOT_TEX_POOL = dir;
  process.env.PAPILOT_TEX_POOL_SLOTS = "2";
});
afterEach(async () => {
  await Promise.all(leases.map((held) => held.release()));
  for (const child of children) child.kill("SIGKILL");
  for (const group of groups) for (const signal of ["SIGCONT", "SIGKILL"] as const) try { process.kill(-group, signal); } catch { /* Gone. */ }
  leases = []; children = []; groups = [];
  if (previous === undefined) delete process.env.PAPILOT_TEX_POOL; else process.env.PAPILOT_TEX_POOL = previous;
  if (previousSlots === undefined) delete process.env.PAPILOT_TEX_POOL_SLOTS; else process.env.PAPILOT_TEX_POOL_SLOTS = previousSlots;
  fs.rmSync(dir, { recursive: true, force: true });
});

it("lets two TeX runs hold slots at once, and the next one waits for a slot", async () => {
  expect(poolSlots()).toBe(2);
  const first = lease("normal"), second = lease("normal");
  await Promise.all([first.ready, second.ready]);
  expect(new Set([first.slot, second.slot])).toEqual(new Set([0, 1]));
  const third = lease("normal");
  let acquired = false;
  void third.ready.then(() => { acquired = true; });
  await sleep(400);
  expect(acquired).toBe(false);
  await first.release();
  await third.ready;
  expect(third.slot).toBe(first.slot);
});

it("lets background work use every free slot, and work someone waits for borrows one at once", async () => {
  const speculative = lease("background");
  await speculative.ready;
  const another = lease("background");
  await another.ready;
  expect(new Set([speculative.slot, another.slot])).toEqual(new Set([0, 1]));
  if (!posix) return;
  const group = compiler(another);
  // Work someone waits for stops the newest background run and takes its slot.
  const wanted = lease("normal");
  await wanted.ready;
  expect([wanted.borrowed, wanted.slot]).toEqual([true, another.slot]);
  expect(await stopped(group)).toBe(true);
  await wanted.release();
  await until(() => running(group));
});

it("gives a free slot to the highest priority first, then to whoever waited longest", async () => {
  const first = lease("normal"), second = lease("normal");
  await Promise.all([first.ready, second.ready]);
  const order: string[] = [];
  const older = lease("normal");
  void older.ready.then(() => order.push("older"));
  await sleep(100);
  const urgent = lease("foreground");
  void urgent.ready.then(() => order.push("urgent"));
  await sleep(300);
  expect(order).toEqual([]);
  await first.release();
  await until(() => order.length === 1);
  expect(order).toEqual(["urgent"]);
  await second.release();
  await until(() => order.length === 2);
  expect(order).toEqual(["urgent", "older"]);
});

it.skipIf(!posix)("stops another process's background run to lend its slot, and continues it when the borrower is done", async () => {
  const lender = await holder("background"), busy = lease("normal");
  await busy.ready;
  expect(busy.slot).not.toBe(lender.slot);
  expect(await running(lender.pgid)).toBe(true);
  const urgent = lease("foreground");
  await urgent.ready;
  expect([urgent.borrowed, urgent.slot]).toEqual([true, lender.slot]);
  // Confirmed before the borrower runs.
  expect(await stopped(lender.pgid)).toBe(true);
  await urgent.release();
  await until(() => running(lender.pgid));
});

it.skipIf(!posix)("lets normal work borrow a running background slot, and foreground work the newest normal one", async () => {
  const lender = await holder("background"), busy = lease("normal");
  await busy.ready;
  const busyGroup = compiler(busy);
  // Normal work stops the background run that the busy slot leaves.
  const normal = lease("normal");
  await normal.ready;
  expect([normal.borrowed, normal.slot]).toEqual([true, lender.slot]);
  expect(await stopped(lender.pgid)).toBe(true);
  await normal.release();
  await until(() => running(lender.pgid));
  // Foreground work prefers the background run, the least important one.
  const urgent = lease("foreground");
  await urgent.ready;
  expect([urgent.borrowed, urgent.slot]).toEqual([true, lender.slot]);
  expect(await running(busyGroup)).toBe(true);
  await urgent.release();
  await until(() => running(lender.pgid));
});

it.skipIf(!posix)("stops the newest of two normal runs for foreground work", async () => {
  const older = lease("normal");
  await older.ready;
  const olderGroup = compiler(older);
  await sleep(20);
  const newer = lease("normal");
  await newer.ready;
  const newerGroup = compiler(newer);
  const urgent = lease("foreground");
  await urgent.ready;
  expect([urgent.borrowed, urgent.slot]).toEqual([true, newer.slot]);
  expect(await stopped(newerGroup)).toBe(true);
  expect(await running(olderGroup)).toBe(true);
  await urgent.release();
  await until(() => running(newerGroup));
});

it.skipIf(!posix)("gives a borrowed slot back once its lender matters more, and continues when a slot is free again", async () => {
  let wanted: "background" | "foreground" = "background";
  const lender = new Lease(() => wanted);
  leases.push(lender);
  await lender.ready;
  const lenderGroup = compiler(lender), busy = lease("normal");
  await busy.ready;
  compiler(busy);
  const borrower = lease("normal");
  await borrower.ready;
  const borrowerGroup = compiler(borrower);
  expect(borrower.borrowed).toBe(true);
  await until(() => stopped(lenderGroup));
  // Someone starts waiting for the lent build.
  wanted = "foreground";
  lender.update();
  await until(async () => borrower.revoked && (await stopped(borrowerGroup)));
  await until(() => running(lenderGroup));
  // A free slot again: the borrower continues on it.
  await busy.release();
  await until(async () => !borrower.revoked && (await running(borrowerGroup)));
  expect([borrower.borrowed, borrower.slot >= 0]).toEqual([false, true]);
});

it.skipIf(!posix)("continues a lent run when its borrower dies", async () => {
  const lender = lease("background");
  await lender.ready;
  const pgid = compiler(lender), busy = lease("normal");
  await busy.ready;
  const borrower = await holder("foreground");
  expect([borrower.borrowed, borrower.slot]).toEqual([true, lender.slot]);
  expect(await stopped(pgid)).toBe(true);
  borrower.child.kill("SIGKILL");
  await until(() => running(pgid));
  // The slot is the lender's again: it is not free for other work.
  const next = lease("background");
  let acquired = false;
  void next.ready.then(() => { acquired = true; }, () => { /* Cleanup cancels the waiter. */ });
  await sleep(400);
  expect(acquired).toBe(false);
});

it.skipIf(!posix)("takes over the slot of a process that crashed once its lease goes stale", async () => {
  process.env.PAPILOT_TEX_POOL_STALE = "2000";
  try {
    const crashed = await holder("normal", "2000"), busy = lease("normal");
    await busy.ready;
    const waiting = lease("normal");
    let acquired = false;
    void waiting.ready.then(() => { acquired = true; });
    await sleep(300);
    expect(acquired).toBe(false);
    crashed.child.kill("SIGKILL");
    await until(() => acquired, 15000);
    expect(waiting.slot).toBe(crashed.slot);
  } finally { delete process.env.PAPILOT_TEX_POOL_STALE; }
}, 20000);

it.skipIf(!posix)("runs at most two latexmk at once when three builds start together", async () => {
  const f = new Fixture(), bin = path.join(f.base, "bin"), runs = path.join(f.base, "runs"), previousPath = process.env.PATH;
  fs.mkdirSync(bin); fs.mkdirSync(runs);
  fs.writeFileSync(path.join(bin, "pdflatex"), "#!/bin/sh\necho 'pdfTeX 3.14 (fake)'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "latexmk"), `#!/bin/sh\ntouch "${runs}/running-$$"\nls "${runs}" | grep -c running >> "${runs}/counts"\nsleep 0.7\nrm "${runs}/running-$$"\nmkdir -p build && echo pdf > build/main.pdf\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
  try {
    const builder = new Builder((await import("../../src/core/config.ts")).loadProject(f.root), f.repo), revisions = [f.repo.rev("HEAD")];
    for (const text of ["Second.", "Third."]) {
      f.write("paper/main.tex", f.read("paper/main.tex").replace("We conclude.", `We conclude. ${text}`));
      f.repo.run(["commit", "-qam", text]);
      revisions.push(f.repo.rev("HEAD"));
    }
    const built = await Promise.all(revisions.map((rev) => builder.build(rev)));
    expect(new Set(built.map((b) => b.key)).size).toBe(3);
    const counts = fs.readFileSync(path.join(runs, "counts"), "utf8").trim().split("\n").map(Number);
    expect(counts).toHaveLength(3);
    expect(Math.max(...counts)).toBeLessThanOrEqual(2);
  } finally {
    process.env.PATH = previousPath;
    await f.close();
  }
}, 20000);

// pid 1 answers kill(1, 0) with EPERM, so it looks alive, as a process ID
// that a crashed process left and the system has since reused.
const ghost = (name: string, value: object, age: number) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  const then = new Date(Date.now() - age);
  fs.utimesSync(file, then, then);
  return file;
};
const files = (pattern: RegExp) => fs.readdirSync(dir).filter((name) => pattern.test(name));
const staleAfter = async (ms: string, work: () => Promise<void>) => {
  process.env.PAPILOT_TEX_POOL_STALE = ms;
  try { await work(); } finally { delete process.env.PAPILOT_TEX_POOL_STALE; }
};

it("ignores a waiter whose process stopped keeping its file fresh, even when its process ID is in use", async () => {
  const left = ghost("wait-00dead00.json", { id: "00dead00", pid: 1, priority: "foreground", since: 0 }, 60000);
  const next = lease("normal");
  let acquired = false;
  void next.ready.then(() => { acquired = true; });
  await until(() => acquired, 3000);
  expect(fs.existsSync(left)).toBe(false);
});

it("keeps a waiter's place while it waits longer than a stale lock takes", () => staleAfter("2000", async () => {
  const first = lease("normal"), second = lease("normal");
  await Promise.all([first.ready, second.ready]);
  const order: string[] = [];
  const older = lease("normal");
  void older.ready.then(() => order.push("older"), () => undefined);
  await sleep(3000);
  const newer = lease("normal");
  void newer.ready.then(() => order.push("newer"), () => undefined);
  await sleep(200);
  await first.release();
  await until(() => order.length === 1);
  expect(order).toEqual(["older"]);
}), 15000);

it("leaves no waiter file behind when its priority changes as it gets a slot or gives up", async () => {
  const first = lease("normal"), second = lease("normal");
  await Promise.all([first.ready, second.ready]);
  // A priority change whose write is still on its way when the slot comes.
  let priority: "normal" | "foreground" = "normal";
  const changing = new Lease(() => priority);
  leases.push(changing);
  await until(() => files(/^wait-/).length === 1);
  const rename = fs.promises.rename;
  fs.promises.rename = (async (from: fs.PathLike, to: fs.PathLike) => {
    if (/wait-[0-9a-f]+\.json$/.test(String(to))) await sleep(300);
    return rename(from, to);
  }) as typeof rename;
  try {
    priority = "foreground";
    changing.update();
    await first.release();
    await changing.ready;
    await sleep(500);
    expect(files(/^wait-/)).toEqual([]);
  } finally { fs.promises.rename = rename; }
  // A priority change after a waiting lease was given up.
  let wanted: "normal" | "foreground" = "normal";
  const abandoned = new Lease(() => wanted);
  await until(() => files(/^wait-/).length === 1);
  await abandoned.release();
  wanted = "foreground";
  abandoned.update();
  await sleep(200);
  expect(files(/^wait-/)).toEqual([]);
});

it("ignores a borrow claim nobody keeps fresh, for a free slot and for its lender", () => staleAfter("2000", async () => {
  for (let slot = 0; slot < poolSlots(); slot++) ghost(`borrow-${slot}.json`, { id: "00dead00", pid: 1, pgid: null }, 60000);
  const free = lease("normal");
  let acquired = false;
  void free.ready.then(() => { acquired = true; });
  await until(() => acquired, 3000);
  await free.release();
  if (!posix) return;
  // A lender stops for a claim, and continues once nobody refreshes it.
  const lender = lease("background");
  await lender.ready;
  const pgid = compiler(lender);
  ghost(`borrow-${lender.slot}.json`, { id: "00dead00", pid: 1, pgid }, 0);
  await until(() => stopped(pgid));
  await until(() => running(pgid), 6000);
}), 20000);

it.skipIf(!posix)("keeps a borrow for longer than a stale lock takes", () => staleAfter("2000", async () => {
  const lender = await holder("background", "2000"), busy = lease("normal");
  await busy.ready;
  const urgent = lease("foreground");
  await urgent.ready;
  expect([urgent.borrowed, urgent.slot]).toEqual([true, lender.slot]);
  await sleep(3500);
  expect(await stopped(lender.pgid)).toBe(true);
  await urgent.release();
  await until(() => running(lender.pgid));
}), 20000);

it.skipIf(!posix)("borrows a background slot whose stopped process group has an unreaped child", async () => {
  const lender = lease("background"), busy = lease("normal");
  await Promise.all([lender.ready, busy.ready]);
  compiler(busy);
  const child = spawn("sh", ["-c", "sleep 0.05 & exec sleep 120"], { detached: true, stdio: "ignore" });
  groups.push(child.pid!);
  lender.attach(child);
  await sleep(150);
  const urgent = lease("foreground");
  await urgent.ready;
  expect([urgent.borrowed, urgent.slot]).toEqual([true, lender.slot]);
  expect(await stopped(child.pid!)).toBe(true);
  await urgent.release();
  await until(() => running(child.pid!));
});

it.skipIf(!posix)("runs a speculative build at full speed beside a round, and stops it only when the round's other side needs its slot", async () => {
  const f = new Fixture(), bin = path.join(f.base, "bin"), gates = path.join(f.base, "gates"), previousPath = process.env.PATH;
  fs.mkdirSync(bin); fs.mkdirSync(gates);
  // A latexmk that records its process ID and finishes when told to, or
  // after a minute, so that a test stopped midway leaves nothing running.
  fs.writeFileSync(path.join(bin, "pdflatex"), "#!/bin/sh\necho 'pdfTeX 3.14 (fake)'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "latexmk"), `#!/bin/sh\nkey=$(basename "$(dirname "$PWD")")\necho $$ > "${gates}/tmp-pid-$key" && mv "${gates}/tmp-pid-$key" "${gates}/pid-$key"\ni=0; while [ ! -e "${gates}/go-$key" ] && [ ! -e "${gates}/stop" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done\nmkdir -p build && echo pdf > build/main.pdf\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
  const started = () => fs.readdirSync(gates).filter((name) => name.startsWith("pid-")).map((name) => name.slice(4));
  const pidOf = (key: string) => Number(fs.readFileSync(path.join(gates, `pid-${key}`), "utf8"));
  const go = (key: string) => fs.writeFileSync(path.join(gates, `go-${key}`), "");
  const builds: Promise<unknown>[] = [];
  try {
    const builder = new Builder((await import("../../src/core/config.ts")).loadProject(f.root), f.repo), revisions = [f.repo.rev("HEAD")];
    for (const text of ["Second.", "Third."]) {
      f.write("paper/main.tex", f.read("paper/main.tex").replace("We conclude.", `We conclude. ${text}`));
      f.repo.run(["commit", "-qam", text]);
      revisions.push(f.repo.rev("HEAD"));
    }
    builds.push(builder.build(revisions[0], ["full"], null, { priority: "background" }));
    await until(() => started().length === 1);
    const [speculative] = started();
    builds.push(builder.build(revisions[1]));
    await until(() => started().length === 2);
    // A free slot is used: nothing stops the speculative build.
    await sleep(500);
    expect(await running(pidOf(speculative))).toBe(true);
    // The round's other side borrows the speculative build's slot.
    builds.push(builder.build(revisions[2]));
    await until(() => started().length === 3, 20000);
    expect(await stopped(pidOf(speculative))).toBe(true);
    for (const key of started().filter((key) => key !== speculative)) go(key);
    await Promise.all(builds.slice(1));
    await until(() => running(pidOf(speculative)));
    go(speculative);
    await builds[0];
  } finally {
    fs.writeFileSync(path.join(gates, "stop"), "");
    for (const key of fs.readdirSync(gates).filter((name) => name.startsWith("pid-")).map((name) => name.slice(4))) {
      go(key);
      const pid = pidOf(key);
      if (pid > 0) try { process.kill(-pid, "SIGCONT"); } catch { /* Already finished. */ }
    }
    await Promise.allSettled(builds);
    process.env.PATH = previousPath;
    await f.close();
  }
}, 60000);

it("scales poolSlots() with host parallelism and memory, and honors PAPILOT_TEX_POOL_SLOTS", async () => {
  delete process.env.PAPILOT_TEX_POOL_SLOTS;
  const auto = poolSlots();
  expect(auto).toBeGreaterThanOrEqual(2);
  expect(auto).toBeLessThanOrEqual(6);

  const GiB = 1024 ** 3;
  // Low-memory hosts stay conservative even with many CPU cores.
  expect(poolSlots({ cpus: 16, totalMemBytes: 8 * GiB })).toBe(2);
  expect(poolSlots({ cpus: 16, totalMemBytes: 15.4 * GiB })).toBe(4);
  expect(poolSlots({ cpus: 10, totalMemBytes: 24 * GiB })).toBe(5);
  expect(poolSlots({ cpus: 16, totalMemBytes: 32 * GiB })).toBe(6);
  expect(poolSlots({ cpus: 2, totalMemBytes: 4 * GiB })).toBe(2);

  process.env.PAPILOT_TEX_POOL_SLOTS = "4";
  expect(poolSlots()).toBe(4);
  expect(poolSlots({ env: {}, cpus: 16, totalMemBytes: 8 * GiB })).toBe(2);
  expect(poolSlots({ env: { PAPILOT_TEX_POOL_SLOTS: "1" } })).toBe(1);
  const four = [lease("normal"), lease("normal"), lease("normal"), lease("normal")];
  await Promise.all(four.map((l) => l.ready));
  expect(new Set(four.map((l) => l.slot))).toEqual(new Set([0, 1, 2, 3]));
  const fifth = lease("normal");
  let acquired = false;
  void fifth.ready.then(() => { acquired = true; });
  await sleep(300);
  expect(acquired).toBe(false);
  await four[0].release();
  await fifth.ready;
  expect(fifth.slot).toBe(four[0].slot);

  process.env.PAPILOT_TEX_POOL_SLOTS = "99";
  expect(poolSlots()).toBe(16);
  process.env.PAPILOT_TEX_POOL_SLOTS = "0";
  expect(poolSlots()).toBe(auto);
});

it("does not let a lower-capacity waiter block a higher-capacity waiter from claiming a free higher slot", async () => {
  process.env.PAPILOT_TEX_POOL_SLOTS = "2";
  const a = lease("normal"), b = lease("normal");
  await Promise.all([a.ready, b.ready]);
  // A separate process pinned to 2 slots waits first on occupied slots 0..1.
  const narrowChild = spawn(
    process.execPath,
    ["--import", "tsx", path.join(ENGINE, "tests/ts/pool-holder.ts"), "normal", "--lease-only"],
    { cwd: ENGINE, env: { ...process.env, PAPILOT_TEX_POOL: dir, PAPILOT_TEX_POOL_SLOTS: "2" }, stdio: ["pipe", "pipe", "inherit"] },
  );
  children.push(narrowChild);
  const narrowAcquired = new Promise<{ slot: number }>((resolve, reject) => {
    createInterface({ input: narrowChild.stdout! }).once("line", (line) => resolve(JSON.parse(line)));
    narrowChild.once("exit", () => reject(new Error("Narrow child exited before acquiring a slot.")));
  });
  await until(() => files(/^wait-/).length === 1);

  // This process has capacity 4, sees free slot 2, and must claim it without
  // being blocked behind the 2-slot waiter that cannot use slot 2.
  process.env.PAPILOT_TEX_POOL_SLOTS = "4";
  const wide = lease("normal");
  await wide.ready;
  expect(wide.slot).toBe(2);
  await wide.release();

  // Stray out-of-range slot files must not stall pool state inspection.
  fs.writeFileSync(path.join(dir, "slot-999999"), "");
  const quick = lease("normal");
  await quick.ready;
  await quick.release();

  // Releasing slot `a` unblocks the 2-slot child on that exact slot.
  await a.release();
  expect((await narrowAcquired).slot).toBe(a.slot);
  const exited = once(narrowChild, "exit");
  narrowChild.stdin.end();
  expect(await exited).toEqual([0, null]);
});

it.skipIf(!posix)("only borrows within the waiter's slot capacity", async () => {
  const normal = lease("normal");
  await normal.ready;
  const group = compiler(normal);
  const background = await holder("background");
  // The cheaper lender must be visible before the narrow waiter chooses.
  await until(() => JSON.parse(fs.readFileSync(path.join(dir, "slot-1.json"), "utf8")).pgid === background.pgid);

  process.env.PAPILOT_TEX_POOL_SLOTS = "1";
  const urgent = lease("foreground");
  await urgent.ready;
  expect([urgent.borrowed, urgent.slot]).toEqual([true, 0]);
  expect(await stopped(group)).toBe(true);
  expect(await running(background.pgid)).toBe(true);
  await urgent.release();
  await until(() => running(group));
});

it.skipIf(!posix)("lets a wider waiter borrow only slots outside an earlier legacy waiter's range", async () => {
  process.env.PAPILOT_TEX_POOL_SLOTS = "3";
  const low = lease("background"), busy = lease("foreground");
  await Promise.all([low.ready, busy.ready]);
  const lowGroup = compiler(low);
  const high = lease("normal");
  await high.ready;
  const highGroup = compiler(high);
  // The older waiter has first claim on the background run, but cannot
  // use slot 2. The later waiter may borrow that normal run immediately.
  const legacy = ghost("wait-00cafe00.json", { id: "00cafe00", pid: process.pid, priority: "foreground", since: 0 }, 0);
  const urgent = lease("foreground");
  await until(() => urgent.borrowed);
  await urgent.ready;
  expect(urgent.slot).toBe(2);
  expect(fs.existsSync(legacy)).toBe(true);
  expect(await running(lowGroup)).toBe(true);
  expect(await stopped(highGroup)).toBe(true);
  await urgent.release();
  await until(() => running(highGroup));
});

it("treats legacy waiters without a slots field as 2-slot waiters so higher slots remain usable", async () => {
  process.env.PAPILOT_TEX_POOL_SLOTS = "2";
  const a = lease("normal"), b = lease("normal");
  await Promise.all([a.ready, b.ready]);
  // A legacy waiter from an older Papilot version omits `slots` and can only use slots 0..1.
  const legacyFile = path.join(dir, "wait-00cafe00.json");
  fs.writeFileSync(legacyFile, JSON.stringify({ id: "00cafe00", pid: process.pid, priority: "foreground", since: 0 }));

  try {
    process.env.PAPILOT_TEX_POOL_SLOTS = "4";
    const wide = lease("normal");
    await wide.ready;
    expect(wide.slot).toBe(2);
    await wide.release();

    // Verify the legacy waiter file was genuinely parsed and still has priority on slots 0..1.
    process.env.PAPILOT_TEX_POOL_SLOTS = "2";
    await a.release();
    const blocked = lease("normal");
    let acquired = false;
    void blocked.ready.then(() => { acquired = true; });
    await sleep(300);
    expect(acquired).toBe(false);
    fs.rmSync(legacyFile, { force: true });
    await blocked.ready;
    expect(blocked.slot).toBe(a.slot);
    await blocked.release();
  } finally {
    fs.rmSync(legacyFile, { force: true });
  }
});

it.skipIf(!posix)("never double-allocates a borrowed slot when the lender cancels or a borrow races lock acquisition", async () => {
  // Part A: Lender cancels and unlocks its slot while a borrower still holds a live borrow claim.
  process.env.PAPILOT_TEX_POOL_SLOTS = "2";
  const busy = lease("normal"), lender = lease("background");
  await Promise.all([busy.ready, lender.ready]);
  compiler(busy);
  compiler(lender);
  const borrowedSlot = lender.slot;
  const borrower = lease("foreground");
  await borrower.ready;
  expect([borrower.borrowed, borrower.slot]).toEqual([true, borrowedSlot]);

  // Lender cancels and releases its lock while borrower is still active.
  await lender.release();
  const contender = lease("normal");
  let contenderReady = false;
  void contender.ready.then(() => { contenderReady = true; });
  await sleep(350);
  expect(contenderReady).toBe(false);

  // Once the borrower finishes, the contender claims the freed slot cleanly.
  await borrower.release();
  await contender.ready;
  expect(contender.slot).toBe(borrowedSlot);
  await Promise.all([busy.release(), contender.release()]);

  // Part B: Direct TOCTOU check where a live borrow claim appears after readState
  // and right before lockfile.lock returns.
  process.env.PAPILOT_TEX_POOL_SLOTS = "1";
  const borrowPath = path.join(dir, "borrow-0.json");
  const origLock = lockfile.lock.bind(lockfile);
  let injected = false;
  const lockSpy = vi.spyOn(lockfile, "lock").mockImplementation(async (target, options) => {
    const unlock = await origLock(target, options);
    if (!injected && path.basename(String(target)) === "slot-0") {
      injected = true;
      fs.writeFileSync(borrowPath, JSON.stringify({ id: "00borrow", pid: process.pid, pgid: null }));
    }
    return unlock;
  });
  try {
    const raced = lease("normal");
    let racedReady = false;
    void raced.ready.then(() => { racedReady = true; });
    await until(() => injected);
    await sleep(300);
    expect(racedReady).toBe(false);
    fs.rmSync(borrowPath, { force: true });
    await raced.ready;
    expect(raced.slot).toBe(0);
    await raced.release();
  } finally {
    lockSpy.mockRestore();
    fs.rmSync(borrowPath, { force: true });
  }
});
