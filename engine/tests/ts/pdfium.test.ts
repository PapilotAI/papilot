import { PDFDocument, PDFName, PDFString, degrees } from "pdf-lib";
import { afterEach, expect, it } from "vitest";
import { pdfBytes, type Resources } from "../pdf.ts";
import { PdfDocument } from "../../src/render/pdf.ts";
import { paintChanges } from "../../src/render/paint.ts";

const documents: PdfDocument[] = [];
afterEach(() => documents.splice(0).forEach((doc) => doc.close()));

function pdf(content: string, resources?: Resources) {
  const doc = new PdfDocument(
    pdfBytes([content], [300, 300], "Helvetica", resources),
  );
  documents.push(doc);
  return doc;
}

it("keeps one selectable glyph per UTF-16 pair and per ligature cluster", () => {
  const doc = pdf("BT /F 16 Tf 30 200 Td (AB) Tj ET", (ctx) => ({
    Font: {
      F: {
        Type: "Font",
        Subtype: "Type1",
        BaseFont: "Helvetica",
        ToUnicode: ctx.register(
          ctx.stream(`begincmap
1 begincodespacerange
<00> <FF>
endcodespacerange
2 beginbfchar
<41> <D835DC39>
<42> <006600660069>
endbfchar
endcmap`),
        ),
      },
    },
  }));
  const page = doc.page(0);
  expect(page.lines[0].chars.map((c) => c.text)).toEqual(["𝐹", "ffi"]);
  expect(page.lines[0].chars[0]).toMatchObject({ origin: [30, 100], size: 16 });
  expect(page.search("ffi")).toEqual([page.lines[0].chars[1].rect]);
  expect(page.search("𝐹")).toEqual([page.lines[0].chars[0].rect]);
});

it("retains a painted symbol whose font maps code 040 to no Unicode text", () => {
  const symbol = (width: number) =>
    pdf(String.raw`BT /M 20 Tf 30 200 Td (\040) Tj ET`, (ctx) => ({
      Font: {
        M: {
          Type: "Font",
          Subtype: "Type3",
          Name: "M",
          FontBBox: [0, 0, 500, 900],
          FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: {
            delimiter: ctx.register(
              ctx.stream(`500 0 d0 0 0 ${width} 900 re f`),
            ),
          },
          Encoding: { Type: "Encoding", Differences: [32, "delimiter"] },
          FirstChar: 32,
          LastChar: 32,
          Widths: [500],
          Resources: {},
        },
      },
    })).page(0);
  const left = symbol(200),
    right = symbol(400);
  expect(left.text().trim()).toBe("�");
  expect(left.textInk).toHaveLength(1);
  expect(left.lines[0].chars[0].appearance).not.toBe(
    right.lines[0].chars[0].appearance,
  );
});

it("keeps adjacent columns separate on shared baselines", () => {
  const page = pdf(
    [240, 220, 200]
      .map(
        (y) =>
          `BT /F 9 Tf 30 ${y} Td (one two three four five) Tj ET BT /F 9 Tf 165 ${y} Td (six seven eight nine ten) Tj ET`,
      )
      .join("\n"),
  ).page(0);
  expect(page.twoColumns).toBe(true);
  expect(page.lines.map((line) => page.column(line.rect))).toEqual([
    0, 1, 0, 1, 0, 1,
  ]);
});

