import { memo, useEffect, useMemo, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { sourceLines, withoutFrontMatter } from '../../engine/src/web/markdown-source.ts';
import { hasMath, normalizeMath, urlTransform, useMath } from './markdown.tsx';

export type Lines = [number, number];

/** The block's source lines in the editor's terms: a 0-based start and an exclusive end. */
export function blockLines(element: Element | null): Lines | null {
  const match = /^(\d+)-(\d+)$/.exec(element?.closest('[data-line]')?.getAttribute('data-line') ?? '');
  return match ? [Number(match[1]) - 1, Number(match[2])] : null;
}

/** True when `src` is a relative path beside the Markdown document. */
export function isLocalAssetPath(src: string | undefined): src is string {
  const trimmed = src?.trim() ?? '';
  return Boolean(trimmed) && !trimmed.startsWith('/') && !trimmed.startsWith('\\') && !trimmed.startsWith('//') && !trimmed.startsWith('#') && !/^[a-z][a-z\d+.-]*:/i.test(trimmed);
}

function DocumentImage({ src, alt, title, resolve }: { src?: string; alt?: string; title?: string; resolve?: (src: string) => string | null }) {
  const url = src && resolve ? resolve(src) : null;
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [url]);
  if (!url || broken) return <span className="document-image">{alt || ''}</span>;
  return <img src={url} alt={alt ?? ''} title={title} loading="lazy" decoding="async" onError={() => setBroken(true)}/>;
}

function buildComponents(resolveAsset?: (src: string) => string | null): Components {
  return {
    // Relative links point beside the author's file, which is not served.
    a: ({ href, children, title, node: _node, ...rest }) => !href || !/^(?:https?:\/\/|mailto:|#)/i.test(href) ? <>{children}</> : href.startsWith('#')
      ? <a href={href} title={title} {...rest}>{children}</a>
      : <a href={href} title={title} target="_blank" rel="noopener noreferrer" {...rest}>{children}</a>,
    img: ({ src, alt, title }) => <DocumentImage src={src} alt={alt} title={title} resolve={resolveAsset}/>,
  };
}

const defaultComponents = buildComponents();
const linesPlugin = sourceLines(), rehypeLines = [linesPlugin];

/** A Markdown document, rendered the way agent replies are: raw HTML stays
 *  text, local images resolve through the server, and mathematics is typeset
 *  once KaTeX has loaded. */
export const DocumentPage = memo(function DocumentPage({ text, assetUrl }: { text: string; assetUrl?: (src: string) => string | null }) {
  const math = useMath(hasMath(text));
  const remarkPlugins = useMemo(() => math ? [remarkGfm, ...math.remark] : [remarkGfm], [math]);
  const rehypePlugins = useMemo(() => math ? [...math.rehype, linesPlugin] : rehypeLines, [math]);
  const components = useMemo(() => assetUrl ? buildComponents(assetUrl) : defaultComponents, [assetUrl]);
  const source = withoutFrontMatter(text.replace(/\r\n?/g, '\n'));
  return <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} urlTransform={urlTransform} components={components}>{math ? normalizeMath(source, true) : source}</ReactMarkdown>;
});
