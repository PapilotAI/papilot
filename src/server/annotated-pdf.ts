import fs from 'node:fs';
import path from 'node:path';
import fontkit, { type Font } from '@pdf-lib/fontkit';
import { PDFArray, PDFDict, PDFDocument, PDFName, type PDFFont, type PDFObject, type PDFPage } from 'pdf-lib';
import { GROUP_COLORS, canonicalGroup, type NoteGroup } from '../note-groups.ts';

type Rect = [number, number, number, number];
// A note as the export draws it. Rectangles are fractions of the page, as the
// PDF view stores them; a note without rects marks a region.
export interface ExportNote { page: number; rect: Rect; rects?: Rect[]; comment: string; group?: NoteGroup; review?: boolean; author?: string; strike?: boolean }

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255) as Rgb;
const PANEL = rgb('#f7f6f3'), DIVIDER = rgb('#e4e1da'), CARD = rgb('#ffffff'), CARD_LINE = rgb('#e2dfd8');
const TEXT = rgb('#1c1c1c'), AUTHOR = rgb('#6b6b6b');
// The PDF view's colours: blue for a personal note, amber for an AI finding,
// and each colour group's own swatch, with dark ink on yellow.
function colors(note: ExportNote) {
  if (note.strike) return { mark: rgb('#dc2626'), tag: rgb('#dc2626'), ink: rgb('#ffffff') };
  if (note.group) {
    const group = canonicalGroup(note.group), color = rgb(GROUP_COLORS[group]);
    return { mark: color, tag: color, ink: rgb(group === 'yellow' ? '#422f00' : '#ffffff') };
  }
  if (note.review) return { mark: rgb('#d97706'), tag: rgb('#92400e'), ink: rgb('#ffffff') };
  return { mark: rgb('#2563eb'), tag: rgb('#2563eb'), ink: rgb('#ffffff') };
}

type Style = 'regular' | 'bold';
const systemFonts = process.platform === 'darwin' ? [
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  '/System/Library/Fonts/STHeiti Light.ttc',
  '/System/Library/Fonts/AppleSDGothicNeo.ttc',
] : process.platform === 'win32' ? [
  'arial.ttf', 'msyh.ttc', 'simsun.ttc', 'meiryo.ttc', 'malgun.ttf',
].map(name => path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', name)) : [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc',
];