it("isolates repeated nested Form placements and restores their visibility", () => {
  const scene = (color: string) =>
    pdf(
      "q 1 0 0 1 20 50 cm /Outer Do Q q 1 0 0 1 160 50 cm /Outer Do Q",
      (ctx) => {
        const inner = ctx.register(
          ctx.stream(color + " rg 0 0 10 20 re f", {
            Type: "XObject",
            Subtype: "Form",
            BBox: [0, 0, 10, 20],
            Resources: {},
          }),
        );
        const outer = ctx.register(
          ctx.stream("q 2 0 0 1 5 10 cm /Inner Do Q", {
            Type: "XObject",
            Subtype: "Form",
            BBox: [0, 0, 30, 40],
            Resources: { XObject: { Inner: inner } },
          }),
        );
        return { XObject: { Outer: outer } };
      },
    );
  const old = scene("1 0 0"),
    next = scene("0 0 1"),
    before = old.page(0).png();
  const changes = paintChanges(old, next);
  expect(changes.map((effect) => effect.before[0].clip)).toEqual([
    [24, 219, 46, 241],
    [164, 219, 186, 241],
  ]);
  expect(old.page(0).png()).toEqual(before);
  expect(paintChanges(old, next)).toEqual(changes);
});

it("fingerprints shading through a soft mask and a text clip", () => {
  const scene = (glyph: string, coverage: number, end: number[]) =>
    pdf(
      `q BT /F 64 Tf 7 Tr 50 150 Td (${glyph}) Tj ET /G gs /Sh sh Q`,
      (ctx) => {
        const mask = ctx.register(
          ctx.stream(`${coverage} g 0 0 300 300 re f`, {
            Type: "XObject",
            Subtype: "Form",
            BBox: [0, 0, 300, 300],
            Resources: {},
            Group: { S: "Transparency", CS: "DeviceRGB", I: true },
          }),
        );
        return {
          ExtGState: { G: { SMask: { S: "Luminosity", G: mask } } },
          Shading: {
            Sh: {
              ShadingType: 2,
              ColorSpace: "DeviceRGB",
              Coords: [0, 0, 100, 0],
              Extend: [true, true],
              Function: {
                FunctionType: 2,
                Domain: [0, 1],
                C0: [1, 0, 0],
                C1: end,
                N: 1,
              },
            },
          },
        };
      },
    );
  const blue = [0, 0, 1],
    green = [0, 1, 0],
    base = scene("A", 1, blue);
  expect(paintChanges(base, scene("B", 1, blue))).toHaveLength(1);
  expect(paintChanges(base, scene("A", 0.5, blue))).toHaveLength(1);
  expect(paintChanges(base, scene("A", 1, green))).toHaveLength(1);
  expect(paintChanges(scene("A", 0, blue), scene("B", 0, green))).toEqual([]);
});

it("places named bookmarks and text in the rotated crop box", async () => {
  const source = await PDFDocument.create(),
    page = source.addPage([310, 420]),
    ctx = source.context;
  page.setCropBox(10, 20, 300, 400);
  page.setRotation(degrees(90));
  page.drawText("Testing", { x: 40, y: 250, size: 14 });
  const name = PDFString.of("my name"),
    dest = ctx.register(ctx.obj([page.ref, "XYZ", 40, 250, null])),
    item = ctx.register(ctx.obj({ Title: PDFString.of("Test"), Dest: name }));
  source.catalog.set(
    PDFName.of("Names"),
    ctx.obj({ Dests: { Names: [name, dest] } }),
  );
  source.catalog.set(
    PDFName.of("Outlines"),
    ctx.obj({ Count: 1, First: item, Last: item }),
  );
  source.catalog.set(
    PDFName.of("PageLabels"),
    ctx.obj({ Nums: [0, { S: "r" }] }),
  );
  const doc = new PdfDocument(await source.save());
  documents.push(doc);
  expect(doc.pageLabel(0)).toBe("i");
  expect(doc.outline).toEqual([
    {
      title: "Test",
      name: "my name",
      uri: "#nameddest=my%20name",
      level: 1,
      page: 0,
      y: 30,
    },
  ]);
  expect(doc.destination(doc.outline[0].uri)).toEqual({
    page: 0,
    x: 230,
    y: 30,
  });
  const printed = doc.page(0);
  expect(printed.bounds).toEqual([0, 0, 400, 300]);
  expect(printed.text()).toBe("Testing");
  const rect = printed.search("Testing")[0];
  expect(printed.raster(rect, 2, true).pixels.some((v) => v < 100)).toBe(true);
});
