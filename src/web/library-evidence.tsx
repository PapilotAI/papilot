import { useId, useState } from 'react';
import type { CitationEvidenceAdd, CitationFinding, LibraryNote, LibraryPaper, LibraryReport } from '../shared.ts';
import { citationLines, CitedSentence, EVIDENCE_CHANGED } from './evidence-marks.tsx';
import { t } from './i18n.ts';
import { WorkDialog, WorkPicker } from './library-dialogs.tsx';
import type { LibraryRequest } from './library-reader.tsx';
import { message, Retry, useLibraryRead, useWorkAction } from './library-work.tsx';

const path = (paper: string) => '/projects/' + encodeURIComponent(paper) + '/citations/evidence';

export async function removeEvidence(request: LibraryRequest, paper: string, id: string, key: string) {
  await request(path(paper) + '?' + new URLSearchParams({ id, key }), { method: 'DELETE' });
  window.dispatchEvent(new Event(EVIDENCE_CHANGED));
}

export function EvidenceDialog({ note, hash, paper, papers, request, close, saved, refresh }: {
  note: LibraryNote; hash: string; paper?: LibraryPaper; papers: LibraryPaper[]; request: LibraryRequest; close: () => void; saved: () => void; refresh: () => void;
}) {
  const [project, setProject] = useState(paper?.id ?? ''), [picked, setPicked] = useState('');
  const action = useWorkAction(), name = useId();
  const { data, error, retry } = useLibraryRead<LibraryReport>(request, project ? '/projects/' + encodeURIComponent(project) + '/library?online=0' : undefined);
  // Resolve membership against today's bibliography, including aliases for
  // this work. A suggestion's proposed key is never a citing sentence.
  const keys = new Set(data?.entries.filter(item => data.library.entries[item.id]?.workId === note.workId).map(item => item.key));
  const choices = data?.citations.flatMap(sentence => sentence.keys.filter(key => keys.has(key)).map(key =>
    ({ sentence, key, value: JSON.stringify([sentence.id, key]) }))) ?? [];
  const selection = choices.length === 1 ? choices[0] : choices.find(choice => choice.value === picked);
  function use(verdict: CitationEvidenceAdd['verdict']) {
    if (!selection) return;
    void action.run(async () => {
      const body: CitationEvidenceAdd = { id: selection.sentence.id, key: selection.key, noteId: note.id, noteUpdatedAt: note.updatedAt, pdfHash: hash, verdict };
      try {
        await request<CitationFinding>(path(project), { method: 'POST', body });
        window.dispatchEvent(new Event(EVIDENCE_CHANGED));
        saved();
      } catch (cause) {
        const code = (cause as { code?: string }).code;
        // What the page behind shows is as old as this request was.
        if (code !== 'STALE_PDF') retry();
        window.dispatchEvent(new Event(EVIDENCE_CHANGED));
        refresh();
        action.setError(code === 'STALE_PDF' ? t('The PDF changed. Reopen this work and choose a note on the current PDF.')
          : code === 'STALE_NOTE' ? t('This note changed. Check it again before using it as evidence.') : message(cause));
      }
    });
  }
  return <WorkDialog title={t('Use as evidence')} close={close} busy={action.busy} error={action.error}
    actions={!!choices.length && !error && <>
      <button type="button" className="button secondary" disabled={!selection || action.busy} onClick={() => use('partial')}>{t('Partly supported')}</button>
      <button type="button" className="button primary" disabled={!selection || action.busy} onClick={() => use('supported')}>{t('Supported')}</button>
    </>}>
    {!paper && <div className="work-field">{t('Your paper')}
      <WorkPicker value={project} icon="paper" items={papers} prompt={t('Find a paper…')} label={papers.find(item => item.id === project)?.name || t('Choose a paper…')}
        disabled={action.busy} onPick={id => { setProject(id); setPicked(''); action.setError(''); }}/>
    </div>}
    {project && (error ? <Retry error={error} retry={retry}/>
      : !data ? <span role="status">{t('Reading the bibliography…')}</span>
      : !choices.length ? <span role="status">{t('Papilot found no sentence in this paper that cites this work.')}</span>
      : <fieldset className="evidence-choices" disabled={action.busy}>
        <legend>{t('How well does this passage support the sentence?')}</legend>
        {choices.map(({ sentence, key, value }) => <label key={value}>
          {choices.length > 1 && <input type="radio" name={name} value={value} checked={picked === value} onChange={() => setPicked(value)}/>}
          <span><CitedSentence text={sentence.sentence}/><code>{sentence.file}:{citationLines(sentence, key).join(', ')} <span>{key}</span></code></span>
        </label>)}
      </fieldset>)}
  </WorkDialog>;
}
