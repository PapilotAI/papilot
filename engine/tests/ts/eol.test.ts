import { expect, it } from "vitest";
import { comparableLines, eolMatch, includesText, sameText, textWithEolOf, withEolOf } from "../../src/core/eol.ts";

it("compares Git's LF text with CRLF text on disk without changing line numbers", () => {
  expect(comparableLines(["a\r\n", "b\n", "c\r", "d"])).toEqual(["a", "b", "c", "d"]);
  expect(sameText(Buffer.from("a\r\nb\r\n"), Buffer.from("a\nb\n"))).toBe(true);
  expect(sameText(Buffer.from("a\r\nb\r\n"), Buffer.from("a\nc\n"))).toBe(false);
  expect(sameText(Buffer.from("a\r\n\0"), Buffer.from("a\n\0")), "binary content must match exactly").toBe(false);
  expect(sameText(null, Buffer.from(""))).toBe(false);
});

it("writes text in the line endings of the file it replaces", () => {
  expect(withEolOf(Buffer.from("a\nb\n"), Buffer.from("x\r\ny\r\n")).toString()).toBe("a\r\nb\r\n");
  expect(withEolOf(Buffer.from("a\nb\r\n"), Buffer.from("x\r\n")).toString()).toBe("a\r\nb\r\n");
  expect(withEolOf(Buffer.from("a\nb\n"), Buffer.from("x\ny\n")).toString()).toBe("a\nb\n");
  expect(withEolOf(Buffer.from("a\n\0"), Buffer.from("x\r\n")).toString(), "binary content stays").toBe("a\n\0");
  expect(textWithEolOf("a\r\nb", "x\ny")).toBe("a\nb");
});

it("matches a model's find text in a file with other line endings", () => {
  expect(eolMatch("a\r\nb\r\n", "a\nb", "a\nc")).toEqual({ find: "a\r\nb", replace: "a\r\nc" });
  expect(eolMatch("a\nb\n", "a\r\nb", "c\r\n")).toEqual({ find: "a\nb", replace: "c\n" });
  expect(eolMatch("a\r\nb\nc\n", "a\r\nb", "x").find, "text found as given is kept").toBe("a\r\nb");
  expect(includesText("a\r\nb\r\n", "a\nb")).toBe(true);
  expect(includesText("a\r\nb\r\n", "a\nc")).toBe(false);
});
