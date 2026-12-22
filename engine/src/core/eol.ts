// Line endings. Git may store a text file with LF (under `core.autocrlf` or a
// `.gitattributes` `text`/`eol` rule) while the file on disk has CRLF, so the
// same text reaches Papilot in both forms: from Git (blobs, snapshots, build
// copies, task worktrees) and from disk or editors. Comparisons between the
// two ignore line endings, and text written to a file takes that file's.
import { same } from "./files.ts";

/** LF and CRLF counts and the dominant line ending; null without line breaks. */
export function eolInfo(data: Buffer) {
  let lf = 0, crlf = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a) {
      lf++;
      if (i > 0 && data[i - 1] === 0x0d) crlf++;
    }
  }
  return { lf, crlf, style: lf === 0 ? null : crlf * 2 >= lf ? ("\r\n" as const) : ("\n" as const) };
}
export function stripCrlf(data: Buffer): Buffer {
  if (!data.includes("\r\n")) return data;
  const out = Buffer.allocUnsafe(data.length);
  let len = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0d && i + 1 < data.length && data[i + 1] === 0x0a) continue;
    out[len++] = data[i];
  }
  return out.subarray(0, len);
}
// Called only on LF-normalized buffers from `stripCrlf`, so inserting CR before
// every LF also preserves a bare CR immediately before CRLF (`\r\r\n`).
export function toCrlf(data: Buffer): Buffer {
  let extra = 0;
  for (let i = 0; i < data.length; i++) if (data[i] === 0x0a) extra++;
  if (extra === 0) return data;
  const out = Buffer.allocUnsafe(data.length + extra);
  let len = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a) out[len++] = 0x0d;
    out[len++] = data[i];
  }
  return out;
}
/** Text that differs at most in its line endings. Binary content must match exactly. */
export function sameWithoutCrlf(a: Buffer, b: Buffer) {
  return !a.includes(0) && !b.includes(0) && same(stripCrlf(a), stripCrlf(b));
}
/** Equal content, or equal text up to line endings; a missing file equals only a missing file. */
export function sameText(a: Buffer | null, b: Buffer | null) {
  return a === null || b === null ? a === b : same(a, b) || sameWithoutCrlf(a, b);
}
/** `data` with the line endings of `like`, the file it is written over.
 *  Binary content, and text over a file without a dominant CRLF, stay as they are. */
export function withEolOf(data: Buffer, like: Buffer | null): Buffer {
  if (!like || data.includes(0) || like.includes(0) || eolInfo(like).style !== "\r\n") return data;
  return toCrlf(stripCrlf(data));
}
/** A string's lines, as `splitLines` or `split("\n")` gives them, without their
 *  line endings: only endings are dropped, so line numbers stay the same. */
export const comparableLines = (lines: string[]) => lines.map((line) => line.replace(/\r?\n?$/, ""));
export const sameLines = (a: string[], b: string[]) => a.length === b.length && a.every((line, index) => line === b[index]);
/** `text` with the line endings of `like`, the text it is matched in or written into. */
export function textWithEolOf(text: string, like: string) {
  const plain = text.replace(/\r\n/g, "\n");
  return like.includes("\r\n") && eolInfo(Buffer.from(like)).style === "\r\n" ? plain.replace(/\n/g, "\r\n") : plain;
}
/** A find/replace pair for `text`, from a model or another file that may use
 *  other line endings: `find` as given when `text` holds it, else in `text`'s
 *  line endings; `replace` always in `text`'s line endings. */
export function eolMatch(text: string, find: string, replace = "") {
  return { find: text.includes(find) ? find : textWithEolOf(find, text), replace: textWithEolOf(replace, text) };
}
/** Whether `text` holds `part`, as given or in `text`'s line endings. */
export const includesText = (text: string, part: string) => text.includes(eolMatch(text, part).find);
