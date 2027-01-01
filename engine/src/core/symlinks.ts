import fs from "node:fs";
import path from "node:path";

// Probe the actual volume. A checkout and its export may use different
// rules for matching case, even on the same machine.
export function pathKeyFor(root: string, name: string) {
  const original = fs.lstatSync(path.join(root, name));
  const variant = fs.lstatSync(path.join(root, name.toUpperCase()), { throwIfNoEntry: false });
  const folds = variant?.ino === original.ino && variant.dev === original.dev;
  return (file: string) => folds ? file.normalize().toLowerCase() : file;
}

export type LinkGraph = Map<string, { file: string; target: string }>;

// Resolve components in kernel traversal order. A link substitutes its target
// at the current physical parent *before* any remaining ".." components.
export function containedLink(file: string, target: string, graph: LinkGraph, keyOf: (file: string) => string, sourceDir = "") {
  // An exported subtree loses its repository parents. A link inside it must
  // never pop the source directory, even temporarily during expansion.
  const boundary = sourceDir && keyOf(file).startsWith(keyOf(sourceDir) + "/") ? sourceDir.split("/").length : 0;
  const parts = file.split("/").slice(0, -1);
  const split = (s: string) => s.split(process.platform === "win32" ? /[\\/]/ : "/");
  const relative = (s: string) => s && !s.includes("\0") && !path.isAbsolute(s) && !/^[a-z]:/i.test(s);
  if (!relative(target)) return false;
  const remaining = split(target).reverse();
  let links = 0;
  while (remaining.length) {
    const part = remaining.pop()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length <= boundary) return false;
      parts.pop();
      continue;
    }
    const link = graph.get(keyOf([...parts, part].join("/")));
    if (!link) parts.push(part);
    else {
      if (++links > 40 || !relative(link.target)) return false;
      remaining.push(...split(link.target).reverse());
    }
  }
  return true;
}
