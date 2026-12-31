import { useContext, useState } from 'react';
import { bindingLabel, keyBinding, reservedBinding, useShortcuts } from '../shortcuts.ts';
import { t } from '../i18n.ts';
import { Voice } from './dictation.tsx';
import { shortcutBinding } from './session.ts';

export function DictationKey() {
  const voice = useContext(Voice), shortcuts = useShortcuts();
  const [listen, capture] = useState(false), [error, fail] = useState(false);
  if (!voice) return null;
  const cancel = () => { capture(false); fail(false); };
  return <div className="voice-test">
    <button type="button" className="button secondary compact" onBlur={cancel} onClick={() => capture(true)}
      aria-label={t('Dictation shortcut')} aria-pressed={listen} onKeyDown={e => {
        if (!listen || e.key === 'Tab') return;
        e.preventDefault(); e.stopPropagation();
        if (e.key === 'Escape') { cancel(); return; }
        const binding = keyBinding(e.nativeEvent);
        if (!binding) return;
        if (!(e.ctrlKey || e.metaKey || e.altKey) || reservedBinding(binding) ||
          Object.values(shortcuts).some(keys => keys.includes(binding))) { fail(true); return; }
        voice.save({ binding }); cancel();
      }}>{listen ? t('Press a shortcut') : bindingLabel(shortcutBinding(voice.prefs))}</button>
    {voice.prefs.binding && <button type="button" className="link-button" onClick={() => voice.save({ binding: '' })}>{t('Reset')}</button>}
    {error && <span role="alert">{t('Choose an unused shortcut with Ctrl, ⌘ or Alt.')}</span>}
  </div>;
}
