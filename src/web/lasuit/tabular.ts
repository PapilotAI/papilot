// Adapted from LaSuit 0.1.0, src/latex/tabular.ts.
import { isEscaped, matchBrace, matchBracket } from './texScanner.ts';

export type TabularAlign = 'l' | 'c' | 'r';
export type TabularWidthType = 'none' | 'p' | 'm' | 'b';

export interface TabularColumn {
  align: TabularAlign;
  widthType: TabularWidthType;
  width: string;
}

export interface TabularRow {
  cells: string[];
  leadingComments: string[];
  ruleAfter: boolean;
  trailingComment?: string;
  spacing?: string;
}

export interface TabularModel {
  env: string;
  /** Whole environment range [start, end) in the document. */
  start: number;
  end: number;
  /** Offset just after the column specification (start of the body). */
  contentStart: number;
  contentEnd: number;
  position: string;
  columns: TabularColumn[];
  /** vlines[i] is the vertical line before column i; vlines[columns.length] is after the last column. */
  vlines: boolean[];
  topRule: boolean;
  rows: TabularRow[];
  tailComments: string[];
  booktabs: boolean;
}

export interface TabularUnsupported {
  supported: false;
  env: string;
  start: number;
  end: number;
  reason: string;
}

export interface TabularSupported {
  supported: true;
  model: TabularModel;
}

export type TabularParseResult = TabularSupported | TabularUnsupported;

export interface EnvRange {
  env: string;
  start: number;
  end: number;
  beginEnd: number;
  contentStart: number;
  contentEnd: number;
}

export const TABLE_ENVS: ReadonlySet<string> = new Set([
  'tabular',
  'tabular*',
  'tabularx',
  'longtable',
  'tabu',
  'longtabu',
  'tblr',
]);

/** Find table-like environments (tabular, tabularx, longtable, ...) with balanced begin/end. */
export function findTableEnvironments(text: string): EnvRange[] {
  const re = /\\(begin|end)\s*\{([^{}]+)\}/g;
  const stack: { env: string; start: number; beginEnd: number; contentStart: number }[] = [];
  const out: EnvRange[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (isEscaped(text, m.index)) {
      continue;
    }
    if (m[1] === 'begin') {
      stack.push({
        env: m[2].trim(),
        start: m.index,
        beginEnd: re.lastIndex,
        contentStart: re.lastIndex,
      });
    } else {
      const name = m[2].trim();
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].env === name) {
          const b = stack[k];
          if (TABLE_ENVS.has(b.env)) {
            out.push({
              env: b.env,
              start: b.start,
              end: re.lastIndex,
              beginEnd: b.beginEnd,
              contentStart: b.contentStart,
              contentEnd: m.index,
            });
          }
          stack.length = k;
          break;
        }
      }
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

function parseColspec(
  raw: string,
): { columns: TabularColumn[]; vlines: boolean[] } | { error: string } {
  const columns: TabularColumn[] = [];
  const bars = new Set<number>();
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '|') {
      bars.add(columns.length);
      i++;
      continue;
    }
    if (ch === 'l' || ch === 'c' || ch === 'r') {
      columns.push({ align: ch, widthType: 'none', width: '' });
      i++;
      continue;
    }
    if (ch === 'p' || ch === 'm' || ch === 'b') {
      let j = i + 1;
      while (j < raw.length && /\s/.test(raw[j])) {
        j++;
      }
      if (raw[j] !== '{') {
        return { error: `列格式 "${ch}" 后缺少列宽 {...}。` };
      }
      const close = matchBrace(raw, j);
      if (close < 0) {
        return { error: '列宽的花括号不匹配。' };
      }
      const width = raw.slice(j + 1, close).trim();
      if (!width) {
        return { error: '列宽不能为空。' };
      }
      columns.push({ align: 'l', widthType: ch, width });
      i = close + 1;
      continue;
    }
    return {
      error: `不支持的列格式 "${ch}"（仅支持 l/c/r、p/m/b{宽度} 与竖线 |，其余请手动编辑）。`,
    };
  }
  if (columns.length === 0) {
    return { error: '列格式中没有列定义。' };
  }
  const vlines = Array.from({ length: columns.length + 1 }, (_, idx) => bars.has(idx));
  return { columns, vlines };
}

interface BodyParseOk {
  topRule: boolean;
  rows: TabularRow[];
  tailComments: string[];
  booktabs: boolean;
}

