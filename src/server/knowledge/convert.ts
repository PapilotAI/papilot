import path from 'node:path';
import yauzl from 'yauzl';
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import type { ReviewLine } from '../ai-review.ts';
import type { ZoteroNoteAnnotation as ZoteroAnnotation, ZoteroNote } from '../zotero.ts';

export function pdfMarkdown(lines: ReviewLine[]) {
  const margins = new Map<string, Set<number>>();
  const edge = (l: ReviewLine) => l.rect[1] < .085 || l.rect[3] > .925;
  for (const l of lines) if (edge(l)) {
    if (!margins.has(l.text)) margins.set(l.text, new Set());
    margins.get(l.text)!.add(l.page);
  }
  let result = '', previousHeading = false, previous: ReviewLine | undefined;
  for (const l of lines) {
    const s = l.text.replace(/^\d{3,4}\s+(?=\D)/, match => l.rect[0] < .05 ? '' : match);
    if (edge(l) && (/^\d+$/.test(s) || (margins.get(s)?.size ?? 0) > 1)) continue;
    const heading = /^(?:\d+(?:\.\d+)*\.?\s+)?(?:abstract|introduction|related work|method(?:ology|s)?|experiments?|results?|discussion|conclusions?|references|appendix|摘要|引言|结论|参考文献)$/i.test(s);
    const same = previous && previous.page === l.page && l.rect[1] >= previous.rect[1] &&
      l.rect[1] - previous.rect[3] < .012 && !heading && !previousHeading;
    if (!previous || previous.page !== l.page) result += '\n\n<!-- page '+(l.page+1)+' -->\n\n';
    else if (!same || /^(?:[•▪]|(?:Definition|Theorem|Lemma|Proof|Figure|Table)\b)/.test(s)) result += '\n\n';
    else if (/[a-z]-$/.test(result) && /^[a-z]/.test(s) && !/\b(self|state|cross|data|non|multi|well|pre|post)-$/i.test(result)) result = result.slice(0,-1);
    else if (!/[\p{Script=Han}。！？，]$/u.test(result)) result += ' ';
    result += (heading ? '## ' : '') + s;
    previousHeading = heading;
    previous = l;
  }
  return result.trim();
}

// Only expand files explicitly included in the upload. Never execute TeX or resolve host paths.
export function texMarkdown(main: string, files: Map<string,string>) {
  const seen = new Set<string>();
  const read = (file: string): string => {
    if (seen.has(file) || !files.has(file)) return '[Unresolved include: '+file+']';
    seen.add(file);
    const content = files.get(file)!;
    let body = file !== main || !content.includes('\\begin{document}'), line = 0, raw = '';
    return content.split(/\r?\n/).map(original => {
      line++;
      let s = original.replace(/(?<!\\)%.*/, '');
      if (raw) { if (s.includes('\\end{'+raw+'}')) raw = ''; return original; }
      const env = s.match(/\\begin\{(align\*?|equation\*?|tabular\*?|tikzpicture|verbatim|lstlisting|gather\*?)\}/)?.[1];
      if (env) { if (!s.includes('\\end{'+env+'}')) raw = env; return original; }
      s = s.replace(/\\(?:input|include)\s*\{([^{}]+)\}/g, (_, name:string) =>
        '\n'+read(path.posix.join(path.posix.dirname(file),name.endsWith('.tex') ? name : name+'.tex'))+'\n');
      if (s.includes('\\begin{document}')) body = true;
      if (!body) return s;
      if (!s.trim()) return '';
      return '<!-- '+file.replace(/--/g,'-')+':'+line+' -->\n'+s
        .replace(/\\(chapter|section|subsection|subsubsection|paragraph)\*?\{([^{}]+)\}/g, (_,cmd,title) => '#'.repeat(['chapter','section','subsection','subsubsection','paragraph'].indexOf(cmd)+1)+' '+title)
        .replace(/\\(textbf|textit|emph)\{([^{}]+)\}/g, (_,cmd,v)=>cmd==='textbf'?'**'+v+'**':'*'+v+'*')
        .replace(/\\item\b/g,'-').replace(/\\(?:begin|end)\{(?:document|enumerate|itemize)\}/g,'')
        .replace(/\\begin\{abstract\}/g,'## Abstract\n').replace(/\\end\{abstract\}/g,'')
        .replace(/\\caption\{([^{}]+)\}/g,'**Caption** $1').replace(/\\includegraphics(?:\[[^\]]*\])?\{([^{}]+)\}/g,'![]($1)');
    }).join('\n');
  };
  return read(main);
}

export async function docxMarkdown(data:Buffer) {
  const zip = await new Promise<yauzl.ZipFile>((resolve,reject)=>yauzl.fromBuffer(data,{lazyEntries:true},(e,z)=>e?reject(e):resolve(z)));
  try {
    const xml = await new Promise<string>((resolve,reject)=>{
      zip.on('error', reject).on('end',()=>reject(new Error('Missing Word document.'))).on('entry',(entry:yauzl.Entry)=>{
        if (entry.fileName !== 'word/document.xml') return zip.readEntry();
        if (entry.uncompressedSize > 32*1024*1024) return reject(new Error('Word XML exceeds 32 MB.'));
        zip.openReadStream(entry,(e,stream)=>{
          if (e) return reject(e);
          let content = '';
          stream.setEncoding('utf8').on('data',chunk=>content+=chunk).on('error',reject).on('end',()=>resolve(content));
        });
      });
      zip.readEntry();
    });
    return xml.replace(/<w:pStyle\b[^>]*w:val="Heading(\d)"[^>]*>/gi,(_,level)=>'#'.repeat(+level)+' ')
      .replace(/<w:tab\b[^>]*>/g,'\t').replace(/<\/w:p>/g,'\n\n').replace(/<\/w:tc>/g,' | ').replace(/<\/w:tr>/g,'\n')
      .replace(/<[^>]*>/g,'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').trim();
  } finally { zip.close(); }
}

