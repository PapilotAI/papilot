import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { MathPlugins } from './math-plugins.ts';
import { t, useLanguage } from './i18n.ts';
import { copyText } from './owner-window.ts';

// Host paths are references, not routes on the Papilot web server. Clicking
// copies the path, including line numbers, even over Tailscale HTTP.
function FileReference({ path, children }: { path: string; children: ReactNode }) {
  // The reply around it is memoized, so its label follows the language itself.
  useLanguage();
  const [copied, setCopied] = useState(false);
  async function copy(button: HTMLElement) {
    let value = path;
    try { value = decodeURI(path); } catch { /* Keep literal percent signs. */ }
    setCopied(await copyText(value, button));
  }
  return <button type="button" className="file-reference" title={path} aria-label={copied ? t('Copied path') : t('Copy path: {path}', { path })} onClick={event => void copy(event.currentTarget)}>{children}</button>;
}

import { hasMath, normalizeMath } from '../../engine/src/web/markdown-source.ts';
export { hasMath, normalizeMath };

let loadedMath: MathPlugins | null = null, loadingMath: Promise<MathPlugins> | null = null;
export function useMath(wanted: boolean) {
  const [math, setMath] = useState(loadedMath);
  useEffect(() => {
    if (!wanted || math) return;
    let live = true;
    loadingMath ??= import('./math.ts').then(module => loadedMath = module.math);
    loadingMath.then(value => { if (live) setMath(value); }, () => { loadingMath = null; });
    return () => { live = false; };
  }, [wanted, math]);
  return wanted ? math : null;
}

// Defined once: a component created during render is a new element type each
// time, so React would rebuild every heading, link and table on every render.
const components: Components = {
  h1: ({ children }) => <h3>{children}</h3>,
  h2: ({ children }) => <h4>{children}</h4>,
  h3: ({ children }) => <h5>{children}</h5>,
  h4: ({ children }) => <h6>{children}</h6>,
  h5: ({ children }) => <h6>{children}</h6>,
  a: ({ href, children, title }) => !href ? <>{children}</> : /^(?:https?:\/\/|mailto:)/i.test(href)
    ? <a href={href} title={title} target="_blank" rel="noreferrer">{children}</a>
    : href.startsWith('#') ? <a href={href}>{children}</a> : <FileReference path={href}>{children}</FileReference>,
  table: ({ children }) => <div className="markdown-table"><table>{children}</table></div>,
  pre: ({ children }) => <pre tabIndex={0}>{children}</pre>,
  // Do not load arbitrary images embedded in agent output automatically.
  img: ({ alt }) => <span>{alt}</span>,
};
export const urlTransform = (url: string) => /^(?:https?:\/\/|mailto:|#)/i.test(url) || (!/^[a-z][a-z\d+.-]*:/i.test(url) && !url.startsWith('//')) ? url : '';
const plainPlugins = [remarkGfm];

// Renders agent replies. Raw HTML stays text, only web and mail links open,
// and mathematics is typeset once KaTeX has loaded (until then it shows as written).
export const MarkdownView = memo(function MarkdownView({ text, math }: { text: string; math?: MathPlugins | null }) {
  const remarkPlugins = useMemo(() => math?.remark ? [remarkGfm, ...math.remark] : plainPlugins, [math]);
  return <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={math?.rehype} urlTransform={urlTransform} components={components}>{math ? normalizeMath(text) : text}</ReactMarkdown>;
});

// Parsing is the costly part, so a reply renders again only when its text changes.
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <MarkdownView text={text} math={useMath(hasMath(text))}/>;
});