function parseBody(body: string, colCount: number): BodyParseOk | { error: string } {
  const rows: TabularRow[] = [];
  let topRule = false;
  let booktabsSeen = false;
  let cells: string[] = [];
  let cell = '';
  let pendingLeading: string[] = [];
  let trailingComment: string | undefined;
  let braceDepth = 0;
  let sawNewlineSinceRowEnd = true;
  let i = 0;

  const isBoundary = () => cells.length === 0 && cell.trim() === '';

  const flushRow = (spacing?: string) => {
    cells.push(cell.trim());
    rows.push({
      cells,
      leadingComments: pendingLeading,
      ruleAfter: false,
      trailingComment: trailingComment || undefined,
      spacing,
    });
    cells = [];
    cell = '';
    pendingLeading = [];
    trailingComment = undefined;
  };

  while (i < body.length) {
    const ch = body[i];

    // Comments (only meaningful outside braces? In TeX a % always starts a comment unless escaped)
    if (ch === '%' && braceDepth === 0) {
      let lineEnd = body.indexOf('\n', i);
      if (lineEnd < 0) {
        lineEnd = body.length;
      }
      const comment = body.slice(i, lineEnd).replace(/\r$/, '').trimEnd();
      if (isBoundary()) {
        if (rows.length > 0 && !sawNewlineSinceRowEnd) {
          const prev = rows[rows.length - 1];
          prev.trailingComment = prev.trailingComment ? `${prev.trailingComment} ${comment}` : comment;
        } else {
          pendingLeading.push(comment);
        }
        cell = '';
      } else {
        trailingComment = trailingComment ? `${trailingComment} ${comment}` : comment;
      }
      i = lineEnd;
      continue;
    }

    if (ch === '\n') {
      sawNewlineSinceRowEnd = true;
      if (isBoundary()) {
        cell = '';
      } else {
        cell += ch;
      }
      i++;
      continue;
    }
    if (ch === '\r') {
      i++;
      continue;
    }

    if (ch === '\\') {
      const next = body[i + 1];
      if (next === '\\' && braceDepth === 0) {
        // Row separator
        if (isBoundary() && cells.length === 0) {
          i += 2;
          sawNewlineSinceRowEnd = false;
          continue;
        }
        let j = i + 2;
        let spacing: string | undefined;
        if (body[j] === '[') {
          const close = matchBracket(body, j);
          if (close >= 0) {
            spacing = body.slice(j + 1, close).trim() || undefined;
            j = close + 1;
          }
        }
        flushRow(spacing);
        i = j;
        sawNewlineSinceRowEnd = false;
        continue;
      }
      if (next === undefined) {
        cell += ch;
        i++;
        continue;
      }
      if (!/[A-Za-z@]/.test(next)) {
        cell += ch + next;
        i += 2;
        sawNewlineSinceRowEnd = false;
        continue;
      }
      // Command word
      let j = i + 1;
      while (j < body.length && /[A-Za-z@]/.test(body[j])) {
        j++;
      }
      const word = body.slice(i + 1, j);
      if (
        braceDepth === 0 &&
        (word === 'hline' || word === 'toprule' || word === 'midrule' || word === 'bottomrule')
      ) {
        if (!isBoundary()) {
          return { error: `\\${word} 不在行边界上，请在源码中手动编辑。` };
        }
        // Optionally consume [..] or (..) arguments such as \toprule[1pt]
        let k = j;
        while (k < body.length && (body[k] === ' ' || body[k] === '\t')) {
          k++;
        }
        if (body[k] === '[') {
          const c = matchBracket(body, k);
          if (c >= 0) {
            k = c + 1;
            j = k;
          }
        }
        if (body[k] === '(') {
          const c = body.indexOf(')', k);
          if (c >= 0 && c - k < 40) {
            j = c + 1;
          }
        }
        cell = '';
        if (word === 'hline') {
          if (rows.length === 0) {
            topRule = true;
          } else {
            rows[rows.length - 1].ruleAfter = true;
          }
        } else {
          booktabsSeen = true;
          if (word === 'bottomrule') {
            if (rows.length > 0) {
              rows[rows.length - 1].ruleAfter = true;
            } else {
              topRule = true;
            }
          } else {
            // \toprule / \midrule
            if (rows.length === 0) {
              topRule = true;
            } else {
              rows[rows.length - 1].ruleAfter = true;
            }
          }
        }
        i = j;
        continue;
      }
      // Ordinary command: keep verbatim (braces are handled by subsequent iterations)
      cell += body.slice(i, j);
      i = j;
      sawNewlineSinceRowEnd = false;
      continue;
    }

    if (ch === '&' && braceDepth === 0) {
      cells.push(cell.trim());
      cell = '';
      i++;
      sawNewlineSinceRowEnd = false;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      cell += ch;
      i++;
      sawNewlineSinceRowEnd = false;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      cell += ch;
      i++;
      continue;
    }
    cell += ch;
    if (!/\s/.test(ch)) {
      sawNewlineSinceRowEnd = false;
    }
    i++;
  }

  if (!isBoundary() || cells.length > 0) {
    flushRow(undefined);
  }

  for (let idx = 0; idx < rows.length; idx++) {
    if (rows[idx].cells.length > colCount) {
      return {
        error: `第 ${idx + 1} 行有 ${rows[idx].cells.length} 个单元格，多于 ${colCount} 列，请在源码中手动检查。`,
      };
    }
  }

  return {
    topRule,
    rows,
    tailComments: pendingLeading,
    booktabs: booktabsSeen,
  };
}