const HTML_IGNORE = new Set(['script', 'style', 'head', 'meta', 'link', 'noscript', 'svg', 'template']);
const HTML_BLOCKS = new Set(['address', 'article', 'aside', 'div', 'figcaption', 'figure', 'footer', 'header', 'main', 'nav', 'section', 'table', 'ul', 'ol']);
const compactLine = (value: string) => value.replace(/[ \t]+/g, ' ').trim();

/** Convert a Zotero note's HTML into plain Markdown without running or keeping
 * scripts, styles or raw tags. Unknown elements keep their readable text. */
export function htmlMarkdown(html: string): string {
  const root = parseFragment(html);
  const walk = (node: DefaultTreeAdapterMap['node'], listDepth = 0): string => {
    if (node.nodeName === '#text') return 'value' in node ? node.value : '';
    if (!('tagName' in node)) return 'childNodes' in node ? node.childNodes.map(child => walk(child, listDepth)).join('') : '';
    const tag = node.tagName.toLowerCase();
    if (HTML_IGNORE.has(tag)) return '';
    const children = node.childNodes.map(child => walk(child, listDepth + (tag === 'ul' || tag === 'ol' ? 1 : 0))).join('');
    if (tag === 'br') return '\n';
    if (tag === 'img') return node.attrs.find(attr => attr.name === 'alt')?.value || '';
    if (tag === 'hr') return '\n---\n';
    if (/^h[1-6]$/.test(tag)) {
      const title = compactLine(children);
      return title ? `\n\n${'#'.repeat(Number(tag[1]))} ${title}\n\n` : '';
    }
    if (tag === 'li') {
      const indent = '  '.repeat(Math.max(0, listDepth - 1));
      const text = children.trim().replace(/\n+/g, '\n' + indent + '  ');
      return `\n${indent}- ${text}`;
    }
    if (tag === 'ul' || tag === 'ol') return children + (children.trim() ? '\n' : '');
    if (tag === 'blockquote') {
      const text = children.trim();
      return text ? '\n\n' + text.split('\n').map(line => `> ${line}`).join('\n') + '\n\n' : '';
    }
    if (tag === 'pre') return '\n\n```\n' + children.replace(/\n{3,}/g, '\n\n').trim() + '\n```\n\n';
    if (tag === 'code') {
      const text = children.replace(/\n/g, ' ');
      return text ? '`' + text + '`' : '';
    }
    if (tag === 'strong' || tag === 'b') {
      const text = children.trim();
      return text ? `**${text}**` : '';
    }
    if (tag === 'em' || tag === 'i') {
      const text = children.trim();
      return text ? `*${text}*` : '';
    }
    if (tag === 'a') {
      const text = compactLine(children);
      const href = node.attrs.find(attr => attr.name === 'href')?.value;
      const safe = href && !/^\s*(?:javascript|data|vbscript):/i.test(href) ? href : null;
      if (!text) return safe ?? '';
      return safe && safe !== text ? `[${text}](${safe})` : text;
    }
    if (tag === 'td' || tag === 'th') return compactLine(children) + ' | ';
    if (tag === 'tr') return '\n' + children;
    if (tag === 'p') return children.trim() ? `\n\n${children.trim()}\n\n` : '';
    if (HTML_BLOCKS.has(tag)) return `\n\n${children.trim()}\n\n`;
    return children;
  };
  return walk(root)
    .replace(/\u00a0/g, ' ')
    .split('\n').map(line => line.replace(/[ \t]+$/g, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A paper's highlights and notes from Zotero as one Markdown source, ordered
 * with the annotations first and their page labels kept as anchors. */
export function zoteroNotesMarkdown(title: string, annotations: ZoteroAnnotation[], notes: ZoteroNote[]): string {
  const out: string[] = [`# ${title.replace(/\s+/g, ' ').trim()}`];
  if (annotations.length) {
    out.push('', '## Annotations');
    for (const annotation of annotations) {
      const quote = annotation.text.replace(/\s+/g, ' ').trim();
      const comment = annotation.comment.replace(/\s+/g, ' ').trim();
      const page = annotation.page ? ` (p. ${annotation.page})` : '';
      if (quote) out.push('', `-${page} ${quote}`);
      else if (comment) out.push('', `-${page}`);
      if (comment) out.push(quote ? `  Comment: ${comment}` : `  ${comment}`);
    }
  }
  if (notes.length) {
    out.push('', '## Notes');
    notes.forEach((note, index) => {
      const heading = note.title.replace(/\s+/g, ' ').trim() || `Note ${index + 1}`;
      const body = htmlMarkdown(note.html);
      out.push('', `### ${heading}`, '', body || '');
    });
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