interface Face { name: string; font: PDFFont; source: Font }
interface CffTable { length: number; isCIDFont: boolean; fdForGlyph(id: number): number }
class Type {
  readonly faces: Face[] = [];
  private fallback = new Map<string, Face>();
  async load(pdf: PDFDocument, notes: ExportNote[]) {
    const embed = async (data: Buffer, source: Font, chars: string[] = []) => {
      // A TTC is a collection. pdf-lib needs the individual face for subsetting.
      pdf.registerFontkit({ create: () => source });
      const font = await pdf.embedFont(data, { subset: true, features: { liga: false, clig: false } });
      // fontkit 1.1.1 writes the CFF table length into the one-byte offSize
      // field. Use four-byte offsets so PDF readers accept the subset.
      const cff = (source as Font & { 'CFF '?: CffTable })['CFF '];
      if (cff) cff.length = 4;
      if (cff?.isCIDFont) {
        // Its CID subsetter assigns each glyph to the last font dictionary
        // it encountered. Register glyphs in dictionary order before drawing.
        const fd = (char: string) => cff.fdForGlyph(source.glyphForCodePoint(char.codePointAt(0)!).id);
        font.encodeText(chars.sort((a, b) => fd(a) - fd(b)).join(''));
      }
      const face = { name: 'Ppl' + this.faces.length, font, source };
      this.faces.push(face);
      return face;
    };
    const missing = new Set<string>();
    for (const style of ['Regular', 'Bold']) {
      const data = await fs.promises.readFile(new URL(`../web/fonts/TeXGyrePagellaX-${style}.otf`, import.meta.url));
      const { source } = await embed(data, fontkit.create(data));
      for (const note of notes) for (const char of (style === 'Regular' ? note.comment : note.author || '')) {
        if (!/\s/u.test(char) && !source.hasGlyphForCodePoint(char.codePointAt(0)!)) missing.add(char);
      }
    }
    for (const file of systemFonts) {
      if (!missing.size) break;
      if (!fs.existsSync(file)) continue;
      const data = await fs.promises.readFile(file);
      const parsed = fontkit.create(data) as Font | { fonts: Font[] };
      const source = 'fonts' in parsed ? parsed.fonts[0] : parsed;
      const covered = [...missing].filter(char => source.hasGlyphForCodePoint(char.codePointAt(0)!));
      if (!covered.length) continue;
      const face = await embed(data, source, covered);
      for (const char of covered) { this.fallback.set(char, face); missing.delete(char); }
    }
  }
  runs(text: string, style: Style) {
    const primary = this.faces[style === 'regular' ? 0 : 1];
    const runs: { face: Face; text: string }[] = [];
    for (const char of text) {
      const face = primary.source.hasGlyphForCodePoint(char.codePointAt(0)!) ? primary : this.fallback.get(char);
      let run = runs.at(-1);
      if (!run || run.face !== (face || primary)) runs.push(run = { face: face || primary, text: '' });
      run.text += face ? char : '?';
    }
    return runs;
  }
  width(text: string, style: Style, size: number) {
    return this.runs(text, style).reduce((sum, run) => sum + run.face.font.widthOfTextAtSize(run.text, size), 0);
  }
  // Wraps at spaces, and between any two CJK characters, keeping closing
  // punctuation on its line.
  wrap(text: string, width: number) {
    const lines: string[] = [];
    for (const paragraph of text.replace(/\r\n?/g, '\n').split('\n')) {
      const tokens: string[] = [];
      for (const char of paragraph) {
        const last = tokens[tokens.length - 1];
        if (/\s/.test(char)) { if (last !== ' ') tokens.push(' '); }
        else if (WIDE.test(char)) tokens.push(char);
        else if (CLOSING.test(char) && last && last !== ' ') tokens[tokens.length - 1] += char;
        else if (last && last !== ' ' && !WIDE.test(last.slice(-1))) tokens[tokens.length - 1] += char;
        else tokens.push(char);
      }
      let line = '';
      const push = () => { lines.push(line.trimEnd()); line = ''; };
      for (const token of tokens) {
        if (token === ' ') { if (line) line += ' '; continue; }
        if (this.width(line + token, 'regular', COMMENT) <= width) { line += token; continue; }
        if (line.trim()) push();
        // A word wider than the card breaks between letters.
        for (const char of token) {
          if (line && this.width(line + char, 'regular', COMMENT) > width) push();
          line += char;
        }
      }
      if (line.trim() || !lines.length || paragraph.trim()) push();
    }
    while (lines.length > 1 && !lines[lines.length - 1]) lines.pop();
    return lines;
  }
  // Shortening a crowded card only changes its last visible line.
  shorten(lines: string[], width: number, maxLines: number) {
    if (lines.length <= maxLines) return lines;
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1].trimEnd();
    while (last && this.width(last + '…', 'regular', COMMENT) > width) last = [...last].slice(0, -1).join('').trimEnd();
    kept[maxLines - 1] = last + '…';
    return kept;
  }
}
const WIDE = /[ᄀ-ᇿ⺀-⿿　-ヿ㄀-ㇿ㈀-鿿가-힯豈-﫿︰-﹏＀-￯]/u;
const CLOSING = /[，。、！？；：）」』】〉》”’,.!?;:)\]}%]/u;

