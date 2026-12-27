// The viewer's translations, in place of the workspace's `locales/index.ts` in the viewer build (see vite.config.ts).
// The workspace bundles every language. A page opened once from a link loads only the reader's, before it renders.
import type { Language } from '../../../engine/src/locales.ts';

const none = (): Record<Language, Record<string, string>> => ({ en: {}, 'zh-Hans': {}, 'zh-Hant': {}, ja: {}, ko: {}, de: {}, fr: {}, es: {}, pt: {}, it: {}, sv: {} });
export const messages = none();
// The viewer words a failed request itself, from its code; it never shows the service's text.
export const errorMessages = none();

const catalogs: Record<Exclude<Language, 'en'>, () => Promise<Record<string, string>>> = {
  // Curated Chinese takes precedence over generated entries, as in the workspace.
  'zh-Hans': async () => ({ ...(await import('../locales/zh-CN.json')).default, ...(await import('../zh-CN.ts')).zhCN }),
  'zh-Hant': async () => (await import('../locales/zh-Hant.json')).default,
  ja: async () => (await import('../locales/ja.json')).default,
  ko: async () => (await import('../locales/ko.json')).default,
  de: async () => (await import('../locales/de.json')).default,
  fr: async () => (await import('../locales/fr.json')).default,
  es: async () => (await import('../locales/es.json')).default,
  pt: async () => (await import('../locales/pt.json')).default,
  it: async () => (await import('../locales/it.json')).default,
  sv: async () => (await import('../locales/sv.json')).default,
};

/** Loads a language's messages. English is the source text and needs none. */
export async function loadMessages(language: Language): Promise<void> {
  if (language !== 'en') Object.assign(messages[language], await catalogs[language]());
}
