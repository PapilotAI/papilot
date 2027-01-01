import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { App } from "../../src/server.ts";
import { Repo } from "../../src/core/git.ts";
import { diffUnits } from "../../src/core/changes.ts";
import { now, realPath } from "../../src/core/files.ts";
import type { Task } from "../../src/types.ts";
export const METHOD = "paper/sections/method.tex";
/** Put a Node-backed test command on a fixture's PATH, including on Windows. */
export function writeNodeCommand(bin: string, name: string, source: string) {
  const script = path.join(bin, name + ".cjs");
  fs.writeFileSync(script, source);
  if (process.platform === "win32")
    fs.writeFileSync(path.join(bin, name + ".cmd"), `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.cjs" %*\r\n`);
  else
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return script;
}
const lines = (prefix: string) =>
  Array.from({ length: 20 }, (_, i) => `${prefix} sentence ${i}.`).join("\n");
export const MAIN = String.raw`\documentclass{article}
\usepackage{hyperref}
\begin{document}
\section{Introduction}\label{sec:intro}
${lines("Intro")}
\input{sections/method}
\section{Conclusion}\label{sec:end}
We conclude.
\end{document}
`;
export const BODY = String.raw`\section{Method}
\label{sec:method}
${lines("Method")}
\subsection{Details}
\label{sec:details}
${lines("Detail")}
`;
export class Fixture {
  base = realPath(fs.mkdtempSync(path.join(os.tmpdir(), "papilot-ts-")));
  root = path.join(this.base, "repo");
  repo: Repo;
  apps: App[] = [];
  constructor() {
    fs.mkdirSync(this.root);
    this.repo = new Repo(this.root);
    this.repo.run(["init", "-q"]);
    this.repo.run(["config", "user.name", "Test"]);
    this.repo.run(["config", "user.email", "test@localhost"]);
    this.repo.run(["config", "core.autocrlf", "false"]);
    this.write("paper/main.tex", MAIN);
    this.write(METHOD, BODY);
    this.write(".gitignore", "*.aux\n");
    this.repo.run(["add", "."]);
    this.repo.run(["commit", "-qm", "initial"]);
  }
  write(file: string, text: string | Buffer, root = this.root) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  read(file: string, root = this.root) {
    return fs.readFileSync(path.join(root, file), "utf8");
  }
  divergeMethod() {
    const other = this.repo.commitWith("HEAD", { [METHOD]: Buffer.from("other\n") }, "Other method");
    this.repo.updateRef("refs/heads/other", other);
    this.write(METHOD, "ours\n");
    this.repo.run(["commit", "-qm", "Our method", "--", METHOD]);
  }
  edit(task: Task, file: string, old: string, next: string) {
    const text = this.read(file, task.worktree);
    if (!text.includes(old)) throw new Error("Missing edit: " + old);
    this.write(file, text.replace(old, next), task.worktree);
  }
  app() {
    const app = new App(this.root);
    app.url = "http://127.0.0.1:9";
    this.apps.push(app);
    return app;
  }
  async close() {
    for (const app of this.apps) await app.close();
    await fs.promises.rm(this.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch((error) => {
      // Windows can hold a file in the temporary folder for a moment after git
      // exits. Removing it is not what any test checks.
      if (process.platform !== "win32" || !["EPERM", "EBUSY"].includes(error?.code)) throw error;
      console.warn(`Could not remove ${this.base}: ${error.message}`);
    });
  }
}
/** Keeps `folder` from being deleted, as another program can: on Windows a
 *  process uses it as its working directory; elsewhere a read-only folder
 *  inside it holds a file. Resolves to the function that lets go. */
export async function holdFolder(folder: string): Promise<() => Promise<void>> {
  if (process.platform === "win32") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: folder, stdio: "ignore", windowsHide: true });
    await once(child, "spawn");
    return async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, "close");
      child.kill();
      await closed;
    };
  }
  if (process.getuid?.() === 0) throw new Error("Run the tests as an ordinary user: root ignores folder permissions.");
  const held = path.join(folder, "held");
  fs.mkdirSync(held);
  fs.writeFileSync(path.join(held, "file"), "Kept until released.");
  fs.chmodSync(held, 0o555);
  return async () => { if (fs.existsSync(held)) fs.chmodSync(held, 0o755); };
}
export function fakeRound(app: App, name: string) {
  const task = app.tasks.get(name),
    after = app.tasks.snapshot(task),
    before = task.accepted,
    number = (app.review.latestRound(name)?.number ?? 0) + 1,
    units = diffUnits(app.repo, before, after);
  app.store.execute(
    "INSERT INTO rounds(task,number,before,after,units,summary,created) VALUES(?,?,?,?,?,?,?)",
    name,
    number,
    before,
    after,
    JSON.stringify(units),
    JSON.stringify({ warnings: [], targets: [], builds: [] }),
    now(),
  );
  return app.review.round(name, number);
}
