import { applyTextEdits } from './lasuit/edits.ts';
import { buildFigureModel, computeFigureEdits, findEnclosingFigure } from './lasuit/figureEditor.ts';
import { computeImageMoveEdits, computeResizedGraphicsOptions, findOffsetWrapper, fmtCm, parseTexLengthCm, ptToCm } from './lasuit/imageDrag.ts';
import { findIncludegraphics } from './lasuit/includegraphics.ts';
import { computeTableResizeEdits, findLayoutWrapper } from './lasuit/tableResize.ts';
import type { VisualFigure } from './visual-latex.ts';

export interface BoxSize { width: number; height: number }
export const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
export type Handle = typeof handles[number];
export function resizeBox(box: BoxSize, edge: Handle, dx: number, dy: number, shift: boolean, minimum: number) {
  const west = edge.includes('w'), north = edge.includes('n');
  let width = box.width + (west ? -dx : edge.includes('e') ? dx : 0);
  let height = box.height + (north ? -dy : edge.includes('s') ? dy : 0);
  const free = edge.length === 1 || shift;
  if (free) {
    width = Math.max(minimum, width);
    height = Math.max(minimum, height);
  } else {
    const rw = width / box.width, rh = height / box.height;
    const ratio = Math.max(minimum / Math.min(box.width, box.height), Math.abs(rw - 1) >= Math.abs(rh - 1) ? rw : rh);
    width = box.width * ratio;
    height = box.height * ratio;
  }
  return { width, height, x: west ? box.width - width : 0, y: north ? box.height - height : 0, free };
}

export type ImageAction =
  | { fill: true; aspect: number }
  | { move: { dx: number; dy: number } }
  | { size: BoxSize; next: BoxSize; free: boolean }
  | { align: NonNullable<VisualFigure['align']> };

const floatCompensation = (cm: number) => Math.abs(cm) < .005 ? '' : `\\par\\kern${fmtCm(-cm)}cm\\relax`;

export function editGraphic(text: string, action: ImageAction, index = 0, keepFloatHeight = false) {
  const info = findIncludegraphics(text)[index];
  const model = info && buildFigureModel(text, info.start, '');
  if (!model) return;
  if ('move' in action) {
    // In a right-justified box a leading space by itself has no effect:
    // the available glue shrinks by the same amount. Balance it with an
    // opposite trailing kern so the image moves but the width stays fixed.
    const wrapper = findOffsetWrapper(text, info.start, info.end);
    const tail = wrapper.raisebox?.contentEnd ?? info.end;
    const old = wrapper.hspace && parseTexLengthCm(wrapper.hspace.value);
    const kern = old ? `\\kern${fmtCm(-old)}cm` : '';
    if (kern && text.startsWith(kern, tail)) text = text.slice(0, tail) + text.slice(tail + kern.length);
    // Removing an old horizontal offset shifts the end of the float.
    const block = findEnclosingFigure(text, info.start);
    const nested = text.slice(block?.beginEnd ?? 0, info.start).matchAll(/\\(begin|end)\s*\{(?:minipage|subfigure|subtable)\}/g);
    let depth = 0;
    for (const m of nested) depth = Math.max(0, depth + (m[1] === 'begin' ? 1 : -1));
    const follow = !!block?.caption && block.caption.command.start > info.start && !depth;
    const outcome = computeImageMoveEdits(text, info.start, action.move.dx, action.move.dy, model.align === 'center', follow);
    if (outcome.error) return;
    if (block && follow && action.move.dy && outcome.vspaceCm !== undefined) {
      // Keep the caption with the graphic, taking the displacement out of
      // the gap below it. Only update our matching trailing displacement.
      const oldKern = floatCompensation(outcome.vspaceCm - ptToCm(action.move.dy));
      const start = block.endStart - oldKern.length;
      if ((keepFloatHeight || oldKern) && text.slice(start, block.endStart) === oldKern) {
        const newText = keepFloatHeight ? floatCompensation(outcome.vspaceCm) : '';
        outcome.edits.push({ start, end: block.endStart, newText });
      }
    }
    const moved = applyTextEdits(text, outcome.edits);
    if (model.align !== 'right') return moved;
    const image = findIncludegraphics(moved)[index];
    const updated = findOffsetWrapper(moved, image.start, image.end);
    const space = updated.hspace && parseTexLengthCm(updated.hspace.value);
    const end = updated.raisebox?.contentEnd ?? image.end;
    return space ? moved.slice(0, end) + `\\kern${fmtCm(-space)}cm` + moved.slice(end) : moved;
  }
  // Resolve the width inside the actual TeX group, including figure*,
  // minipage and subfigure. Keep a deliberately stretched aspect ratio.
  const options = 'fill' in action ? {
    ...model.graphics, scale: '', width: '\\linewidth',
    height: model.graphics.width && model.graphics.height && action.aspect > 0 &&
      !/\bkeepaspectratio\b(?!\s*=\s*false)/.test(info.rawOptions ?? '')
      ? Number(action.aspect.toFixed(6)) + '\\linewidth' : '',
  } : 'size' in action ? computeResizedGraphicsOptions({
    current: model.graphics, boxWidthPt: action.size.width, boxHeightPt: action.size.height,
    newWidthPt: action.next.width, newHeightPt: action.next.height, forceFree: action.free,
  }) : { ...model.graphics, align: action.align };
  const result = computeFigureEdits(text, info.start, { ...model.figure, ...options });
  if (result.error) return;
  const source = applyTextEdits(text, result.edits);
  if (!('size' in action && action.free)) return source;
  // An edge drag explicitly unlocks the aspect ratio in graphicx too.
  const option = findIncludegraphics(source)[index]?.option;
  if (!option) return source;
  const raw = option.raw.replace(/(^|,)\s*keepaspectratio(?:\s*=\s*(?:true|false))?\s*(?=,|$)/g, '').replace(/^\s*,\s*/, '');
  return source.slice(0, option.innerStart) + raw + source.slice(option.innerEnd);
}

