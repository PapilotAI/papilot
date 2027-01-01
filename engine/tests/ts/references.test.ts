import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { Fixture } from "./helpers.ts";
import {
  bibliographyReport,
  citations,
  citingSentences,
  uncitedSentences,
  documentFiles,
  entryChanges,
  parseBib,
  referenceChanges,
  uncomment,
  type Document,
} from "../../src/core/bib.ts";
import { applyUnits, diffUnits } from "../../src/core/changes.ts";
import { buildOutline } from "../../src/core/outline.ts";
import { checkInputs } from "../../src/core/verify.ts";
import { risks } from "../../src/web/references.tsx";
import type { Unit } from "../../src/types.ts";

it("reads Markdown bibliography entries without interpreting its prose or code as citations or claims", () => {
  const files: Record<string, string> = {
    "doc/main.md": "---\ntitle: A title with @notacite\nbibliography:\n  - 'refs.bib' # primary\n  - ../more.bib\n---\nText based on measurements [@a; -@b].\n\n" +
      "Another claim that ought to cite a source.\n\nhttps://example.org/@user\n\n    [@indented]\n\n~~~\n[@ignore]\n~~~~\n" +
      "A \x60multiline code\nspan [@example]\x60 and \\cite{latex}.\n",
    "doc/refs.bib": "@article{a,title={One}}",
    "more.bib": "@article{b,title={Two}}",
  };
  const doc: Document = { main: "doc/main.md", read: file => files[file] ?? null, outline: [] };
  const report = bibliographyReport(doc);
  expect(report.bibs).toEqual(["doc/refs.bib", "more.bib"]);
  expect(report.entries.map(e => [e.key, e.cited])).toEqual([["a", []], ["b", []]]);
  expect(report.missing).toEqual([]);
  expect(report.all_cited).toBe(true);
  expect(citations(files[doc.main], doc.main)).toEqual([]);
  expect(citingSentences(doc)).toEqual([]);
  expect(uncitedSentences(doc)).toEqual([]);
});

it("leaves an auxiliary Markdown file included from LaTeX to the LaTeX scanner", () => {
  const files: Record<string, string> = {
    "main.tex": "\\input{appendix.md}\\bibliography{refs}",
    "appendix.md": "The experiment supports this conclusion \\cite{a}. A link to https://example.org/@user.",
    "refs.bib": "@article{a,title={One}}",
  };
  const doc: Document = { main: "main.tex", read: file => files[file] ?? null, outline: [] };
  expect(bibliographyReport(doc).entries[0].cited[0].file).toBe("appendix.md");
  expect(citingSentences(doc).map(s => s.keys)).toEqual([["a"]]);
});

it("keeps Markdown bibliography declarations inside the paper", () => {
  const bibs = (header: string) => documentFiles(() => header, "paper/main.markdown").bibs;
  expect(bibs("\uFEFF---\r\nbibliography: refs.bib\r\n...\r\n")).toEqual(["paper/refs.bib"]);
  expect(bibs("---\nbibliography: [ # ignore ], fake.bib\n 'one, two.bib', # ignored.bib\n \"[] three.bib\",\n ../refs.bib\n] # comment\nother: four.bib\n---"))
    .toEqual(["paper/one, two.bib", "paper/[] three.bib", "refs.bib"]);
  expect(bibs("---\nbibliography: # files\n  - 'it''s.bib' # note\n  - \"two.bib\"\n---")).toEqual(["paper/it's.bib", "paper/two.bib"]);
  expect(bibs("---\nbibliography: [broken.bib,\n  other.bib\n---")).toEqual([]);
  expect(bibs("---\nbibliography:\n  # files\n  [foo.bib,\n   bar.bib]\n---")).toEqual(["paper/foo.bib", "paper/bar.bib"]);
  expect(bibs("---\nbibliography:\n  refs.bib # main\ntitle: Paper\n---")).toEqual(["paper/refs.bib"]);
  expect(bibs("---\nbibliography:\n  main: refs.bib\n---")).toEqual([]);
  expect(bibs('---\nbibliography: ["first, one.bib", other.bib, ../../escape.bib, /abs.bib, C:/root.bib, notes.md, bad\\path.bib]\n---')).toEqual(["paper/first, one.bib", "paper/other.bib"]);
  expect(bibs("---\nother:\n  bibliography: nested.bib\n---\nbibliography: in-prose.bib")).toEqual([]);
  expect(bibs("Text\n---\nbibliography: hidden.bib\n---")).toEqual([]);
  expect(bibs("---\nbibliography: unclosed.bib\n")).toEqual([]);
});

