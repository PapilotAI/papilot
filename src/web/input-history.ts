import { isFeedbackPrompt } from '../conversation.ts';
import { readNotesInstructions } from '../notes.ts';
import type { TimelineItem } from '../shared.ts';

const MAX_ENTRIES = 200;
const MAX_ENTRY_CHARS = 20_000;

/**
 * Client-side view of prompt history persisted in .papilot/input-history.jsonl
 * and synced via /api/state, with optimistic local recording between a submit
 * and the next state snapshot.
 */
export class InputHistory {
  private server: string[] = [];
  private optimistic: string[] = [];

  /** Replace the server-synced history list from /api/state. */
  sync(entries: readonly string[]): void {
    const next = entries
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map(item => item.trim());
    const unchanged = next.length === this.server.length && next.every((item, index) => item === this.server[index]);
    this.server = next;
    if (!unchanged) {
      const present = new Set(next);
      this.optimistic = this.optimistic.filter(item => !present.has(item));
    }
  }

  /** Optimistically record a just-submitted prompt before the next /api/state arrives. */
  record(text: string): void {
    const entry = text.trim();
    if (!entry || entry.length > MAX_ENTRY_CHARS) return;
    this.optimistic = [...this.optimistic.filter(item => item !== entry), entry].slice(-MAX_ENTRIES);
  }

  /** Clear in-memory state (useful in tests). */
  clear(): void {
    this.server = [];
    this.optimistic = [];
  }

  /** Chronological prompt list (oldest first, newest last), optionally seeded with earlier task prompts. */
  entries(extra: readonly string[] = []): string[] {
    const combined: string[] = [];
    const seen = new Set<string>();
    const all = [...extra, ...this.server, ...this.optimistic];
    for (let i = all.length - 1; i >= 0; i--) {
      const item = all[i].trim();
      if (!item || seen.has(item)) continue;
      seen.add(item);
      combined.push(item);
    }
    combined.reverse();
    return combined;
  }
}

export const composerHistory = new InputHistory();

/** Extracts the author's own typed prompts from a task's timeline, oldest first. */
export function taskPromptHistory(items: readonly TimelineItem[]): string[] {
  const prompts: string[] = [];
  for (const item of items) {
    if (item.type !== 'user') continue;
    if (item.meta?.author || item.meta?.build || item.meta?.sendsFeedback) continue;
    const text = item.text.trim();
    if (!text || isFeedbackPrompt(text)) continue;
    if (!item.meta?.notes && readNotesInstructions(item.text)) continue;
    prompts.push(text);
  }
  return prompts;
}

/** CLI-style Up/Down history browsing state for a single composer instance. */
export class InputHistoryNavigator {
  private entries: string[] = [];
  private index = -1;
  private draft = '';
  private current = '';

  get active() { return this.index !== -1; }

  reset() {
    this.entries = [];
    this.index = -1;
    this.draft = '';
    this.current = '';
  }

  /** Step backward (ArrowUp) to an older prompt, saving the live draft on entry. */
  previous(value: string, list: readonly string[]): { value: string; changed: boolean } | null {
    if (this.index !== -1 && this.current !== value) this.reset();

    if (this.index === -1) {
      if (!list.length) return null;
      // If the current draft already equals the newest history entry, skip that
      // entry so the first ArrowUp visibly moves to an older prompt and ArrowDown
      // returns directly to the draft without a duplicate step.
      const entries = list[list.length - 1] === value ? list.slice(0, -1) : [...list];
      if (!entries.length) return null;
      this.entries = entries;
      this.draft = value;
      this.index = entries.length - 1;
      this.current = entries[this.index];
      return { value: this.current, changed: true };
    }

    if (this.index === 0) return { value: this.current, changed: false };
    this.index--;
    this.current = this.entries[this.index];
    return { value: this.current, changed: true };
  }

  /** Step forward (ArrowDown) toward newer prompts and finally back to the saved draft. */
  next(value: string): { value: string; changed: boolean } | null {
    if (this.index === -1) return null;
    if (this.current !== value) {
      this.reset();
      return null;
    }

    if (this.index < this.entries.length - 1) {
      this.index++;
      this.current = this.entries[this.index];
      return { value: this.current, changed: true };
    }

    const restored = this.draft;
    this.reset();
    return { value: restored, changed: true };
  }
}

// Measure visual line positions for soft-wrapped textareas without breaking
// normal vertical cursor movement inside multiline or wrapped paragraphs.
function measureCaretLines(textarea: HTMLTextAreaElement, pos: number) {
  const doc = textarea.ownerDocument;
  const view = doc.defaultView ?? window;
  const style = view.getComputedStyle(textarea);
  const mirror = doc.createElement('div');
  mirror.style.position = 'fixed';
  mirror.style.top = '0';
  mirror.style.left = '-9999px';
  mirror.style.visibility = 'hidden';
  mirror.style.pointerEvents = 'none';
  mirror.style.boxSizing = 'border-box';
  mirror.style.width = `${textarea.clientWidth}px`;
  mirror.style.border = '0';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = style.overflowWrap || 'break-word';
  mirror.style.wordBreak = style.wordBreak;
  mirror.style.paddingTop = style.paddingTop;
  mirror.style.paddingRight = style.paddingRight;
  mirror.style.paddingBottom = style.paddingBottom;
  mirror.style.paddingLeft = style.paddingLeft;
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.fontStyle = style.fontStyle;
  mirror.style.fontVariant = style.fontVariant;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.wordSpacing = style.wordSpacing;
  mirror.style.textIndent = style.textIndent;
  mirror.style.textTransform = style.textTransform;
  mirror.style.tabSize = style.tabSize;

  // WORD JOINER (\u2060) has zero width and never introduces an artificial line break.
  const value = textarea.value;
  const marker = () => { const span = doc.createElement('span'); span.textContent = '\u2060'; return span; };
  const start = marker(), caret = marker(), end = marker();
  mirror.append(start, doc.createTextNode(value.slice(0, pos)), caret, doc.createTextNode(value.slice(pos)), end);
  doc.body.append(mirror);
  try {
    const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 13) * 1.2;
    const threshold = lineHeight * 0.5;
    const startTop = start.offsetTop;
    const caretTop = caret.offsetTop;
    const endTop = end.offsetTop;
    return {
      singleLine: Math.abs(endTop - startTop) < threshold,
      onFirstLine: Math.abs(caretTop - startTop) < threshold,
      onLastLine: Math.abs(endTop - caretTop) < threshold,
    };
  } finally {
    mirror.remove();
  }
}

export function isOnFirstVisualLine(textarea: HTMLTextAreaElement): boolean {
  const value = textarea.value, pos = textarea.selectionStart;
  if (!value || pos === 0) return true;
  if (value.slice(0, pos).includes('\n')) return false;
  if (textarea.clientWidth <= 0) return true;
  return measureCaretLines(textarea, pos).onFirstLine;
}

export function isOnLastVisualLine(textarea: HTMLTextAreaElement): boolean {
  const value = textarea.value, pos = textarea.selectionStart;
  if (!value || pos === value.length) return true;
  if (value.slice(pos).includes('\n')) return false;
  if (textarea.clientWidth <= 0) return true;
  return measureCaretLines(textarea, pos).onLastLine;
}

export function isSingleVisualLine(textarea: HTMLTextAreaElement): boolean {
  const value = textarea.value;
  if (!value) return true;
  if (value.includes('\n')) return false;
  if (textarea.clientWidth <= 0) return true;
  return measureCaretLines(textarea, value.length).singleLine;
}
