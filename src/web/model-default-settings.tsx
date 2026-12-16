import { useEffect, useState } from 'react';
import type { AgentId } from '../shared.ts';
import type { AgentOption } from './agent-picker.tsx';
import { shownModels } from './agent-choice.ts';
import { ChipSelect } from './chip-select.tsx';
import { t } from './i18n.ts';
import { formatModelSelectLabel, formatModelSlug } from './model-search.ts';

export interface ModelDefaultSettingsProps {
  agents: AgentOption[];
  quick?: QuickModelApi;
  singleAgent?: boolean;
}
export interface QuickModel { agent: AgentId; model: string | null; effort: string | null }
export interface QuickModelApi { load: () => Promise<{ choice: QuickModel | null }>; save: (choice: QuickModel | null) => Promise<{ choice: QuickModel | null }> }

// Host-side background job model; composer model & thinking level live directly in the picker.
export function ModelDefaultSettings({ agents, quick, singleAgent }: ModelDefaultSettingsProps) {
  const single = singleAgent ?? agents.length === 1;
  if (!quick) return null;
  return <QuickModelSettings agents={agents.filter(option => option.value !== 'collaboration' && option.value !== 'chatgpt' && option.runtime?.supportsReadOnlyTasks !== false)} api={quick} single={single}/>;
}

// The model for quick background jobs, saved on the Papilot host because
// those jobs run there: checking citations and naming tasks.
function QuickModelSettings({ agents, api, single = false }: { agents: AgentOption[]; api: QuickModelApi; single?: boolean }) {
  const [choice, setChoice] = useState<QuickModel | null | undefined>(undefined), [error, setError] = useState('');
  useEffect(() => { void api.load().then(result => setChoice(result.choice), failure => setError(failure instanceof Error ? failure.message : String(failure))); }, [api]);
  const options = [{ value: 'auto', label: t('Automatic') },
    ...agents.flatMap(option => {
      const shown = shownModels(option.runtime, choice?.agent === option.value ? choice.model ?? undefined : undefined);
      const missingSaved = choice?.agent === option.value && choice.model && !shown.some(item => item.id === choice.model)
        ? [{ id: choice.model, name: choice.model }]
        : [];
      const models = [...shown, ...missingSaved];
      return models.map(item => ({ value: JSON.stringify([option.value, item.id]), label: formatModelSelectLabel(item, models), ...(single ? {} : { group: option.label }) }));
    })];
  const value = choice ? JSON.stringify([choice.agent, choice.model]) : 'auto';
  if (choice && !options.some(option => option.value === value)) options.push({ value, label: choice.model ? formatModelSlug(choice.model) : choice.agent, ...(single ? {} : { group: agents.find(option => option.value === choice.agent)?.label || choice.agent }) });
  const save = (next: QuickModel | null) => { setError(''); void api.save(next).then(result => setChoice(result.choice), failure => setError(failure instanceof Error ? failure.message : String(failure))); };
  return <div className="settings-row settings-choice">
    <div className="settings-text"><span className="settings-name">{t('Quick model')}</span><p>{t('Checks citations and names tasks. Automatic uses each agent’s small model.')}</p>{error && <p role="alert">{error}</p>}</div>
    <ChipSelect className="settings-model-select" label={t('Quick model')} value={value} disabled={choice === undefined} options={options} onChange={chosen => {
      if (chosen === 'auto') return save(null);
      const [agent, model] = JSON.parse(chosen) as [AgentId, string];
      save({ agent, model, effort: null });
    }}/>
  </div>;
}