const BIB = String.raw`% A comment line, ignored like any text outside entries.
@string{ acm = "ACM" }

@article{knuth1981,
  author  = {Donald E. Knuth and Michael F. Plass},
  title   = {Breaking paragraphs
             into lines},
  journal = {Software: Practice and Experience},
  year    = 1981,
  month   = nov,
}

@inproceedings{ellis1989,
  author    = "C. A. Ellis and S. J. Gibbs",
  title     = "Concurrency control in {Groupware} systems",
  booktitle = acm # " SIGMOD",
  year      = {1989}
}
`;
const hasTeX = (() => {
  try {
    for (const command of ["pdflatex", "bibtex"]) execFileSync(command, ["--version"], { stdio: "ignore" });
    return true;
  } catch { return false; }
})();

describe("BibTeX entries", () => {
  it("reads entries with their lines, values as written and macros expanded", () => {
    const [knuth, ellis] = parseBib(BIB);
    expect(knuth).toMatchObject({ key: "knuth1981", type: "article", lines: [4, 11] });
    expect(knuth.fields.map((f) => [f.name, f.value])).toEqual([
      ["author", "Donald E. Knuth and Michael F. Plass"],
      ["title", "Breaking paragraphs into lines"],
      ["journal", "Software: Practice and Experience"],
      ["year", "1981"],
      ["month", "nov"],
    ]);
    expect(knuth.fields.at(-1)!.resolved).toBe("November");
    expect(ellis).toMatchObject({ key: "ellis1989", type: "inproceedings", lines: [13, 18] });
    expect(ellis.fields[1].value).toBe("Concurrency control in {Groupware} systems");
    expect(ellis.fields[2]).toMatchObject({ value: 'acm # " SIGMOD"', resolved: "ACM SIGMOD" });
  });
  it("keeps reading after an entry it cannot read, and says why", () => {
    const entries = parseBib(
      "@article{broken,\n  title = {Unclosed,\n  year = 2020\n\n@book{fine, title={Fine}}\n",
    );
    expect(entries.map((e) => e.key)).toEqual(["broken", "fine"]);
    expect(entries[0].error).toBeTruthy();
    expect(entries[0].lines).toEqual([1, 4]);
    expect(entries[1]).toMatchObject({ lines: [5, 5], fields: [{ name: "title", value: "Fine" }] });
    expect(parseBib("@misc{a, title = {A} year = 2020}")[0].error).toMatch(/comma/);
  });
  it("ignores @comment and @preamble, and parenthesised entries work", () => {
    const entries = parseBib(
      "@comment{ @article{hidden, title={No}} }\n@preamble{ {\\newcommand{\\x}{y}} }\n@misc(paren, title = {P})\n",
    );
    expect(entries.map((e) => e.key)).toEqual(["paren"]);
  });
  it("pairs entries by key and lists every field of a changed one", () => {
    const next = BIB.replace("year    = 1981", "year    = 1982")
      .replace("@inproceedings{ellis1989", "@inproceedings{ellis89")
      .concat("\n@misc{new2024,\n  title = {A new one},\n  note = {x}\n}\n");
    const changes = entryChanges(BIB, next);
    expect(changes.map((c) => [c.status, c.key, c.oldKey])).toEqual([
      ["modified", "knuth1981", undefined],
      ["modified", "ellis89", "ellis1989"],
      ["added", "new2024", undefined],
    ]);
    expect(changes[0].fields.find((f) => f.name === "year")).toEqual({ name: "year", old: "1981", new: "1982" });
    expect(changes[0].fields.find((f) => f.name === "title")).toEqual({
      name: "title",
      old: "Breaking paragraphs into lines",
      new: "Breaking paragraphs into lines",
    });
    expect(changes[1].fields.every((f) => f.old === f.new)).toBe(true);
    expect(changes[2].fields.map((f) => f.old)).toEqual([null, null]);
    expect(entryChanges(next, BIB).find((c) => c.key === "new2024")?.status).toBe("removed");
    // Reformatting an entry changes none of its values.
    expect(entryChanges(BIB, BIB.replace("year    = 1981,", "year = 1981,"))).toEqual([]);
  });

  it("leaves out tables, displayed mathematics, settings and claims whose footnote cites, and splits long footnotes", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
\hypersetup{pageanchor=false}\ifdefined\foo\input{frontmatter/abstract}\cleardoublepage\fi\relax\par
\begin{tabular}{ll} Alpha beta gamma delta epsilon zeta & eta theta iota kappa lambda mu \end{tabular}
\begin{mathpar} \inferrule{premise one two three four five}{conclusion six seven eight nine ten} \end{mathpar}
Linear values can be updated destructively in many compilers\footnote{See \cite{wadler1990}.}.
Effects are tracked in the types of many modern research languages\footnote{Koka is one such language among others. Eff is another one that tracks them.}.
\end{document}`;
    expect(uncitedSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(({ sentence }) => sentence)).toEqual([
      "Effects are tracked in the types of many modern research languages",
      "Koka is one such language among others.",
      "Eff is another one that tracks them.",
    ]);
  });
});

describe("Citations", () => {
  it("ignores parameterized keys and literal examples while preserving real citations and lines", () => {
    const text = String.raw`\newcommand{\mycite}[1]{\cite{#1}}
\verb|\cite{not-a-real-cite}| \mycite{real}
\verb*+100% \cite{fake}+ \cite{after-percent}
\begin{verbatim}
\cite{verbatim} \input{fake} \bibliography{fake}
\end{verbatim}
\begin{lstlisting}[language=TeX]
\cite{listing}
\end{lstlisting}
\begin{minted}{tex}
\cite{minted}
\end{minted}
\Verb|\cite{fancy}| \lstinline[language=TeX]|\cite{inline}|
\mintinline{tex}{\cite{mint-inline}} \cite{last}
\cite{\dynamic,known} \\cite{escaped} % \cite{comment}
\bibliography{refs}`;
    expect(citations(text, "x.tex").map((c) => `${c.key}:${c.line}`)).toEqual([
      "real:2", "after-percent:3", "last:14", "known:15",
    ]);
    expect(documentFiles((file) => file === "x.tex" ? text : "", "x.tex")).toEqual({
      files: ["x.tex"], bibs: ["refs.bib"],
    });
  });
  it("finds the keys of LaTeX, natbib and biblatex citations, without comments", () => {
    const text = String.raw`As \cite{a} and \citep[p.~3]{b, c} show.
% \cite{commented}
\textcite[see][12]{d}\nocite{*} 100\% \citet*{e}
\cites[1]{f}[2]{g} \Citep{h} \citestyle{plain} \footcite{i}`;
    expect(citations(text, "x.tex").map((c) => `${c.key}:${c.line}`)).toEqual([
      "a:1", "b:1", "c:1", "d:3", "*:3", "e:3", "f:4", "g:4", "h:4", "i:4",
    ]);
    expect(uncomment("a % b\nc \\% d % e")).toBe("a    \nc \\% d    ");
  });
  it("finds the sentence each citation belongs to, as it reads", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
\section{Introduction}
Type inference is decidable for System F with bounded quantification only in restricted forms~\cite{pierce1994}.
As Smith et al.\ showed in Fig.~\ref{fig:a}, \emph{greedy} inference works \citep[p.~3]{cui2023, xie2018}.
Bidirectional typing scales to rich systems. \cite{dunfield2022}
MLsub \cite{dolan2017} and SuperF \cite{parreaux2024} infer types with subtyping.
% \cite{commented} is not a citation.
\nocite{*}

\begin{itemize}
\item Linear types can change the world \cite{wadler1990}
\end{itemize}
\bibliography{refs}
\end{document}`;
    const sentences = citingSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB }));
    expect(sentences.map(({ keys, line, sentence }) => ({ keys, line, sentence }))).toEqual([
      { keys: ["pierce1994"], line: 4, sentence: "Type inference is decidable for System F with bounded quantification only in restricted forms [pierce1994]." },
      { keys: ["cui2023", "xie2018"], line: 5, sentence: "As Smith et al. showed in Fig. [ref], greedy inference works [cui2023, xie2018, p. 3]." },
      { keys: ["dunfield2022"], line: 6, sentence: "Bidirectional typing scales to rich systems. [dunfield2022]" },
      // Two citations in one sentence make one claim to check.
      { keys: ["dolan2017", "parreaux2024"], line: 7, sentence: "MLsub [dolan2017] and SuperF [parreaux2024] infer types with subtyping." },
      { keys: ["wadler1990"], line: 12, sentence: "Linear types can change the world [wadler1990]" },
    ]);
    expect(sentences[0]).toMatchObject({ file: "paper/main.tex", section: "1 Introduction" });
  });
  it("locates each key in a sentence with several commands and a multiline citation", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
MLsub \cite{dolan2017} and SuperF
\cite{parreaux2024,
  other} infer types with subtyping \cite{dolan2017}.
\bibliography{refs}
\end{document}`;
    const paper = doc({ "paper/main.tex": main, "paper/refs.bib": BIB });
    const sentences = citingSentences(paper);
    expect(sentences).toHaveLength(1);
    expect(sentences[0].keys).toEqual(["dolan2017", "parreaux2024", "other"]);
    expect(sentences[0].locations).toEqual([
      { key: "dolan2017", line: 3 }, { key: "parreaux2024", line: 4 },
      { key: "other", line: 5 }, { key: "dolan2017", line: 5 },
    ]);
    expect(bibliographyReport(paper).missing).toContainEqual(expect.objectContaining({ key: "other", line: 5 }));
  });
  it("keeps a citation that opens a sentence with it, and does not end sentences inside math, footnotes or initials", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
Predicative inference is well understood. \citet{eisenberg2016} proposed visible type application.
Local inference is decidable. \citeauthor{zhao2019}'s calculus extends it.
The identity has type $\forall a. a \to a$ in System F \cite{girard1972}.
Type inference is old\footnote{It goes back to the 1960s \cite{hindley1969}.} and still studied \cite{dunfield2022}.
It is solved in polynomial time.\footnote{See the appendix.} The bound is tight \cite{tarjan1975}.
This was shown by Bruno C. d. S. Oliveira and colleagues \cite{cui2023}.
\FbLe{} extends \citeauthor{zhao2019}'s system \citep[see][Sec.~3]{zhao2019}.
\begin{tabular}{ll}
MLsub & Algebraic subtyping \cite{dolan2017} \\
SuperF & Subtyping constraints \cite{parreaux2024}
\end{tabular}
\end{document}`;
    expect(citingSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(({ keys, sentence }) => [keys.join(","), sentence])).toEqual([
      ["eisenberg2016", "[eisenberg2016] proposed visible type application."],
      ["zhao2019", "[zhao2019]'s calculus extends it."],
      ["girard1972", "The identity has type ∀ a. a → a in System F [girard1972]."],
      ["hindley1969", "It goes back to the 1960s [hindley1969]."],
      ["dunfield2022", "Type inference is old and still studied [dunfield2022]."],
      ["tarjan1975", "The bound is tight [tarjan1975]."],
      ["cui2023", "This was shown by Bruno C. d. S. Oliveira and colleagues [cui2023]."],
      ["zhao2019", "FbLe extends [zhao2019]'s system [see zhao2019, Sec. 3]."],
      ["dolan2017", "Algebraic subtyping [dolan2017]"],
      ["parreaux2024", "Subtyping constraints [parreaux2024]"],
    ]);
  });
  it("follows inputs from the main file and finds its bibliography", () => {
    const files: Record<string, string> = {
      "paper/main.tex": String.raw`\input{sections/a}\include{b}\import{parts/}{c}
% \input{ignored}
\bibliography{refs,more.bib}\addbibresource[label=x]{extra.bib}`,
      "paper/sections/a.tex": String.raw`\subimport{deep/}{d}`,
      "paper/sections/deep/d.tex": "",
      "paper/b.tex": "",
      "paper/parts/c.tex": "",
    };
    expect(documentFiles((f) => files[f] ?? null, "paper/main.tex")).toEqual({
      files: ["paper/main.tex", "paper/sections/a.tex", "paper/sections/deep/d.tex", "paper/b.tex", "paper/parts/c.tex"],
      bibs: ["paper/refs.bib", "paper/more.bib", "paper/extra.bib"],
    });
  });

  it("leaves out tables, displayed mathematics, settings and claims whose footnote cites, and splits long footnotes", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
\hypersetup{pageanchor=false}\ifdefined\foo\input{frontmatter/abstract}\cleardoublepage\fi\relax\par
\begin{tabular}{ll} Alpha beta gamma delta epsilon zeta & eta theta iota kappa lambda mu \end{tabular}
\begin{mathpar} \inferrule{premise one two three four five}{conclusion six seven eight nine ten} \end{mathpar}
Linear values can be updated destructively in many compilers\footnote{See \cite{wadler1990}.}.
Effects are tracked in the types of many modern research languages\footnote{Koka is one such language among others. Eff is another one that tracks them.}.
\end{document}`;
    expect(uncitedSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(({ sentence }) => sentence)).toEqual([
      "Effects are tracked in the types of many modern research languages",
      "Koka is one such language among others.",
      "Eff is another one that tracks them.",
    ]);
  });
});

const MAIN = String.raw`\documentclass{article}
\begin{document}
\section{Intro}
Text \cite{knuth1981}.
\section{Related}
See \cite{ellis1989}.
\bibliography{refs}
\end{document}
`;
function doc(files: Record<string, string>): Document {
  const read = (f: string) => files[f] ?? null;
  return { read, main: "paper/main.tex", outline: buildOutline(read, "paper/main.tex").nodes };
}
const unit = (over: Partial<Unit>): Unit => ({
  id: "c001", file: "paper/refs.bib", status: "modified", kind: "text", whole_file: false, ops: [],
  old_start: 1, old_end: 1, new_start: 1, new_end: 1, old_text: "", new_text: "", truncated: false, ...over,
});

describe("Bibliography changes of a round", () => {
  it("does not flag valid citation wrappers or literal code as missing entries", () => {
    const before = String.raw`\bibliography{refs}`,
      next = String.raw`\newcommand{\mycite}[1]{\cite{#1}}
\verb|\cite{not-a-real-cite}| \mycite{real}
\bibliography{refs}`,
      bib = "@misc{real, title={Real work}}",
      old = doc({ "paper/main.tex": before, "paper/refs.bib": bib }),
      revised = doc({ "paper/main.tex": next, "paper/refs.bib": bib });
    expect(referenceChanges([unit({ file: "paper/main.tex", new_end: 3 })], old, revised)).toBeUndefined();
    expect(bibliographyReport(revised).missing).toEqual([]);
    expect(bibliographyReport(revised).entries[0].cited).toMatchObject([{ file: "paper/main.tex", line: 2 }]);
  });
  it("checks explicit missing citations even when nocite includes every entry", () => {
    const before = MAIN.replace("\\bibliography", "\\nocite{*}\n\\bibliography"),
      next = before.replace("Text \\cite{knuth1981}", "Text \\cite{knuth1981,ghost}"),
      result = referenceChanges(
        [unit({ file: "paper/main.tex", old_start: 4, old_end: 4, new_start: 4, new_end: 4 })],
        doc({ "paper/main.tex": before, "paper/refs.bib": BIB }),
        doc({ "paper/main.tex": next, "paper/refs.bib": BIB }),
      )!;
    expect(result.missing).toEqual([
      { key: "ghost", file: "paper/main.tex", line: 4, unit: "c001", section: "1 Intro" },
    ]);
    expect(result.entries).toEqual([]);
  });
  it("shows each entry under its edit, where it is cited, and what is wrong with it", () => {
    const next = BIB.replace("@inproceedings{ellis1989", "@inproceedings{ellis89")
      .concat("\n@misc{knuth1981,\n  title = {Twice}\n}\n");
    const result = referenceChanges(
      [
        unit({ id: "c001", old_start: 13, old_end: 13, new_start: 13, new_end: 13 }),
        unit({ id: "c002", old_start: 19, old_end: 19, new_start: 19, new_end: 22 }),
      ],
      doc({ "paper/main.tex": MAIN, "paper/refs.bib": BIB }),
      doc({ "paper/main.tex": MAIN.replace("Text \\cite{knuth1981}", "Text \\cite{knuth1981,missing}"), "paper/refs.bib": next }),
    )!;
    expect(result.entries.map((e) => [e.unit, e.key, e.status, e.problems])).toEqual([
      ["c001", "ellis89", "modified", ["still-cited"]],
      ["c002", "knuth1981", "added", ["duplicate-key"]],
    ]);
    expect(result.entries[0]).toMatchObject({
      id: "paper/refs.bib#ellis89",
      old_key: "ellis1989",
      cited: [],
      old_cited: [{ file: "paper/main.tex", line: 6, section: "2 Related" }],
    });
    expect(result.entries[1].cited).toEqual([{ file: "paper/main.tex", line: 4, section: "1 Intro" }]);
    expect(result.missing).toEqual([
      { key: "missing", file: "paper/main.tex", line: 4, unit: null, section: "1 Intro" },
    ]);
  });
  it("flags a .bib file the document does not read, and reports nothing without changes", () => {
    const result = referenceChanges(
      [unit({ file: "paper/other.bib", status: "added", whole_file: true })],
      doc({ "paper/main.tex": MAIN, "paper/refs.bib": BIB }),
      doc({ "paper/main.tex": MAIN, "paper/refs.bib": BIB, "paper/other.bib": "@misc{x, title={X}}" }),
    )!;
    expect(result.entries.map((e) => [e.key, e.status, e.problems])).toEqual([["x", "added", ["not-in-bibliography"]]]);
    expect(referenceChanges([], doc({ "paper/main.tex": MAIN }), doc({ "paper/main.tex": MAIN }))).toBeUndefined();
  });

  it("leaves out tables, displayed mathematics, settings and claims whose footnote cites, and splits long footnotes", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
\hypersetup{pageanchor=false}\ifdefined\foo\input{frontmatter/abstract}\cleardoublepage\fi\relax\par
\begin{tabular}{ll} Alpha beta gamma delta epsilon zeta & eta theta iota kappa lambda mu \end{tabular}
\begin{mathpar} \inferrule{premise one two three four five}{conclusion six seven eight nine ten} \end{mathpar}
Linear values can be updated destructively in many compilers\footnote{See \cite{wadler1990}.}.
Effects are tracked in the types of many modern research languages\footnote{Koka is one such language among others. Eff is another one that tracks them.}.
\end{document}`;
    expect(uncitedSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(({ sentence }) => sentence)).toEqual([
      "Effects are tracked in the types of many modern research languages",
      "Koka is one such language among others.",
      "Eff is another one that tracks them.",
    ]);
  });
});

