import type { AgentQuestion } from '../shared.ts';

// The answers being given to an agent's questions, before they are sent.
export interface QuestionAnswer { selected: string[]; custom: string }
/** Answers by question id; a request's draft survives switching tasks. */
export type AnswerDraft = Record<string, QuestionAnswer>;

const EMPTY: QuestionAnswer = { selected: [], custom: '' };
// Agents name their questions, and "constructor" is a name like any other.
export const answerTo = (draft: AnswerDraft, question: AgentQuestion): QuestionAnswer => Object.hasOwn(draft, question.id) ? draft[question.id] : EMPTY;
/** A question without an "Other" choice only takes its own options. */
export const takesOwnAnswer = (question: AgentQuestion) => question.isOther !== false || !question.options?.length;

/** Picks an option. One answer replaces the last; several toggle. */
export function chooseOption(draft: AnswerDraft, question: AgentQuestion, label: string): AnswerDraft {
  const { selected, custom } = answerTo(draft, question);
  const next = !question.multiSelect ? { selected: [label], custom: '' }
    : { selected: selected.includes(label) ? selected.filter(item => item !== label) : [...selected, label], custom };
  return { ...draft, [question.id]: next };
}

/** Types an answer, which replaces a picked option unless several are allowed. */
export function writeAnswer(draft: AnswerDraft, question: AgentQuestion, custom: string): AnswerDraft {
  return { ...draft, [question.id]: { selected: question.multiSelect ? answerTo(draft, question).selected : [], custom } };
}

/** The answers as given: options in the order they were offered, then the author's own. */
export function answersTo(draft: AnswerDraft, question: AgentQuestion): string[] {
  const { selected, custom } = answerTo(draft, question);
  return [...(question.options ?? []).map(option => option.label).filter(label => selected.includes(label)), custom.trim()].filter(Boolean);
}

export const isAnswered = (draft: AnswerDraft, question: AgentQuestion) => answersTo(draft, question).length > 0;

/** The next question without an answer after `from`, wrapping around; -1 when `from` is the last one open. */
export function nextOpenQuestion(draft: AnswerDraft, questions: readonly AgentQuestion[], from: number): number {
  for (let step = 1; step < questions.length; step++) {
    const index = (from + step) % questions.length;
    if (!isAnswered(draft, questions[index])) return index;
  }
  return -1;
}

/** What the server takes: a string per question, or a list where several answers are allowed. */
export function answerPayload(draft: AnswerDraft, questions: readonly AgentQuestion[]): Record<string, string | string[]> {
  return Object.fromEntries(questions.map(question => { const answers = answersTo(draft, question); return [question.id, question.multiSelect ? answers : answers[0] ?? '']; }));
}

// A selector list alone would pick the first control in document order,
// even when a later control is selected.
export function questionFocusTarget<T extends { matches(selector: string): boolean }, U extends { value: string } = never>(
  options: readonly T[], own?: U | null,
): T | U | undefined {
  const selected = options.find(option => option.matches('[aria-checked="true"], input:checked, [aria-pressed="true"], .selected'));
  if (selected) return selected;
  if (own && (own.value.trim() || !options.length)) return own;
  return options[0];
}

/** The option a digit key names, 0-based. The key's place, since Option+1 types “¡” on a Mac. */
export function digitOf(event: Pick<KeyboardEvent, 'code' | 'key'>): number | null {
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code)?.[1] ?? /^[1-9]$/.exec(event.key)?.[0];
  return digit ? Number(digit) - 1 : null;
}

export const TYPING_PAUSE_MS = 1500;
/** How long a question that just arrived waits for the author to stop typing. */
export const typingPauseLeft = (lastKeystroke: number, now: number) => Math.max(0, lastKeystroke + TYPING_PAUSE_MS - now);