export function parseTabularAt(text: string, env: EnvRange): TabularParseResult {
  const unsupported = (reason: string): TabularUnsupported => ({
    supported: false,
    env: env.env,
    start: env.start,
    end: env.end,
    reason,
  });

  if (env.env !== 'tabular') {
    return unsupported(`暂不支持 ${env.env} 环境，请在源码中手动编辑。`);
  }
  if (findTableEnvironments(text.slice(env.contentStart, env.contentEnd)).length > 0) {
    return unsupported('检测到嵌套表格，请在源码中手动编辑。');
  }

  let i = env.beginEnd;
  while (i < env.contentEnd && /\s/.test(text[i])) {
    i++;
  }
  let position = '';
  if (text[i] === '[') {
    const close = matchBracket(text, i);
    if (close < 0 || close > env.contentEnd) {
      return unsupported('无法解析 \\begin{tabular} 的可选位置参数，请在源码中手动编辑。');
    }
    position = text.slice(i + 1, close).trim();
    i = close + 1;
    while (i < env.contentEnd && /\s/.test(text[i])) {
      i++;
    }
  }
  if (text[i] !== '{') {
    return unsupported('未找到列格式 {...}。');
  }
  const colEnd = matchBrace(text, i);
  if (colEnd < 0 || colEnd > env.contentEnd) {
    return unsupported('列格式花括号不匹配。');
  }
  const colspecRaw = text.slice(i + 1, colEnd);
  const colParsed = parseColspec(colspecRaw);
  if ('error' in colParsed) {
    return unsupported(colParsed.error);
  }
  const bodyStart = colEnd + 1;
  const body = text.slice(bodyStart, env.contentEnd);

  if (
    /\\(multicolumn|multirow|cline|cmidrule|specialrule|noalign|addlinespace|hdashline|cdashline)\b/.test(
      body,
    )
  ) {
    return unsupported(
      '表格包含 \\multicolumn / \\multirow / \\cline 等复杂结构，请在源码中手动编辑。',
    );
  }
  if (/\\(?:begin|end)\s*\{/.test(body)) {
    return unsupported('表格单元格中包含嵌套环境，请在源码中手动编辑。');
  }

  const bodyParsed = parseBody(body, colParsed.columns.length);
  if ('error' in bodyParsed) {
    return unsupported(bodyParsed.error);
  }

  return {
    supported: true,
    model: {
      env: env.env,
      start: env.start,
      end: env.end,
      contentStart: bodyStart,
      contentEnd: env.contentEnd,
      position,
      columns: colParsed.columns,
      vlines: colParsed.vlines,
      topRule: bodyParsed.topRule,
      rows: bodyParsed.rows,
      tailComments: bodyParsed.tailComments,
      booktabs: bodyParsed.booktabs,
    },
  };
}

export type SerializeTabularInput = Pick<
  TabularModel,
  'env' | 'position' | 'columns' | 'vlines' | 'topRule' | 'rows' | 'tailComments' | 'booktabs'
>;

export function colspecOf(model: Pick<TabularModel, 'columns' | 'vlines'>): string {
  let s = '';
  model.columns.forEach((col, idx) => {
    if (model.vlines[idx]) {
      s += '|';
    }
    s += col.widthType === 'none' ? col.align : `${col.widthType}{${col.width}}`;
  });
  if (model.vlines[model.columns.length]) {
    s += '|';
  }
  return s;
}

/** Serialize a structured table model back into LaTeX source for the tabular environment. */
export function serializeTabular(model: SerializeTabularInput, eol = '\n'): string {
  const lines: string[] = [];
  lines.push(
    `\\begin{${model.env}}${model.position ? `[${model.position}]` : ''}{${colspecOf(model)}}`,
  );
  const rule = (kind: 'top' | 'mid' | 'bottom') =>
    model.booktabs
      ? kind === 'top'
        ? '\\toprule'
        : kind === 'mid'
          ? '\\midrule'
          : '\\bottomrule'
      : '\\hline';

  if (model.topRule) {
    lines.push(rule('top'));
  }
  model.rows.forEach((row, idx) => {
    for (const c of row.leadingComments) {
      lines.push(c);
    }
    let line = `${row.cells.join(' & ')} \\\\${row.spacing ? `[${row.spacing}]` : ''}`;
    if (row.trailingComment) {
      line += ` ${row.trailingComment}`;
    }
    lines.push(line);
    if (row.ruleAfter) {
      lines.push(rule(idx === model.rows.length - 1 ? 'bottom' : 'mid'));
    }
  });
  for (const c of model.tailComments) {
    lines.push(c);
  }
  lines.push(`\\end{${model.env}}`);
  return lines.join(eol);
}
