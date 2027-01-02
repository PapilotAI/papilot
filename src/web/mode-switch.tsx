import { ActionMenu, type MenuAction } from './action-menu.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';

// PDF, Uncommitted or the rendered visual editor: the manuscript as it is (for
// reading and annotating), everything not yet committed shown in place on the
// full PDF, or editable typeset pages that write back to LaTeX. Not "Changes",
// which the Git panel calls its file list.
export type PdfMode = 'pdf' | 'changes';
export function ModeSwitch({ mode, onMode, visual }: {
  mode: PdfMode;
  onMode: (mode: PdfMode) => void;
  visual?: { active: boolean; disabled?: boolean; onToggle: () => void };
}) {
  return <div className="pdf-modes" role="group" aria-label={t('Show')}>
    <button type="button" aria-label="PDF" title="PDF" aria-pressed={mode === 'pdf' && !visual?.active} onClick={() => onMode('pdf')}><Icon name="paper" size={15}/><span>PDF</span></button>
    {visual && <button type="button" aria-label={t('Visual editor')} aria-pressed={visual.active} disabled={visual.disabled} title={t('Visual editor')} onClick={visual.onToggle}><Icon name="heading" size={15}/><span>{t('Visual editor')}</span></button>}
    <button type="button" aria-label={t('Uncommitted')} aria-pressed={mode === 'changes' && !visual?.active} title={t('Everything in the paper folder since the last commit, yours or from applied tasks. Revert single changes or commit them all.')} onClick={() => onMode('changes')}><Icon name="diff" size={15}/><span>{t('Uncommitted')}</span></button>
  </div>;
}

export interface PageLayout { continuous: boolean; paired: boolean }

interface LayoutProps {
  layout: PageLayout; compare: boolean; onChange: (next: PageLayout) => void;
}

function layoutActions({ layout, compare, onChange }: LayoutProps): MenuAction[] {
  const paired = compare || layout.paired;
  return [
    { label: t('Continuous scrolling'), toggled: layout.continuous, icon: <Icon name="continuousPages" size={16}/>,
      select: () => onChange({ ...layout, continuous: !layout.continuous }) },
    { label: t('Single page'), checked: !paired, disabled: compare, icon: <Icon name="singlePage" size={16}/>,
      select: () => onChange({ ...layout, paired: false }) },
    { label: compare ? t('Before and after') : t('Two pages'), checked: paired, disabled: compare, icon: <Icon name="pairedPages" size={16}/>,
      select: () => onChange({ ...layout, paired: true }) },
  ];
}

export function PageLayoutButtons(props: LayoutProps) {
  return <div className="pdf-modes page-layout" role="group" aria-label={t('Page layout')}>
    {layoutActions(props).map(action => <button key={action.label} type="button" title={action.label} aria-label={action.label}
      aria-pressed={action.toggled ?? action.checked} disabled={action.disabled} onClick={action.select}>{action.icon}</button>)}
  </div>;
}

export function PageLayoutMenu({ layout, onChange, drag, suggestion }: Omit<LayoutProps, 'compare'> & { drag?: MenuAction; suggestion?: MenuAction }) {
  const actions = layoutActions({ layout, compare: false, onChange });
  if (drag) actions.push({ ...drag, divider: true });
  if (suggestion) actions.push(suggestion);
  const title = suggestion ? [t('Page layout'), suggestion.label, suggestion.hint].join(' · ') : undefined;
  return <ActionMenu label={t('Page layout')} title={title} align="start" actions={actions}
    className={'icon-button pdf-layout-trigger' + (drag?.toggled ? ' active' : '')}>
    {suggestion ? suggestion.icon : <Icon name={layout.paired ? 'pairedPages' : 'singlePage'} size={16}/>}
    <Icon name="chevronDown" size={10}/>
  </ActionMenu>;
}
