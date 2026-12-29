import { Icon } from './icons.tsx';
import { t } from './i18n.ts';

// PDF or Uncommitted: the manuscript as it is (for reading and annotating)
// or everything not yet committed, shown in place on the full PDF. Not
// "Changes", which the Git panel calls its file list.
export type PdfMode = 'pdf' | 'changes';
export function ModeSwitch({ mode, onMode }: { mode: PdfMode; onMode: (mode: PdfMode) => void }) {
  return <div className="pdf-modes" role="group" aria-label={t('Show')}>
    <button type="button" aria-label="PDF" title="PDF" aria-pressed={mode === 'pdf'} onClick={() => onMode('pdf')}><Icon name="paper" size={15}/><span>PDF</span></button>
    <button type="button" aria-label={t('Uncommitted')} aria-pressed={mode === 'changes'} title={t('Everything in the paper folder since the last commit, yours or from applied tasks. Revert single changes or commit them all.')} onClick={() => onMode('changes')}><Icon name="diff" size={15}/><span>{t('Uncommitted')}</span></button>
  </div>;
}