describe("Bibliography hunks", () => {
  let f: Fixture;
  beforeEach(() => {
    f = new Fixture();
  });
  afterEach(async () => f.close());
  it("checks unchanged entries using macros from earlier files and guards every affected edit", () => {
    const main = String.raw`\cite{one,two}\bibliography{strings,nested,refs}`,
      strings = '@string{work = "Real title"}\n',
      nested = '@string{extended = work # " subtitle"}\n',
      bib = `@article{one, title=extended, author={John Smith}, year=2020}
@article{two, title=work, author={Jane Doe}, year=2021}
`,
      files = { "paper/main.tex": main, "paper/strings.bib": strings, "paper/nested.bib": nested, "paper/refs.bib": bib };
    for (const [file, text] of Object.entries(files)) f.write(file, text);
    f.repo.run(["add", "."]);
    f.repo.run(["commit", "-qm", "shared macros"]);
    const before = f.repo.rev("HEAD"),
      revised = { ...files, "paper/strings.bib": strings.replace("Real title", "Invented title") };
    f.write("paper/strings.bib", revised["paper/strings.bib"]);
    const units = diffUnits(f.repo, before, f.repo.snapshot(["paper"])),
      result = referenceChanges(units, doc(files), doc(revised))!;
    expect(result.entries.map((e) => [e.file, e.key, e.unit])).toEqual([
      ["paper/refs.bib", "one", units[0].id], ["paper/refs.bib", "two", units[0].id],
    ]);
    expect(result.entries[0].fields.find((f) => f.name === "title")).toEqual({
      name: "title", old: "extended", new: "extended", oldResolved: "Real title subtitle", resolved: "Invented title subtitle",
    });
    expect(checkInputs(result).map((e) => e.fields.title)).toEqual(["Invented title subtitle", "Invented title"]);
    expect([...risks(result, {}, 0).keys()]).toEqual([units[0].id]);
    expect(bibliographyReport(doc(revised)).entries[0].fields.find((f) => f.name === "title")?.resolved).toBe("Invented title subtitle");
    // Editing both the macro and a dependent entry must guard both files.
    revised["paper/refs.bib"] = bib.replace("year=2020", "year=2022");
    f.write("paper/refs.bib", revised["paper/refs.bib"]);
    const bothUnits = diffUnits(f.repo, before, f.repo.snapshot(["paper"])),
      both = referenceChanges(bothUnits, doc(files), doc(revised))!;
    expect(both.entries.find((e) => e.key === "one")?.units?.sort()).toEqual(bothUnits.map((u) => u.id).sort());
    expect([...risks(both, {}, 0).keys()].sort()).toEqual(bothUnits.map((u) => u.id).sort());
    // Removing a defining file must still find dependents through old sources.
    f.write("paper/refs.bib", bib);
    f.repo.run(["rm", "-f", "paper/strings.bib"]);
    const removed = referenceChanges(diffUnits(f.repo, before, f.repo.snapshot(["paper"])), doc(files), doc({ ...files, "paper/strings.bib": "" }))!;
    expect(removed.entries.map((e) => e.key)).toEqual(["one", "two"]);
  });
  it.skipIf(!hasTeX)("agrees with a real BibTeX build for shared macros and literal citations", () => {
    const main = String.raw`\documentclass{article}
\newcommand{\mycite}[1]{\cite{#1}}
\begin{document}
\verb|\cite{not-a-real-cite}| \mycite{real}
\bibliographystyle{plain}
\bibliography{strings,refs}
\end{document}
`,
      files = { "paper/main.tex": main, "paper/strings.bib": '@string{work="Real title"}',
        "paper/refs.bib": '@misc{real, title=work, author={John Smith}, year=2020}' },
      build = () => {
        const run = (command: string, args: string[]) => execFileSync(command, args, { cwd: `${f.root}/paper`, stdio: "ignore" });
        run("pdflatex", ["-interaction=nonstopmode", "-halt-on-error", "main.tex"]);
        run("bibtex", ["main"]);
        for (let n = 0; n < 2; n++) run("pdflatex", ["-interaction=nonstopmode", "-halt-on-error", "main.tex"]);
        expect(f.read("paper/main.log")).not.toMatch(/Citation .*undefined/);
        return f.read("paper/main.bbl");
      };
    for (const [file, text] of Object.entries(files)) f.write(file, text);
    expect(build()).toContain("Real title");
    const revised = { ...files, "paper/strings.bib": '@string{work="Invented title"}' };
    f.write("paper/strings.bib", revised["paper/strings.bib"]);
    expect(build()).toContain("Invented title");
    const result = referenceChanges([unit({ file: "paper/strings.bib" })], doc(files), doc(revised))!;
    expect(result.missing).toEqual([]);
    expect(checkInputs(result)[0].fields.title).toBe("Invented title");
    expect(bibliographyReport(doc(revised)).missing).toEqual([]);
  });
  it("checks macro changes and keeps each affected entry's edits together", () => {
    const main = MAIN.replace("knuth1981", "one").replace("ellis1989", "two"),
      bib = `@string{work = "Original title"}
@string{extended = work # " subtitle"}

@article{one,
  title = extended,
  author = {John Smith},
  year = 2020
}

@article{unrelated,
  title = {Other work},
  year = 2000
}
${"\n".repeat(8)}
@article{two,
  title = work,
  author = {Jane Doe},
  year = 2021
}
`;
    f.write("paper/main.tex", main);
    f.write("paper/refs.bib", bib);
    f.repo.run(["add", "."]);
    f.repo.run(["commit", "-qm", "macro bibliography"]);
    const before = f.repo.rev("HEAD"),
      next = bib.replace("Original title", "Changed title").replace("year = 2021", "year = 2022").replace("Other work", "Another work");
    f.write("paper/refs.bib", next);
    const after = f.repo.snapshot(["paper"]),
      units = diffUnits(f.repo, before, after),
      result = referenceChanges(units,
        doc({ "paper/main.tex": main, "paper/refs.bib": bib }),
        doc({ "paper/main.tex": main, "paper/refs.bib": next }),
      )!;
    expect(units).toHaveLength(2);
    const one = result.entries.find((e) => e.key === "one")!,
      two = result.entries.find((e) => e.key === "two")!,
      unrelated = result.entries.find((e) => e.key === "unrelated")!;
    expect(one.unit).toBe(two.unit);
    expect(unrelated.unit).not.toBe(one.unit);
    expect(one.fields.find((f) => f.name === "title")).toEqual({
      name: "title", old: "extended", new: "extended",
      oldResolved: "Original title subtitle", resolved: "Changed title subtitle",
    });
    expect(checkInputs(result).find((e) => e.id === one.id)?.fields.title).toBe("Changed title subtitle");
    // Accepting the macro's change also accepts the dependent field edit,
    // but leaves the unrelated entry alone, even though it sits between them.
    const accepted = applyUnits(f.repo.blob(before, "paper/refs.bib"), f.repo.blob(after, "paper/refs.bib"), units.filter((u) => u.id === one.unit))!.toString();
    expect(accepted).toBe(next.replace("Another work", "Other work"));
    // A macro edit alone still produces entries, not just a source-only diff.
    const macroOnly = bib.replace("Original title", "Changed title");
    f.write("paper/refs.bib", macroOnly);
    const macroUnits = diffUnits(f.repo, before, f.repo.snapshot(["paper"]));
    const macroResult = referenceChanges(macroUnits,
      doc({ "paper/main.tex": main, "paper/refs.bib": bib }),
      doc({ "paper/main.tex": main, "paper/refs.bib": macroOnly }),
    )!;
    expect(macroResult.entries.map((e) => e.key)).toEqual(["one", "two"]);
    expect(macroResult.entries.every((e) => e.unit === macroUnits[0].id)).toBe(true);
  });
  it("makes one change of hunks that touch the same entry, so an entry is decided whole", () => {
    const fields = Array.from({ length: 12 }, (_, i) => `  field${i} = {${i}},`).join("\n"),
      bib = `@article{long,\n${fields}\n  title = {Old}\n}\n\n@misc{other,\n  title = {Other}\n}\n`;
    f.write("paper/refs.bib", bib);
    f.repo.run(["add", "."]);
    f.repo.run(["commit", "-qm", "bib"]);
    const head = f.repo.rev("HEAD"),
      next = bib.replace("field0 = {0}", "field0 = {zero}").replace("title = {Old}", "title = {New}");
    f.write("paper/refs.bib", next);
    const after = f.repo.snapshot(["paper"]),
      units = diffUnits(f.repo, head, after);
    expect(units).toHaveLength(1);
    expect(units[0].ops.length).toBe(2);
    expect(applyUnits(f.repo.blob(head, "paper/refs.bib"), f.repo.blob(after, "paper/refs.bib"), units)?.toString()).toBe(next);
    // Distant edits of different entries stay separate.
    const apart = bib.replace("field0 = {0}", "field0 = {zero}").replace("title = {Other}", "title = {Another}");
    f.write("paper/refs.bib", apart);
    expect(diffUnits(f.repo, head, f.repo.snapshot(["paper"]))).toHaveLength(2);
  });

  it("leaves out tables, displayed mathematics, settings and claims whose footnote cites, and splits long footnotes", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
\hypersetup{pageanchor=false}\ifdefined\foo\input{frontmatter/abstract}\cleardoublepage\fi\relax\par
\begin{tabular}{ll} Alpha beta gamma delta epsilon zeta & eta theta iota kappa lambda mu \end{tabular}
\begin{mathpar} \inferrule{premise one two three four five}{conclusion six seven eight nine ten} \end{mathpar}
Linear values can be updated destructively in many compilers\footnote{See \cite{wadler1990}.}.
Effects are tracked in the types of many modern research languages\footnote{Koka is one such language among others. Eff is another one that tracks them.}.
\end{document}`;
    expect(uncitedSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(({ sentence }) => sentence)).toEqual([
      "Effects are tracked in the types of many modern research languages",
      "Koka is one such language among others.",
      "Eff is another one that tracks them.",
    ]);
  });
});

describe("The whole bibliography", () => {
  it("resolves macros in declaration order, including resources declared around inputs", () => {
    const files = {
      "paper/main.tex": String.raw`\addbibresource{strings.bib}\input{section}\addbibresource{late.bib}`,
      "paper/section.tex": String.raw`\addbibresource{refs.bib}`,
      "paper/strings.bib": '@string{work="Earlier title"}',
      "paper/refs.bib": '@misc{early,title=work}',
      "paper/late.bib": '@string{work="Later title"}\n@misc{late,title=work}',
    };
    expect(bibliographyReport(doc(files)).entries.map((e) => e.fields[0].resolved)).toEqual(["Earlier title", "Later title"]);
  });
  it("lists every entry with its citations, and what is wrong without looking anything up", () => {
    const bib = BIB + String.raw`
@misc{knuth1981,
  title = {Again}
}
@article{plass81,
  title = {Breaking paragraphs into lines},
  doi = {10.1002/spe.4380111102}
}
@book{other,
  title = {Something else},
  doi = {https://doi.org/10.1002/SPE.4380111102}
}
`;
    const report = bibliographyReport(doc({ "paper/main.tex": MAIN.replace("See \\cite{ellis1989}.", "See \\cite{ellis1989,ghost}."), "paper/refs.bib": bib }));
    expect(report.bibs).toEqual(["paper/refs.bib"]);
    expect(report.entries.map((e) => [e.id, e.cited.length])).toEqual([
      ["paper/refs.bib#knuth1981", 1],
      ["paper/refs.bib#ellis1989", 1],
      ["paper/refs.bib#knuth1981#2", 1],
      ["paper/refs.bib#plass81", 0],
      ["paper/refs.bib#other", 0],
    ]);
    expect(report.entries[1].cited).toEqual([{ file: "paper/main.tex", line: 6, section: "2 Related" }]);
    expect(report.missing).toEqual([{ key: "ghost", file: "paper/main.tex", line: 6, section: "2 Related" }]);
    expect(report.duplicates).toEqual([["paper/refs.bib#knuth1981", "paper/refs.bib#knuth1981#2"]]);
    expect(report.similar).toEqual([
      { ids: ["paper/refs.bib#plass81", "paper/refs.bib#other"], by: "doi" },
      { ids: ["paper/refs.bib#knuth1981", "paper/refs.bib#plass81"], by: "title" },
    ]);
    expect(report.all_cited).toBe(false);
  });
  it("names .bib files that do not exist", () => {
    const report = bibliographyReport(doc({ "paper/main.tex": MAIN }));
    expect(report).toMatchObject({ bibs: ["paper/refs.bib"], absent: ["paper/refs.bib"], entries: [] });
  });

  it("leaves out tables, displayed mathematics, settings and claims whose footnote cites, and splits long footnotes", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
\hypersetup{pageanchor=false}\ifdefined\foo\input{frontmatter/abstract}\cleardoublepage\fi\relax\par
\begin{tabular}{ll} Alpha beta gamma delta epsilon zeta & eta theta iota kappa lambda mu \end{tabular}
\begin{mathpar} \inferrule{premise one two three four five}{conclusion six seven eight nine ten} \end{mathpar}
Linear values can be updated destructively in many compilers\footnote{See \cite{wadler1990}.}.
Effects are tracked in the types of many modern research languages\footnote{Koka is one such language among others. Eff is another one that tracks them.}.
\end{document}`;
    expect(uncitedSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(({ sentence }) => sentence)).toEqual([
      "Effects are tracked in the types of many modern research languages",
      "Koka is one such language among others.",
      "Eff is another one that tracks them.",
    ]);
  });
});

