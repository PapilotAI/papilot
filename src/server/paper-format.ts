import { currentDocument, formatOf, readSettings, type Format } from '../../engine/src/core/config.ts';

export type { Format };
export const FORMAT_NAMES: Record<Format, string> = { latex: 'LaTeX', typst: 'Typst', markdown: 'Markdown' };

/** The markup of the root document `document`, or of the paper's current one. */
export function documentFormat(root: string, document?: string | null): Format {
  if (document) return formatOf(document);
  try { return formatOf(currentDocument(root, readSettings(root)) ?? ''); } catch { return 'latex'; }
}

/** What an agent needs to hear about a paper that is not written in LaTeX. */
export function formatInstructions(root: string, document?: string | null) {
  const format = documentFormat(root, document);
  if (format === 'latex') return '';
  const main = document || (() => { try { return currentDocument(root, readSettings(root)); } catch { return null; } })();
  return `The manuscript is written in ${FORMAT_NAMES[format]}, not LaTeX${main ? `; its root document is ${main}` : ''}. Keep its ${FORMAT_NAMES[format]} syntax valid and follow the conventions the paper already uses.`;
}
