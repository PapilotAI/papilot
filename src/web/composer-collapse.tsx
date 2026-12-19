import { memo } from 'react';
import type { Skill } from '../shared.ts';
import { t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';

export const COLLAPSE_MIN_TEXTAREA_HEIGHT_PX = 110;
export const COLLAPSE_MIN_LINES = 4;
export const COLLAPSE_MIN_SCROLL_UP_PX = 160;

export function countDraftLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r\n?/g, '\n').split('\n').length;
}

export function isTallComposerDraft(input: {
  readonly text: string;
  readonly textareaHeight: number;
  readonly pastedCount?: number;
}): boolean {
  const hasContent = input.text.trim().length > 0 || (input.pastedCount ?? 0) > 0;
  if (!hasContent) return false;
  return (
    input.textareaHeight >= COLLAPSE_MIN_TEXTAREA_HEIGHT_PX ||
    countDraftLines(input.text) >= COLLAPSE_MIN_LINES
  );
}

export function shouldAutoCollapseComposer(input: {
  readonly tallDraft: boolean;
  readonly scrollDistanceFromBottom: number;
  readonly focused: boolean;
  readonly manuallyExpanded: boolean;
  readonly stashMenuOpen?: boolean;
  readonly editingQueued?: boolean;
  readonly awaitingManual?: boolean;
  readonly dragging?: boolean;
}): boolean {
  if (
    !input.tallDraft ||
    input.focused ||
    input.manuallyExpanded ||
    input.stashMenuOpen ||
    input.editingQueued ||
    input.awaitingManual ||
    input.dragging
  ) {
    return false;
  }
  return input.scrollDistanceFromBottom >= COLLAPSE_MIN_SCROLL_UP_PX;
}

export function collapsedDraftPreviewText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/**
 * Compact 1-line preview bar shown when a tall multi-line draft is auto-collapsed
 * while the user scrolls up to read earlier messages in the conversation.
 * Clicking or focusing the bar immediately expands the full composer.
 */
export const CollapsedComposerPromptPreview = memo(function CollapsedComposerPromptPreview({
  text,
  skill,
  pastedCount = 0,
  attachmentCount = 0,
  stashCount = 0,
  onExpand,
}: {
  text: string;
  skill?: Skill | null;
  pastedCount?: number;
  attachmentCount?: number;
  stashCount?: number;
  onExpand: () => void;
}) {
  const preview = collapsedDraftPreviewText(text);
  const lineCount = countDraftLines(text);

  return (
    <button
      type="button"
      className="composer-collapsed-preview"
      data-collapsed-composer-preview="true"
      aria-label={t('Expand composer')}
      onClick={onExpand}
      onFocus={onExpand}
    >
      <span className="composer-collapsed-leading">
        {skill && <span className="composer-collapsed-skill">{skill.name}</span>}
        <span className="composer-collapsed-text">
          {preview ||
            (pastedCount > 0
              ? tn(pastedCount, '{n} pasted block', '{n} pasted blocks')
              : t('Draft in progress'))}
        </span>
      </span>
      <span className="composer-collapsed-meta" aria-hidden="true">
        {lineCount >= COLLAPSE_MIN_LINES && (
          <span className="composer-collapsed-pill">
            {tn(lineCount, '{n} line', '{n} lines')}
          </span>
        )}
        {pastedCount > 0 && (
          <span className="composer-collapsed-pill">
            {tn(pastedCount, '{n} paste', '{n} pastes')}
          </span>
        )}
        {attachmentCount > 0 && (
          <span className="composer-collapsed-pill">
            {tn(attachmentCount, '{n} file', '{n} files')}
          </span>
        )}
        {stashCount > 0 && (
          <span className="composer-collapsed-pill">
            <Icon name="bookmark" size={11} />
            <span>{stashCount}</span>
          </span>
        )}
        <span className="composer-collapsed-expand">
          <span>{t('Expand')}</span>
          <Icon name="chevronUp" size={14} />
        </span>
      </span>
    </button>
  );
});