// Content stream drawing in displayed page space: points, origin at the page's
// top-left corner, y growing downward.
class Canvas {
  private ops: string[] = [];
  private state = '';
  constructor(private type: Type) {}
  private n = (value: number) => (Math.round(value * 1000) / 1000).toString();
  private fill(color: Rgb) { this.ops.push(`${color.map(this.n).join(' ')} rg`); }
  private stroke(color: Rgb) { this.ops.push(`${color.map(this.n).join(' ')} RG`); }
  gs(name: string) { if (this.state !== name) { this.ops.push(`/${name} gs`); this.state = name; } }
  rect(x: number, y: number, w: number, h: number, color: Rgb) { this.fill(color); this.ops.push(`${this.n(x)} ${this.n(y)} ${this.n(w)} ${this.n(h)} re f`); }
  private rounded(x: number, y: number, w: number, h: number, r: number) {
    r = Math.min(r, w / 2, h / 2);
    const k = r * 0.4477, n = this.n;
    this.ops.push(`${n(x + r)} ${n(y)} m ${n(x + w - r)} ${n(y)} l ${n(x + w - k)} ${n(y)} ${n(x + w)} ${n(y + k)} ${n(x + w)} ${n(y + r)} c`
      + ` ${n(x + w)} ${n(y + h - r)} l ${n(x + w)} ${n(y + h - k)} ${n(x + w - k)} ${n(y + h)} ${n(x + w - r)} ${n(y + h)} c`
      + ` ${n(x + r)} ${n(y + h)} l ${n(x + k)} ${n(y + h)} ${n(x)} ${n(y + h - k)} ${n(x)} ${n(y + h - r)} c`
      + ` ${n(x)} ${n(y + r)} l ${n(x)} ${n(y + k)} ${n(x + k)} ${n(y)} ${n(x + r)} ${n(y)} c h`);
  }
  roundRect(x: number, y: number, w: number, h: number, r: number, fill: Rgb | null, line?: { color: Rgb; width: number }) {
    this.rounded(x, y, w, h, r);
    if (fill) this.fill(fill);
    if (line) { this.stroke(line.color); this.ops.push(`${this.n(line.width)} w`); }
    this.ops.push(fill && line ? 'B' : fill ? 'f' : 'S');
  }
  line(points: [number, number][], color: Rgb, width: number, curve = false) {
    this.stroke(color); this.ops.push(`${this.n(width)} w 1 J`);
    const [[x0, y0], ...rest] = points;
    let path = `${this.n(x0)} ${this.n(y0)} m`;
    if (curve && rest.length === 3) path += ` ${rest.flat().map(this.n).join(' ')} c`;
    else for (const [x, y] of rest) path += ` ${this.n(x)} ${this.n(y)} l`;
    this.ops.push(path + ' S');
  }
  text(text: string, x: number, baseline: number, style: Style, size: number, color: Rgb) {
    this.fill(color);
    this.ops.push(`BT 1 0 0 -1 ${this.n(x)} ${this.n(baseline)} Tm`);
    for (const { face, text: value } of this.type.runs(text, style)) this.ops.push(`/${face.name} ${this.n(size)} Tf ${face.font.encodeText(value)} Tj`);
    this.ops.push('ET');
  }
  // A number in a pill, centred on (x, y).
  badge(label: string, x: number, y: number, size: number, fill: Rgb, ink: Rgb) {
    const font = size * 0.6, width = Math.max(size, this.type.width(label, 'bold', font) + size * 0.62);
    this.roundRect(x - width / 2, y - size / 2, width, size, size / 2, fill);
    this.text(label, x - this.type.width(label, 'bold', font) / 2, y + font * 0.355, 'bold', font, ink);
    return width;
  }
  toString() { return this.ops.join('\n'); }
}

interface Card { note: ExportNote; number: number; anchor: number; colors: ReturnType<typeof colors>; comment: string[]; author: string; top: number; height: number; cut: boolean }

// Card typography, in points. The badge sits on the card's first row, the
// author's name when there is one.
const PAD = 7, COMMENT = 8.6, LEADING = 11.6, AUTHOR_SIZE = 7.4, GAP = 6, BADGE = 12, MAX_LINES = 24;
const cardHeight = (lines: number, author: boolean) => PAD * 2 + ((author ? 1 : 0) + lines) * LEADING;

