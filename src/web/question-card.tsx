import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { hasUniqueQuestionIds, isSecretQuestion, questionOptions, type AgentQuestion, type AnsweredQuestion, type PendingRequest, type TimelineItem } from '../shared.ts';
import { isImeComposing } from './composer.ts';
import { EDITABLE_SELECTOR, isRegionUsable, POPOVER_OVERLAY_SELECTOR, resolveFindRegion } from './find-scope.ts';
import { copyWithFormulas } from './formula-text.ts';
import { errorText, t, useLanguage } from './i18n.ts';
import { Icon } from './icons.tsx';
import { Markdown, MarkdownInline } from './markdown.tsx';
import { viewOf } from './owner-window.ts';
import { answerPayload, answerTo, answersTo, chooseOption, digitOf, isAnswered, nextOpenQuestion, questionFocusTarget, takesOwnAnswer, typingPauseLeft, writeAnswer, type AnswerDraft } from './question-draft.ts';

const ADVANCE_MS = 200;
const OPTION_CONTROL = '.answer-options :is(button, input)';
const OVERLAY = `:is(dialog[open], ${POPOVER_OVERLAY_SELECTOR}, [aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"])`;

// A pointer-opened popover can leave focus on its trigger in the chat.
export function hasVisibleOverlay(doc: Document) {
  return [...doc.querySelectorAll(OVERLAY)].some(element => element.checkVisibility({ visibilityProperty: true }));
}

// Reveal the focused answer without scrolling the composer or the workspace.
function focusAnswer(control: HTMLElement | undefined) {
  if (!control) return;
  control.focus({ preventScroll: true });
  const body = control.closest<HTMLElement>('.request-body');
  if (!body) return;
  const rect = control.getBoundingClientRect(), bounds = body.getBoundingClientRect();
  if (rect.top < bounds.top || rect.height > bounds.height) body.scrollTop += Math.floor(rect.top - bounds.top);
  else if (rect.bottom > bounds.bottom) body.scrollTop += Math.ceil(rect.bottom - bounds.bottom);
}

export const questionsOf = (request: PendingRequest): AgentQuestion[] => request.method.endsWith('requestUserInput') ? request.params.questions || [] : [];

export type RequestAnswer = { decision?: string; answers?: Record<string, string | string[]> };

/** What an agent is waiting for, docked above the composer so it cannot
 *  scroll away: its questions one at a time, or an action to approve. */
