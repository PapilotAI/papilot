import { changedRange, openSource } from './source.js';

const t = key => chrome.i18n.getMessage(key);
document.documentElement.lang = chrome.i18n.getUILanguage();
for (const element of document.querySelectorAll('[data-i18n]')) element.textContent = t(element.dataset.i18n);
const byId = id => document.getElementById(id);
const download = byId('download'), pair = byId('pair'), review = byId('review'), changes = byId('changes');
const tabId = Number(location.hash.slice(1));
let project, documentId, base, handle, proposed;

async function source(edit) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const match = /^https:\/\/(?:www\.)?overleaf\.com\/project\/([a-f\d]{24})\/?(?:[?#].*)?$/i.exec(tab?.url || '');
  if (!match || project && match[1] !== project) throw new Error(t('project'));
  project = match[1];
  byId('project').textContent = (tab.title || 'Overleaf') + ' · ' + project.slice(-8);
  const archive = byId('archive');
  archive.href = new URL('/project/' + project + '/download/zip', tab.url).href;
  archive.hidden = false;
  const target = documentId ? { tabId, documentIds: [documentId] } : { tabId };
  const [injection] = await chrome.scripting.executeScript({
    target, world: 'MAIN', func: openSource, args: [project, edit ?? null],
  }).catch(() => []);
  const result = injection?.result;
  if (!result || result.error) throw new Error(t(result?.error || 'unavailable'));
  documentId = injection.documentId;
  if (base && (base.id !== result.id || base.name !== result.name)) throw new Error(t('wrongDoc'));
  return result;
}

async function localText(selected) {
  const file = await selected.getFile();
  if (file.name !== base.name) throw new Error(t('wrongFile'));
  if (file.size > 2_000_000) throw new Error(t('large'));
  const bytes = await file.arrayBuffer();
  let value;
  try { value = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(t('utf8')); }
  if (value.includes('\0')) throw new Error(t('utf8'));
  return value.replace(/\r\n?/g, '\n');
}

// Serialize user gestures, including file pickers, without keeping a background session.
let busy = false;
async function run(action) {
  if (busy) return;
  busy = true;
  try { byId('status').textContent = t(await action()); }
  catch (error) { if (error.name !== 'AbortError') byId('status').textContent = error.message; }
  finally { busy = false; }
}

download.onclick = () => run(async () => {
  const current = await source();
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([current.text], { type: 'text/plain;charset=utf-8' }));
  link.href = url; link.download = current.name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return 'downloaded';
});

pair.onclick = () => run(async () => {
  const [selected] = await window.showOpenFilePicker();
  handle = undefined; proposed = undefined; review.hidden = true; changes.hidden = true;
  const text = await localText(selected);
  const current = await source();
  if (current.text !== text) throw new Error(t('mismatch'));
  base = current; handle = selected; proposed = undefined;
  review.hidden = false; changes.hidden = true;
  return 'paired';
});

review.onclick = () => run(async () => {
  changes.hidden = true;
  proposed = undefined;
  const current = await source();
  if (current.text !== base.text) throw new Error(t('remoteChanged'));
  const text = await localText(handle);
  if (text === base.text) return 'same';
  proposed = text;
  const { from, to, insert } = changedRange(base.text, text);
  byId('old').textContent = base.text.slice(from, to);
  byId('new').textContent = insert;
  changes.hidden = false;
  return 'preview';
});

byId('apply').onclick = () => run(async () => {
  changes.hidden = true;
  if (proposed === undefined || await localText(handle) !== proposed) throw new Error(t('localChanged'));
  const current = await source({ id: base.id, name: base.name, base: base.text, ...changedRange(base.text, proposed) });
  if (current.text !== proposed) throw new Error(t('unexpected'));
  base = current; proposed = undefined;
  return 'applied';
});

run(async () => {
  base = await source();
  byId('file').textContent = base.name;
  download.disabled = false;
  if (!window.showOpenFilePicker) return 'noPicker';
  pair.disabled = false;
  return 'ready';
});