// Keep float placement, short captions, comments and arbitrary graphics
// options intact when a PDF gesture and a Papilot property edit coexist.
export function figureProperties(text: string, base: VisualFigure, next: VisualFigure) {
  const info = findIncludegraphics(text)[0];
  const model = info && buildFigureModel(text, info.start, '');
  if (!model) return text;
  if ((next.caption || '') !== (base.caption || '')) {
    const result = computeFigureEdits(text, info.start, { ...model.graphics, ...model.figure,
      caption: next.caption || '', hasCaption: !!next.caption });
    if (!result.error) text = applyTextEdits(text, result.edits);
  }
  if (next.path !== base.path) {
    const arg = findIncludegraphics(text)[0].pathArg;
    text = text.slice(0, arg.innerStart) + next.path + text.slice(arg.innerEnd);
  }
  if (next.span !== base.span) text = text.replace(/\\(begin|end)\{figure\*?\}/g, `\\$1{${next.span ? 'figure*' : 'figure'}}`);
  if (next.marginTop !== base.marginTop || next.marginBottom !== base.marginBottom) {
    const image = findIncludegraphics(text)[0];
    const margin = /\\vspace\*?\{[^}]*\}/;
    let before = text.slice(0, image.start), after = text.slice(image.start);
    const topSpace = /\\vspace\*\{([^}]*)\}/.exec(before)?.[1];
    const compensation = topSpace && floatCompensation(parseTexLengthCm(topSpace) || 0);
    const tail = compensation && after.includes(compensation + '\\end{figure') ? compensation : '';
    if (tail) after = after.replace(tail + '\\end{figure', '\\end{figure');
    if (next.marginTop !== base.marginTop) {
      const top = next.marginTop ? `\\vspace{${next.marginTop}}` : '';
      before = margin.test(before) ? before.replace(margin, top) : before.replace(/(^|\n)([^\n]*)$/, `$1${top}\n$2`);
    }
    if (next.marginBottom !== base.marginBottom) {
      const bottom = next.marginBottom ? `\\vspace{${next.marginBottom}}` : '';
      after = margin.test(after) ? after.replace(margin, bottom) : after.replace(/\\end\{figure/, `${bottom}\n\\end{figure`);
    }
    if (tail && next.marginTop === base.marginTop) after = after.replace(/\\end\{figure/, tail + '\\end{figure');
    text = before + after;
  }
  return text;
}

export function tableRegion(source: string) {
  const start = source.indexOf('\\begin{tabular}');
  const close = '\\end{tabular}';
  const last = source.indexOf(close, start);
  if (start < 0 || last < 0 || source.indexOf('\\begin{tabular}', start + 1) >= 0) return;
  const end = last + close.length;
  return { start, end, layout: findLayoutWrapper(source, start, end) };
}

export function resizeTable(source: string, columnCount: number, size: BoxSize, next: BoxSize, base?: Partial<BoxSize>, narrowestColumnBp?: number) {
  const region = tableRegion(source);
  if (!region) return;
  const outcome = computeTableResizeEdits({ text: source, envStart: region.start, envEnd: region.end, columnCount,
    boxWidthPt: size.width, boxHeightPt: size.height, newWidthPt: next.width, newHeightPt: next.height,
    baseWidthPt: base?.width, baseHeightPt: base?.height, narrowestColumnBp });
  if (outcome.error || !outcome.edits.length) return;
  const latex = applyTextEdits(source, outcome.edits);
  return { latex, layout: tableRegion(latex)?.layout, limited: !!outcome.warnings.length };
}
