import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const crateDir = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(crateDir, "../../src/render/hayro-svg-notices.json");

const meta = JSON.parse(
  execFileSync(
    "cargo",
    [
      "metadata",
      "--format-version",
      "1",
      "--filter-platform",
      "wasm32-unknown-unknown",
      "--manifest-path",
      path.join(crateDir, "Cargo.toml"),
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  ),
);

const pkgs = new Map(meta.packages.map((p) => [p.id, p]));
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
const root = meta.resolve.root;

const visited = new Set();
function walk(id) {
  if (visited.has(id)) return;
  const pkg = pkgs.get(id);
  if (!pkg) return;
  // Skip compile-time proc-macro crates; only runtime crates are linked into the WASM binary.
  if (id !== root && pkg.targets.some((t) => t.kind.includes("proc-macro"))) return;
  visited.add(id);
  for (const dep of nodes.get(id)?.deps || []) {
    if (dep.dep_kinds.some((k) => k.kind === null)) walk(dep.pkg);
  }
}
walk(root);

function scanNotices(dir, prefix = "") {
  const result = [];
  for (const entry of fs
    .readdirSync(path.join(dir, prefix), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (["target", "tests", "benches", "examples"].includes(entry.name)) continue;
      result.push(...scanNotices(dir, rel));
    } else if (
      entry.isFile() &&
      /^(licen[cs]e|copying|notice|copyright)([._-]|$)/i.test(entry.name)
    ) {
      result.push({
        name: rel,
        text: fs.readFileSync(path.join(dir, ...rel.split("/")), "utf8").trim(),
      });
    }
  }
  return result;
}

const entries = [...visited]
  .filter((id) => id !== root)
  .map((id) => pkgs.get(id))
  .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
  .map((pkg) => {
    const dir = path.dirname(pkg.manifest_path);
    const notices = scanNotices(dir);
    if (!notices.length) {
      const authors = (pkg.authors || []).join(", ");
      notices.push({
        name: "Cargo.toml",
        text: `${pkg.name} ${pkg.version}\nLicense: ${pkg.license || ""}${authors ? `\nAuthors: ${authors}` : ""}`,
      });
    }
    const url =
      (pkg.repository && /^https?:\/\//.test(pkg.repository) ? pkg.repository : "") ||
      `https://crates.io/crates/${pkg.name}/${pkg.version}`;
    return {
      name: pkg.name,
      version: pkg.version,
      license: pkg.license || "",
      url,
      notices,
    };
  });

fs.writeFileSync(outPath, JSON.stringify(entries, null, 2) + "\n");
console.log(`Wrote ${entries.length} runtime WASM notices to ${path.relative(process.cwd(), outPath)}`);