// Cards sit beside their marks, pushed apart where they would overlap and
// shortened, longest first, when a page has more comments than its margin can
// hold. Shortened comments are printed in full at the end of the document.
function layout(cards: Card[], top: number, bottom: number, type: Type, textWidth: number) {
  const fits = () => cards.reduce((sum, card) => sum + card.height, 0) + GAP * Math.max(0, cards.length - 1) <= bottom - top;
  while (!fits()) {
    const longest = cards.reduce((a, b) => b.comment.length > a.comment.length ? b : a);
    if (longest.comment.length <= 1) break;
    longest.comment = type.shorten(longest.comment, textWidth, longest.comment.length - 1);
    longest.height = cardHeight(longest.comment.length, Boolean(longest.author));
    longest.cut = true;
  }
  let next = top;
  for (const card of cards) { card.top = Math.max(card.anchor - PAD - LEADING / 2, next); next = card.top + card.height + GAP; }
  let limit = bottom;
  for (const card of [...cards].reverse()) { card.top = Math.max(top, Math.min(card.top, limit - card.height)); limit = card.top - GAP; }
}

type Matrix = [number, number, number, number, number, number];
const apply = (m: Matrix | number[], x: number, y: number) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
const bounds = (m: Matrix | number[], [x0, y0, x1, y1]: number[]) => {
  const points = [apply(m, x0, y0), apply(m, x1, y0), apply(m, x0, y1), apply(m, x1, y1)];
  return [Math.min(...points.map(p => p[0])), Math.min(...points.map(p => p[1])), Math.max(...points.map(p => p[0])), Math.max(...points.map(p => p[1]))] as Rect;
};
// Map the displayed crop (CropBox intersected with MediaBox) back to PDF space.
function geometry(page: PDFPage) {
  const crop = page.getCropBox(), media = page.getMediaBox();
  const x = Math.max(crop.x, media.x), y = Math.max(crop.y, media.y);
  const width = Math.max(0, Math.min(crop.x + crop.width, media.x + media.width) - x);
  const height = Math.max(0, Math.min(crop.y + crop.height, media.y + media.height) - y);
  const rotation = (page.getRotation().angle % 360 + 360) % 360;
  const toPdf: Matrix = rotation === 90 ? [0, 1, 1, 0, x, y]
    : rotation === 180 ? [-1, 0, 0, 1, x + width, y]
    : rotation === 270 ? [0, -1, -1, 0, x + width, y + height]
    : [1, 0, 0, -1, x, y + height];
  return rotation % 180 ? { w: height, h: width, toPdf } : { w: width, h: height, toPdf };
}