export function RequestCard({ request, agent, answerDrafts, waiting, composerFocused, isMac, primary, panelRef, composerRef, respond, onDone, onInteract }: {
  request: PendingRequest; agent: string; answerDrafts: Map<string, AnswerDraft>;
  /** Requests behind this one. */
  waiting: number;
  composerFocused: boolean; isMac: boolean; primary: boolean;
  panelRef: RefObject<HTMLElement | null>; composerRef: RefObject<HTMLTextAreaElement | null>;
  respond: (answer: RequestAnswer) => Promise<unknown>;
  /** hadFocus: the author was in the card, which is about to go. */
  onDone: (hadFocus: boolean) => void; onInteract?: () => void;
}) {
  const id = useId(), card = useRef<HTMLFormElement>(null), advance = useRef<number | null>(null), moveFocus = useRef(false);
  const selectionAtPress = useRef<Range | null>(null);
  const questions = questionsOf(request);
  const [draft, updateDraft] = useState<AnswerDraft>(() => answerDrafts.get(request.id) ?? {});
  const [step, setStep] = useState(() => Math.max(0, questions.findIndex(question => !isAnswered(draft, question))));
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [ownFocused, setOwnFocused] = useState(false);
  const question = questions[step] as AgentQuestion | undefined;
  const options = question ? questionOptions(question) : [];
  const next = nextOpenQuestion(draft, questions, step), answered = Boolean(question && isAnswered(draft, question));

  function cancelAdvance() { if (advance.current !== null) viewOf(card.current).clearTimeout(advance.current); advance.current = null; }
  useEffect(() => cancelAdvance, []);
  function setDraft(value: AnswerDraft) { onInteract?.(); answerDrafts.set(request.id, value); updateDraft(value); }
  function show(index: number) {
    cancelAdvance();
    moveFocus.current = Boolean(card.current?.contains(card.current.ownerDocument.activeElement));
    setStep(index);
  }
  // Focus follows the question only when it was in the card already.
  useLayoutEffect(() => {
    // Replacing the previous input can skip blur. A restored input fires focus below.
    setOwnFocused(false);
    if (!moveFocus.current) return;
    moveFocus.current = false;
    if (!card.current) return;
    const options = card.current.querySelectorAll<HTMLElement>(OPTION_CONTROL);
    const own = card.current.querySelector<HTMLInputElement>('.question-own');
    focusAnswer(questionFocusTarget([...options], own));
  }, [step, question?.id]);
  function choose(label: string) {
    if (!question || busy) return;
    cancelAdvance();
    const value = chooseOption(draft, question, label);
    setDraft(value);
    // One choice completes a question; the last still waits for Reply.
    const open = question.multiSelect ? -1 : nextOpenQuestion(value, questions, step);
    if (open >= 0) advance.current = viewOf(card.current).setTimeout(() => { advance.current = null; show(open); }, ADVANCE_MS);
  }
  async function send(answer: RequestAnswer) {
    cancelAdvance(); onInteract?.();
    const hadFocus = Boolean(card.current?.contains(card.current.ownerDocument.activeElement));
    setBusy(true); setError('');
    try { await respond(answer); answerDrafts.delete(request.id); onDone(hadFocus); }
    catch (e) { setError(errorText(e instanceof Error ? e.message : String(e))); }
    finally { setBusy(false); }
  }
  function confirm() {
    if (!answered || busy) return;
    if (next >= 0) show(next); else void send({ answers: answerPayload(draft, questions) });
  }

  // Digits answer from anywhere in this chat. In a text field they are typed,
  // so there Alt goes with them.
  const keys = useRef({ choose, confirm, options: [] as string[], primary });
  keys.current = { choose, confirm, options: options.map(option => option.label), primary };
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || !questions.length) return;
    const view = viewOf(panel), doc = panel.ownerDocument;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isImeComposing(event) || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target as Element | null;
      const digit = digitOf(event);
      // Enter on an already chosen button confirms it. Other buttons keep native activation.
      const confirms = event.key === 'Enter' && (event.altKey || (card.current?.contains(target) && target?.matches('button.answer-option[aria-pressed="true"]')));
      if (digit === null && !confirms) return;
      if (!target?.closest || !isRegionUsable(panel, doc)) return;
      if (hasVisibleOverlay(doc)) {
        // Enter can also activate a focused button or submit the form natively.
        if (confirms && card.current?.contains(target)) event.preventDefault();
        return;
      }
      // Only the message and the card's own fields share their keys: a search
      // or a name being typed, in this chat or outside it, keeps all of them.
      const field = target.closest<HTMLElement & { type?: string }>(EDITABLE_SELECTOR);
      if (field && field !== composerRef.current && !card.current?.contains(field)) return;
      if (!panel.contains(target)) {
        if (target !== doc.body && target !== doc.documentElement) return;
        // The PDF has digit keys of its own, so the panel used last decides.
        const region = resolveFindRegion(doc, target);
        if (region ? region !== panel : !keys.current.primary) return;
      }
      if (confirms) {
        // Alt+Enter starts a line in a message being written.
        if (target === composerRef.current && composerRef.current?.value) return;
        event.preventDefault(); event.stopPropagation(); keys.current.confirm();
        return;
      }
      if (!event.altKey && field && field.type !== 'checkbox') return;
      const label = keys.current.options[digit!];
      if (label === undefined) return;
      event.preventDefault(); event.stopPropagation(); keys.current.choose(label);
      if (card.current?.contains(target) && target.matches(OPTION_CONTROL)) {
        focusAnswer(card.current.querySelectorAll<HTMLElement>(OPTION_CONTROL)[digit!]);
      }
    };
    view.addEventListener('keydown', onKeyDown, true);
    return () => view.removeEventListener('keydown', onKeyDown, true);
  }, [questions.length, request.id]);

  const withAlt = composerFocused || ownFocused;
  function badge(index: number) {
    if (index >= 9) return null;
    const modified = `${isMac ? '⌥' : 'Alt+'}${index + 1}`;
    return <kbd className="answer-key" aria-hidden="true" data-modified={modified}><span>{withAlt ? modified : index + 1}</span></kbd>;
  }
  const shortcut = (index: number) => index < 9 ? `${withAlt ? 'Alt+' : ''}${index + 1}` : undefined;
  const more = waiting > 0 && <span className="request-waiting">{t('{n} more waiting', { n: waiting })}</span>;

  // A second click of a double click could land on the next request's button.
  if (!question) return <section className="request-card docked" aria-labelledby={id + 'title'}>
    <header><h3 id={id + 'title'}><Icon name="alert" size={16}/>{t('Approve this action')}</h3>{more}</header>
    <div className="request-body">
      <p>{request.params.reason || t('{agent} is requesting permission for this action.', { agent })}</p>
      <pre tabIndex={0}>{request.params.command || (request.params.permissions ? JSON.stringify(request.params.permissions, null, 2) : request.params.grantRoot || t('Apply file changes'))}</pre>
    </div>
    {error && <p className="inline-error" role="alert">{error}</p>}
    <div className="button-row">
      <button type="button" disabled={busy} className="button secondary" onClick={() => void send({ decision: 'decline' })}>{t('Decline')}</button>
      <button type="button" disabled={busy} className="button primary" onClick={event => { if (event.detail < 2) void send({ decision: 'accept' }); }}>{busy ? t('Submitting…') : t('Allow this action')}</button>
    </div>
  </section>;

  const answer = answerTo(draft, question), label = `${id}question`;
  return <form ref={card} className="request-card docked" aria-labelledby={id + 'title'} onCopy={copyWithFormulas} onSubmit={event => { event.preventDefault(); confirm(); }}>
    <header>
      <h3 id={id + 'title'}><Icon name="chat" size={16}/>{t('{agent} needs your input', { agent })}</h3>
      {more}
      {questions.length > 1 && <div className="question-steps">
        <button type="button" className="icon-button" aria-label={t('Previous question')} title={t('Previous question')} disabled={busy || step === 0} onClick={() => show(step - 1)}><Icon name="chevronLeft" size={14}/></button>
        <span role="status" aria-label={t('Question {n} of {total}', { n: step + 1, total: questions.length })}>{step + 1}/{questions.length}</span>
        <button type="button" className="icon-button" aria-label={t('Next question')} title={t('Next question')} disabled={busy || step === questions.length - 1} onClick={() => show(step + 1)}><Icon name="chevronRight" size={14}/></button>
      </div>}
    </header>
    <div className="request-body question" key={question.id} role="group" aria-labelledby={label}>
      <div className="question-text markdown" id={label}><Markdown text={question.question || question.header || ''}/></div>
      {options.length > 0 && <div className="answer-options">{options.map((option, index) => {
        const chosen = answer.selected.includes(option.label);
        const text = <span className="answer-text">
          <span className="answer-label">{question.literalOptions ? option.label : <MarkdownInline text={option.label}/>}</span>
          {option.description && <small className="answer-description"><MarkdownInline text={option.description}/></small>}
        </span>;
        return question.multiSelect
          ? <label key={option.label} className={'answer-option' + (chosen ? ' selected' : '')}><input type="checkbox" checked={chosen} disabled={busy} aria-keyshortcuts={shortcut(index)} onChange={() => choose(option.label)}/>{text}{badge(index)}</label>
          : <button key={option.label} type="button" className={'answer-option' + (chosen ? ' selected' : '')} aria-pressed={chosen} aria-keyshortcuts={shortcut(index)} disabled={busy}
              onPointerDown={event => {
                const selection = event.currentTarget.ownerDocument.getSelection();
                selectionAtPress.current = selection?.rangeCount ? selection.getRangeAt(0) : null;
              }}
              onClick={event => {
                // A drag inside a button also clicks it. A fresh click can retain the previous selection.
                const selection = event.currentTarget.ownerDocument.getSelection();
                if (event.detail && selection && !selection.isCollapsed && selection.getRangeAt(0) !== selectionAtPress.current) return;
                choose(option.label);
              }}>{text}{badge(index)}</button>;
      })}</div>}
      {takesOwnAnswer(question) && <input className="question-own" type={isSecretQuestion(question) ? 'password' : 'text'} autoComplete="off" aria-labelledby={label} disabled={busy} placeholder={options.length ? t('Or type your own answer') : t('Type your answer')} value={answer.custom}
        onFocus={() => setOwnFocused(true)} onBlur={() => setOwnFocused(false)}
        onKeyDown={event => { if (event.key === 'Enter' && isImeComposing(event.nativeEvent)) event.preventDefault(); }}
        onChange={event => { cancelAdvance(); setDraft(writeAnswer(draft, question, event.target.value)); }}/>}
    </div>
    {error && <p className="inline-error" role="alert">{error}</p>}
    <div className="button-row"><button type="submit" disabled={busy || !answered} className="button primary" aria-keyshortcuts="Alt+Enter" title={isMac ? '⌥Enter' : 'Alt+Enter'}>{busy ? t('Submitting…') : next >= 0 ? t('Continue') : t('Reply to {agent}', { agent })}</button></div>
  </form>;
}

