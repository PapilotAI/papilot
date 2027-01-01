import fs from "node:fs";
import path from "node:path";
import { afterEach, vi } from "vitest";
import { REFS, Repo } from "../../src/core/git.ts";
import { Fixture, METHOD, fakeRound } from "./helpers.ts";

// Read the current fixture because the reftable test replaces it after setting Git's environment.
export function syncFixture(current: () => Fixture) {
  afterEach(async () => { vi.restoreAllMocks(); await current().close(); });

  function setup() {
    const app = current().app();
    const task = app.tasks.create("target", "Target", [], ["paper"], true);
    const repo = new Repo(task.worktree);
    const refs = () => repo.text(["for-each-ref", REFS + "target/"]);
    return { app, repo, refs, root: task.worktree, sync: () => app.sync.sync(task.name) };
  }

  function receiverState(app: ReturnType<Fixture["app"]>, repo: Repo, file = METHOD) {
    return {
      bytes: current().read(file, repo.root),
      index: fs.readFileSync(path.resolve(repo.root, repo.text(["rev-parse", "--git-path", "index"]))),
      head: repo.rev("HEAD"),
      refs: repo.text(["for-each-ref", REFS]),
      task: app.tasks.get("target"),
    };
  }

  return { setup, receiverState };
}

export function skipMethod(repo: Repo, kind: string) {
  if (kind === "sparse") {
    repo.run(["sparse-checkout", "set", "--no-cone", "/paper/main.tex", "/.gitignore"]);
  } else {
    if (kind === "combined" || kind === "assume") repo.run(["update-index", "--assume-unchanged", METHOD]);
    if (kind !== "assume") repo.run(["update-index", "--skip-worktree", METHOD]);
    fs.unlinkSync(path.join(repo.root, METHOD));
  }
}

export async function acceptChanges(app: ReturnType<Fixture["app"]>) {
  const round = fakeRound(app, "target");
  await app.review.decide("target", {
    id: crypto.randomUUID(), action: "accept", round: round.number, changes: round.units.map(unit => unit.id),
  });
}