describe("uncited sentences", () => {
  it("lists the body's sentences that cite nothing, without headings, the preamble or short fragments", () => {
    const main = String.raw`\documentclass{article}
\title{A preamble sentence that is not part of the body at all.}
\begin{document}
\section{Introduction}
Residual networks with a depth of up to 152 layers won the ILSVRC 2015 classification task.
Deep networks are hard to train \cite{he2016}. Short one.
Attention alone suffices for translation, as the Transformer showed\footnote{The Transformer has no recurrent layers at all.}.

\bibliography{refs}
\end{document}`;
    expect(uncitedSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(({ line, section, sentence }) => ({ line, section, sentence }))).toEqual([
      { line: 5, section: "1 Introduction", sentence: "Residual networks with a depth of up to 152 layers won the ILSVRC 2015 classification task." },
      { line: 7, section: "1 Introduction", sentence: "Attention alone suffices for translation, as the Transformer showed" },
      { line: 7, section: "1 Introduction", sentence: "The Transformer has no recurrent layers at all." },
    ]);
  });

  it("leaves out tables, displayed mathematics, settings and claims whose footnote cites, and splits long footnotes", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
\hypersetup{pageanchor=false}\ifdefined\foo\input{frontmatter/abstract}\cleardoublepage\fi\relax\par
\begin{tabular}{ll} Alpha beta gamma delta epsilon zeta & eta theta iota kappa lambda mu \end{tabular}
\begin{mathpar} \inferrule{premise one two three four five}{conclusion six seven eight nine ten} \end{mathpar}
Linear values can be updated destructively in many compilers\footnote{See \cite{wadler1990}.}.
Effects are tracked in the types of many modern research languages\footnote{Koka is one such language among others. Eff is another one that tracks them.}.
\end{document}`;
    expect(uncitedSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(({ sentence }) => sentence)).toEqual([
      "Effects are tracked in the types of many modern research languages",
      "Koka is one such language among others.",
      "Eff is another one that tracks them.",
    ]);
  });
});