/** The requests to show now. One that arrives while the author is typing
 *  waits for a pause, so a key meant for the message cannot answer it. */
export function useDockedRequests(incoming: PendingRequest[], lastKeystroke: RefObject<number>, panelRef: RefObject<HTMLElement | null>) {
  const requests = incoming.filter(request => hasUniqueQuestionIds(questionsOf(request)));
  // Whatever was already waiting when the chat opened shows at once.
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set(requests.map(request => request.id)));
  const pending = requests.filter(request => !shown.has(request.id)), key = pending.map(request => request.id).join('\n');
  const reveal = () => setShown(new Set(requests.map(request => request.id)));
  const revealRef = useRef(reveal); revealRef.current = reveal;
  useLayoutEffect(() => {
    if (!key) return;
    const view = viewOf(panelRef.current);
    let timer = 0;
    const check = () => {
      const left = typingPauseLeft(lastKeystroke.current, Date.now());
      if (left) timer = view.setTimeout(check, left); else revealRef.current();
    };
    check();
    return () => view.clearTimeout(timer);
  }, [key]);
  const ready = requests.filter(request => shown.has(request.id));
  return { request: ready[0] as PendingRequest | undefined, waiting: Math.max(0, ready.length - 1), held: pending.length > 0 && !ready.length, reveal };
}

/** One quiet line above the composer, with the way out of what it reports. */
export function ComposerNotice({ ref, text, action, onAction, busy = false }: { ref?: RefObject<HTMLDivElement | null>; text: string; action: string; onAction: () => void; busy?: boolean }) {
  return <div ref={ref} className="composer-notice">{busy && <span className="spinner" aria-hidden="true"/>}<span>{text}</span><button type="button" className="button ghost compact" onClick={onAction}>{action}</button></div>;
}

/** What the author answered, in the place it was asked. */
export function AnsweredQuestions({ item }: { item: TimelineItem }) {
  useLanguage();
  const answered: AnsweredQuestion[] = item.meta?.answered ?? [];
  return <section className="answered-questions" aria-label={t('Your answers')}><Icon name="question" size={14}/><dl>{answered.map((entry, index) => <div key={index}>
    <dt className="markdown"><Markdown text={entry.question}/></dt>
    <dd>{entry.secret ? t('Answered privately') : entry.answers.map((answer, at) => <Fragment key={at}>{at > 0 && ', '}{entry.literalOptions ? answer : <MarkdownInline text={answer}/>}</Fragment>)}</dd>
  </div>)}</dl></section>;
}
