// Keep IME text and edits made while the recognizer was running. A selection
// may be replaced only if the original text and selection are still intact.
export interface Selection { value: string; selectionStart: number; selectionEnd: number }
export function insertTranscript(start: Selection, current: Selection, spoken: string) {
  const replace = start.value === current.value && start.selectionStart === current.selectionStart && start.selectionEnd === current.selectionEnd;
  const left = current.value.slice(0, current.selectionStart);
  const right = current.value.slice(replace ? current.selectionEnd : current.selectionStart);
  const space = (a: string, b: string) => /[\p{L}\p{N}.,!?]$/u.test(a) && /^[\p{L}\p{N}]/u.test(b) &&
    !/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(a.slice(-2) + b.slice(0, 2)) ? ' ' : '';
  const before = left + space(left, spoken) + spoken;
  return { value: before + space(spoken, right) + right, caret: before.length };
}
