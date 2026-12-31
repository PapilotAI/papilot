// Building the author's own manuscript with the ignored files it needs.
// Which those are is only known once a build has looked for them, so the
// manuscript is compiled until a build's local inputs are the ones its own
// lookups name. Comparisons also discover files only their versions read.
import { Builder, BuildError, recordsLookups } from "./build.ts";
import type { Project } from "./config.ts";
import type { Repo } from "./git.ts";
import { LocalInputsChanged, eligible, localInputs, readLookedFor, resolveLocalInputs, type LocalInputs, type Lookups } from "./local-inputs.ts";
import type { BuildInfo } from "../types.ts";

export interface LocalBuild {
  /** The build, or the error it failed with. */
  build: BuildInfo | null;
  error: BuildError | null;
  /** The local inputs it compiled with. */
  locals: LocalInputs;
  /** What it looked for, when it recorded that. */
  lookups: Lookups | null;
  /** Whether it is the paper as the author's folder has it: its local
   *  inputs are those its own lookups name. Otherwise no build was, and
   *  this one stands in for it. */
  settled: boolean;
  /** The names to watch from here on: what it looked for, with what it was
   *  started from when it failed. None where builds do not record what they
   *  look for. */
  names: readonly string[];
  /** The id of the local inputs among those names when the build ended:
   *  while the folder gives the same, this build is the latest there is. */
  current: string;
}
/** Start from the last comparison's lookups, or the manuscript's if new. */
export const manuscriptLocalInputs = async (repo: Repo, project: Project, names?: readonly string[]) =>
  (await recordsLookups(project)) ? resolveLocalInputs(repo, project, names ?? readLookedFor(project)) : localInputs([]);

/** Both sides have to use the same local files, including ones only the
 *  older version or a proposed edit reads. Reuse the actual comparison
 *  builds (including chapter builds) to discover them. A failed compilation
 *  can be the first one to ask for a file. */
export async function comparisonBuilds(builder: Builder, compile: (builder: Builder, force: boolean) => Promise<PromiseSettledResult<BuildInfo>[]>) {
  const read = new Map(builder.locals?.files.map(file => [file.path, file.hash]));
  const seen = new Set<string>();
  let force = false;
  for (;;) {
    const builds = await compile(builder, force);
    if (!builder.locals || !await builder.records()) return { builder, builds };
    // A cancelled or interrupted operation must not start another build.
    if (builds.some(result => result.status === "rejected" && !(result.reason instanceof BuildError))) return { builder, builds };
    const failed = builds.some(result => result.status === "rejected");
    const lists = await Promise.all(builds.map(result => result.status === "fulfilled"
      ? builder.lookups(result.value)
      : result.reason instanceof BuildError ? result.reason.lookups : null));
    // Continued builds can remember a dependency that this revision no
    // longer reads. Resolve that uncertainty before changing the input set.
    if (!force && ((!failed && lists.some(list => !list))
      || (await eligible(builder.repo, builder.project, lists.flatMap(list => list ? [...list.undecided, ...list.inherited] : []))).length)) {
      force = true;
      continue;
    }
    if (!lists.some(Boolean)) return { builder, builds };
    const names = new Set(lists.flatMap(list => list?.names ?? []));
    if (failed || lists.some(list => !list))
      for (const file of builder.locals.files) names.add(file.path);
    const lookups = [...names].sort();
    const next = await resolveLocalInputs(builder.repo, builder.project, lookups, read);
    if (next.id === builder.locals.id) return { builder, builds, lookups };
    if (seen.has(next.id)) throw new BuildError("The comparison could not determine which local files the documents use.");
    seen.add(builder.locals.id);
    builder = new Builder(builder.project, builder.repo, next);
    force = false;
  }
}
/** Builds `rev`, starting from the names an earlier build looked for.
 *  A local input that changes while it is compiled with stops the build:
 *  the whole operation then runs once more, with the folder as it is by
 *  then, and a file that still changes is reported (LocalInputsChanged).
 *  `known` is told the names found so far. An operation that fails without
 *  a build to report, as for a file that cannot be read, leaves those to
 *  watch and to start from again. */
export async function buildWithLocalInputs(project: Project, repo: Repo, rev: string, names: readonly string[], options: NonNullable<Parameters<Builder["build"]>[3]> = {}, known?: (names: readonly string[]) => void, shared?: Map<string, string>): Promise<LocalBuild> {
  try {
    return await discover(project, repo, rev, names, options, known, shared);
  } catch (error) {
    if (shared || !(error instanceof LocalInputsChanged)) throw error;
    return discover(project, repo, rev, names, options, known);
  }
}
async function discover(project: Project, repo: Repo, rev: string, names: readonly string[], options: NonNullable<Parameters<Builder["build"]>[3]>, known?: (names: readonly string[]) => void, read = new Map<string, string>()): Promise<LocalBuild> {
  // One operation reads each file once: its builds agree on the contents.
  const recording = await recordsLookups(project);
  // `from` are the names the local inputs of the next build were found among.
  let from = recording ? names : [];
  known?.(from);
  let locals = await resolveLocalInputs(repo, project, from, read), force = Boolean(options.force), again = false;
  const seen = new Set([locals.id]);
  for (;;) {
    const builder = new Builder(project, repo, locals);
    let build: BuildInfo | null = null, error: BuildError | null = null, lookups: Lookups | null;
    try {
      build = await builder.build(rev, ["full"], null, { ...options, force });
      // A build kept from when the compiler recorded its lookups is found
      // again under the same key: what it looked for then no longer counts.
      lookups = recording ? await builder.lookups(build) : null;
    } catch (failure) {
      if (!(failure instanceof BuildError)) throw failure;
      error = failure;
      lookups = (recording && failure.lookups) || null;
    }
    // A build that failed may not have come to look for every file: the
    // names it was started from stay with those it found.
    const looked = lookups && (error ? [...new Set([...from, ...lookups.names])].sort() : lookups.names);
    if (looked) known?.(looked);
    const next = looked && await resolveLocalInputs(repo, project, looked, read),
      result = { build, error, locals, lookups, names: looked ?? from, current: next?.id ?? locals.id };
    // A failure that never came to look for files has nothing to add, and
    // neither has a compiler that does not record what it looks for.
    if (!next && (error || !recording)) return { ...result, settled: true };
    // The build cannot tell: its record is missing or cut off; it wrote a
    // file the author's folder has by name without showing whether it
    // replaces one; or it has a file's name from the build it continued and
    // did not look for the file itself, as when the last \input of it was
    // removed. Compiled anew, not from the cache, it can.
    if (!next || (await eligible(repo, project, [...lookups!.undecided, ...lookups!.inherited])).length) {
      if (again) return { ...result, settled: false };
      again = force = true;
      continue;
    }
    if (next.id === locals.id) return { ...result, settled: true };
    // The same files again, and no build agreed with them: a document that
    // reads a file only when it is absent never will.
    if (seen.has(next.id)) return { ...result, settled: false };
    seen.add(next.id);
    from = looked!;
    locals = next;
    again = false;
    force = Boolean(options.force);
  }
}
