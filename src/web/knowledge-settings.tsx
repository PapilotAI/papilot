import { useEffect, useId, useState } from 'react';
import type { Project } from '../shared.ts';
import { BUDGET_MAX, type Settings, type Shelf } from '../knowledge.ts';
import { t } from './i18n.ts';
import './knowledge.css';

type API = <T>(route: string, body?: unknown) => Promise<T>;
export interface KnowledgeSettingsOptions { project?: Project; api: API }

function displayBudget(value: number) {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(3))}M`;
  if (value >= 10_000) return `${Number((value / 10_000).toFixed(3))}w`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(3))}k`;
  return String(value);
}

function parseBudget(text: string) {
  const match = /^\s*(\d+(?:\.\d*)?|\.\d+)\s*([kwm])?\s*$/i.exec(text);
  if (!match) return NaN;
  const scale = match[2]?.toLowerCase() === 'm' ? 1_000_000 : match[2]?.toLowerCase() === 'w' ? 10_000 : match[2]?.toLowerCase() === 'k' ? 1_000 : 1;
  return Math.round(Number(match[1]) * scale);
}

function BudgetInput({ id, label, value, onSave }: { id: string; label: string; value: number; onSave: (value: number) => void }) {
  const [draft, setDraft] = useState(() => displayBudget(value));
  useEffect(() => { setDraft(displayBudget(value)); }, [value]);
  const commit = () => {
    const next = parseBudget(draft);
    if (Number.isFinite(next) && next >= 1 && next <= BUDGET_MAX) {
      if (next !== value) onSave(next);
      setDraft(displayBudget(next));
    } else setDraft(displayBudget(value));
  };
  return <span className="kn-budget">
    <input id={id} type="text" inputMode="decimal" value={draft} aria-label={label}
      onChange={event => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commit(); } }}/>
  </span>;
}

// Settings → Writing libraries: budgets for the current paper's writing
// libraries. The library sources and modes stay in the Knowledge base panel.
export function KnowledgeSettings({ project, api }: KnowledgeSettingsOptions) {
  const prefix = useId();
  const [shelf, setShelf] = useState<Shelf | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!project) return;
    let live = true;
    setShelf(null); setError('');
    api<Shelf>(`/projects/${encodeURIComponent(project.id)}/knowledge`, { action: 'open' }).then(
      value => { if (live) setShelf(value); },
      failure => { if (live) setError(failure instanceof Error ? failure.message : String(failure)); },
    );
    return () => { live = false; };
  }, [api, project]);
  if (!project) return <div className="settings-page"><p className="settings-intro">{t('Open a paper to edit its writing library budgets.')}</p></div>;
  if (error) return <div className="settings-page"><p className="settings-warning" role="alert">{error}</p></div>;
  if (!shelf) return <div className="settings-page"><p role="status">{t('Loading…')}</p></div>;
  const save = (patch: Partial<Settings>) => {
    setError('');
    void api<Shelf>(`/projects/${encodeURIComponent(project.id)}/knowledge`, {
      action: 'settings', doc: shelf.doc, settings: { ...shelf.settings, ...patch },
    }).then(setShelf, failure => setError(failure instanceof Error ? failure.message : String(failure)));
  };
  const fields: [keyof Pick<Settings, 'budget' | 'translateBudget' | 'taskBudget' | 'domainBudget' | 'styleBudget'>, string][] = [
    ['budget', t('Token budget')],
    ['translateBudget', t('Polish / translation budget')],
    ['taskBudget', t('Other tasks budget')],
    ['domainBudget', t('Domain knowledge budget')],
    ['styleBudget', t('Writing style budget')],
  ];
  return <div className="settings-page">
    <section aria-labelledby="settings-knowledge-budgets">
      <h3 id="settings-knowledge-budgets" className="settings-section-title">{t('Token budget settings')}</h3>
      <div className="settings-card">
        {fields.map(([key, label]) => {
          const id = `${prefix}-${key}`;
          return <div className="settings-row settings-choice" key={key}>
            <div className="settings-text"><label className="settings-name" htmlFor={id}>{label}</label></div>
            <BudgetInput id={id} label={label} value={shelf.settings[key]} onSave={value => save({ [key]: value })}/>
          </div>;
        })}
      </div>
    </section>
  </div>;
}