// Returns a copy of the PDF with every note drawn on its page: marks over the
// text, and the comment in a numbered card in a panel added to the right of
// the page, joined to its mark's height. Links, bookmarks and text stay as
// they were; notes without a comment are drawn as marks only. The marks show
// what each comment is about, so cards do not repeat the quote.
export async function annotatePdf(input: Uint8Array, notes: ExportNote[]): Promise<Uint8Array> {
  if (!notes.length) return input;
  const pdf = await PDFDocument.load(input, { updateMetadata: false }), count = pdf.getPageCount();
  const placed = notes.filter(note => Number.isInteger(note.page) && note.page >= 0 && note.page < count);
  if (!placed.length) return input;
  const first = (note: ExportNote) => (note.rects?.length ? note.rects : [note.rect])[0];
  const middle = (note: ExportNote) => (first(note)[1] + first(note)[3]) / 2;
  // Numbers follow reading order: page, then line, then left to right.
  const commented = placed.filter(note => note.comment.trim()).sort((a, b) => a.page - b.page || (Math.abs(middle(a) - middle(b)) > 0.006 ? middle(a) - middle(b) : first(a)[0] - first(b)[0]));
  const type = new Type();
  if (commented.length) await type.load(pdf, commented);
  const numbers = new Map(commented.map((note, index) => [note, index + 1]));
  const pages = new Map<number, ExportNote[]>();
  for (const note of placed) pages.set(note.page, [...(pages.get(note.page) || []), note]);
  // Every page gets the same panel so the pages stay one width in a viewer.
  const { w: firstWidth, h: firstHeight } = geometry(pdf.getPage(0));
  const panel = Math.round(Math.min(300, Math.max(210, firstWidth * 0.4)));
  const states = { mark: 'PplMark', box: 'PplBox', link: 'PplLink', solid: 'PplSolid' };

  // Draw every page's marks and cards.
  const drawn: { index: number; canvas: Canvas; toPdf: Matrix; box: Rect; cut: { card: Card; rect: Rect }[] }[] = [];
  for (let index = 0; index < count; index++) {
    const { w, h, toPdf } = geometry(pdf.getPage(index));
    const canvas = new Canvas(type);
    canvas.gs(states.solid);
    canvas.rect(w, 0, panel, h, PANEL);
    canvas.rect(w, 0, 0.6, h, DIVIDER);
    const list = pages.get(index) || [];
    // Marks first, under every tag and line.
    for (const note of list) {
      const color = colors(note).mark;
      // A deletion is struck through, as a proofreader would, not highlighted.
      if (note.strike && note.rects?.length) {
        canvas.gs(states.solid);
        for (const [a, b, c, d] of note.rects) canvas.rect(a * w, (b + (d - b) * 0.54) * h - 0.6, (c - a) * w, 1.2, color);
      } else if (note.rects?.length) {
        canvas.gs(states.mark);
        for (const [a, b, c, d] of note.rects) canvas.rect(a * w, b * h - 0.4, (c - a) * w, (d - b) * h + 0.8, color);
      } else {
        const [a, b, c, d] = note.rect;
        canvas.gs(states.box); canvas.roundRect(a * w, b * h, (c - a) * w, (d - b) * h, 2.5, color);
        canvas.gs(states.solid); canvas.roundRect(a * w, b * h, (c - a) * w, (d - b) * h, 2.5, null, { color, width: 1.1 });
      }
    }
    const cardX = w + 20, cardWidth = panel - 32, textX = cardX + PAD + BADGE + 5, textWidth = cardX + cardWidth - PAD - textX;
    const cards: Card[] = list.filter(note => numbers.has(note)).sort((a, b) => numbers.get(a)! - numbers.get(b)!).map(note => {
      // A text mark's card meets its first line; a region's meets its top edge.
      const [, top, , bottom] = first(note), anchor = note.rects?.length ? (top + bottom) / 2 * h : Math.min((top + bottom) / 2 * h, top * h + 9);
      const all = type.wrap(note.comment.trim(), textWidth), comment = type.shorten(all, textWidth, MAX_LINES);
      const author = note.author?.trim() || '';
      return { note, number: numbers.get(note)!, anchor, colors: colors(note), author, comment, top: 0, height: cardHeight(comment.length, Boolean(author)), cut: all.length > MAX_LINES };
    });
    layout(cards, 16, h - 16, type, textWidth);
    // A dot on the margin's edge at the mark's height, joined to its card;
    // the number appears once, on the card.
    for (const card of cards) {
      const badgeY = card.top + PAD + LEADING / 2, to = cardX;
      canvas.gs(states.link);
      canvas.line([[w, card.anchor], [w + (to - w) * 0.55, card.anchor], [to - (to - w) * 0.45, badgeY], [to, badgeY]], card.colors.tag, 0.7, true);
      canvas.gs(states.solid);
      canvas.roundRect(w - 2.2, card.anchor - 2.2, 4.4, 4.4, 2.2, card.colors.tag);
    }
    for (const card of cards) {
      canvas.roundRect(cardX, card.top, cardWidth, card.height, 5, CARD, { color: CARD_LINE, width: 0.6 });
      let y = card.top + PAD;
      canvas.badge(String(card.number), cardX + PAD + BADGE / 2, y + LEADING / 2, BADGE, card.colors.tag, card.colors.ink);
      if (card.author) { canvas.text(card.author, textX, y + LEADING / 2 + AUTHOR_SIZE * 0.355, 'bold', AUTHOR_SIZE, AUTHOR); y += LEADING; }
      for (const line of card.comment) { canvas.text(line, textX, y + LEADING / 2 + COMMENT * 0.355, 'regular', COMMENT, TEXT); y += LEADING; }
    }
    drawn.push({ index, canvas, toPdf, box: bounds(toPdf, [0, 0, w + panel, h]), cut: cards.filter(card => card.cut).map(card => ({ card, rect: [cardX, card.top, cardX + cardWidth, card.top + card.height] as Rect })) });
  }

  // Comments shortened in the margin, in full, on pages after the paper.
  const cut = drawn.flatMap(page => page.cut.map(entry => ({ ...entry, page: page.index })));
  const extra: { canvas: Canvas; links: { rect: Rect; page: number; y: number }[] }[] = [];
  const targets = new Map<Card, { page: number; y: number }>();
  if (cut.length) {
    const pageWidth = firstWidth + panel, pageHeight = firstHeight, width = Math.min(440, pageWidth - 96), left = (pageWidth - width) / 2;
    const textX = left + PAD + BADGE + 5;
    let sheet: (typeof extra)[number] | undefined, y = 0;
    const open = () => { sheet = { canvas: new Canvas(type), links: [] }; sheet.canvas.gs(states.solid); sheet.canvas.rect(0, 0, pageWidth, pageHeight, PANEL); extra.push(sheet); y = 56; };
    for (const { card, page } of cut) {
      // Where the note is, at the end of the first row: a page glyph and the
      // page's number. The whole row links back to the mark.
      const label = String(page + 1), chip = 9 + type.width(label, 'bold', AUTHOR_SIZE), textWidth = left + width - PAD - chip - 10 - textX;
      let lines = type.wrap(card.note.comment.trim(), textWidth), head = true;
      while (lines.length) {
        const author = head && Boolean(card.author);
        if (!sheet || y + cardHeight(Math.min(lines.length, 3), author) > pageHeight - 56) open();
        const room = Math.floor((pageHeight - 56 - y - PAD * 2) / LEADING) - (author ? 1 : 0);
        const part = lines.slice(0, Math.max(1, room)), height = cardHeight(part.length, author);
        const canvas = sheet!.canvas;
        canvas.roundRect(left, y, width, height, 5, CARD, { color: CARD_LINE, width: 0.6 });
        let row = y + PAD;
        if (head) {
          targets.set(card, { page: count + extra.length - 1, y });
          canvas.badge(String(card.number), left + PAD + BADGE / 2, row + LEADING / 2, BADGE, card.colors.tag, card.colors.ink);
          const end = left + width - PAD;
          canvas.roundRect(end - chip, row + LEADING / 2 - 4, 6, 8, 1, null, { color: AUTHOR, width: 0.7 });
          canvas.text(label, end - chip + 9, row + LEADING / 2 + AUTHOR_SIZE * 0.355, 'bold', AUTHOR_SIZE, AUTHOR);
          sheet!.links.push({ rect: [left, y, left + width, y + height], page, y: card.anchor });
          if (card.author) { canvas.text(card.author, textX, row + LEADING / 2 + AUTHOR_SIZE * 0.355, 'bold', AUTHOR_SIZE, AUTHOR); row += LEADING; }
        }
        for (const line of part) { canvas.text(line, textX, row + LEADING / 2 + COMMENT * 0.355, 'regular', COMMENT, TEXT); row += LEADING; }
        y += height + GAP; lines = lines.slice(part.length); head = false;
      }
    }
  }

  // A Form XObject keeps our fonts and blend modes separate from the paper's
  // resources, including resources shared by several pages.
  const ctx = pdf.context;
  const resources = ctx.register(ctx.obj({
    Font: Object.fromEntries(type.faces.map(face => [face.name, face.font.ref])),
    ExtGState: {
      [states.mark]: { Type: 'ExtGState', ca: 0.3, BM: 'Multiply' },
      [states.box]: { Type: 'ExtGState', ca: 0.1, BM: 'Multiply' },
      [states.link]: { Type: 'ExtGState', CA: 0.65, ca: 1 },
      [states.solid]: { Type: 'ExtGState', CA: 1, ca: 1, BM: 'Normal' },
    },
  }));
  const draw = (page: PDFPage, canvas: Canvas, matrix: Matrix) => {
    const { w, h } = geometry(page);
    const formRef = ctx.register(ctx.flateStream(canvas.toString(), {
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h], Matrix: matrix, Resources: resources,
    }));
    const existingRes = page.node.Resources();
    const pageRes = existingRes ? existingRes.clone(ctx) : ctx.obj({});
    const existingXObj = pageRes.lookupMaybe(PDFName.of('XObject'), PDFDict);
    const xObjects = existingXObj ? existingXObj.clone(ctx) : ctx.obj({});
    let xName = 'PplNotes';
    for (let i = 1; xObjects.has(PDFName.of(xName)); i++) xName = `PplNotes${i}`;
    xObjects.set(PDFName.of(xName), formRef);
    pageRes.set(PDFName.of('XObject'), xObjects);
    page.node.set(PDFName.of('Resources'), pageRes);
    const existingContents = page.node.get(PDFName.of('Contents'));
    const streams: PDFObject[] = [];
    if (existingContents) {
      const resolved = ctx.lookup(existingContents);
      if (resolved instanceof PDFArray) {
        for (let i = 0; i < resolved.size(); i++) streams.push(resolved.get(i));
      } else {
        streams.push(existingContents);
      }
    }
    const nextContents = ctx.obj([
      ...(streams.length ? [ctx.register(ctx.stream('q\n')), ...streams, ctx.register(ctx.stream('\nQ\n'))] : []),
      ctx.register(ctx.stream(`/${xName} Do\n`)),
    ]);
    page.node.set(PDFName.of('Contents'), nextContents);
  };
  for (const { index, canvas, toPdf, box: [x, y, right, top] } of drawn) {
    const page = pdf.getPage(index);
    page.setMediaBox(x, y, right - x, top - y);
    page.setCropBox(x, y, right - x, top - y);
    for (const key of ['TrimBox', 'BleedBox', 'ArtBox']) page.node.delete(PDFName.of(key));
    draw(page, canvas, toPdf);
  }
  const sheetMatrix: Matrix = [1, 0, 0, -1, 0, firstHeight];
  for (const sheet of extra) draw(pdf.addPage([firstWidth + panel, firstHeight]), sheet.canvas, sheetMatrix);

  // Both the clickable area and XYZ destination use native PDF coordinates.
  const drawing = (index: number) => index < count ? drawn[index].toPdf : sheetMatrix;
  const clonedAnnots = new Set<number>();
  const link = (from: number, rect: Rect, to: number, y: number) => {
    const source = pdf.getPage(from);
    if (!clonedAnnots.has(from)) {
      const existing = source.node.Annots();
      if (existing) source.node.set(PDFName.of('Annots'), existing.clone(ctx));
      clonedAnnots.add(from);
    }
    const [left, top] = apply(drawing(to), 0, Math.max(0, y - 24));
    const annotation = ctx.obj({
      Type: 'Annot', Subtype: 'Link', Rect: bounds(drawing(from), rect), Border: [0, 0, 0],
      A: { S: 'GoTo', D: [pdf.getPage(to).ref, 'XYZ', left, top, null] },
    });
    source.node.addAnnot(ctx.register(annotation));
  };
  for (const { card, page, rect } of cut) {
    const full = targets.get(card)!;
    link(page, rect, full.page, full.y);
  }
  extra.forEach((sheet, offset) => { for (const entry of sheet.links) link(count + offset, entry.rect, entry.page, entry.y); });
  return pdf.save();
}
