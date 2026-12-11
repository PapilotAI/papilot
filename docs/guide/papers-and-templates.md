## Open or import a paper

Click **New paper** or **Import or open** (the paper menu at the top of the sidebar lets you add and switch papers at any time). One dialog offers three tabs — **Blank**, **Import or open** and **Templates** — and preserves your typed name, save folder and link when switching tabs.

### Choosing how to bring in a paper

| Route | Where files live | Ongoing remote connection? | Best when… |
| --- | --- | --- | --- |
| **Open existing folder** (`File › Open Paper…`, `⌘O` / `Ctrl+O`) | Your original folder in place | Uses that folder's existing Git remote if any | You already have a local LaTeX repo (for example `~/papers/icml2027`) and want edits written there |
| **Import a copy** (folder, `.zip`, arXiv, GitHub, `.tar.gz`, or read-only Overleaf `/read/…`) | A new copy under Papilot's `papers/` folder | **No** — one-time source snapshot | You want to experiment safely, read/revise an arXiv paper (`https://arxiv.org/abs/1706.03762`), or pull a snapshot without touching the original |
| **Import Overleaf with sync** (**Keep in sync with Overleaf** on) | A new copy under Papilot's `papers/` folder | **Yes** — live two-way Overleaf sync while Papilot runs | Coauthors are actively editing in Overleaf and you want accepted changes exchanged in ~1 second ([Overleaf Sync](overleaf.md)) |

### Supported URLs and archive limits

- **Links and archives**: supports arXiv abstract/PDF/HTML/e-print URLs (including explicit versions like `v2`), Overleaf project and sharing links (`/project/…` and `/read/…`, keeping any `#…` fragment), public GitHub repository URLs (default branch snapshot; export private repos as ZIPs first), and public HTTPS `.zip`, `.tar` and `.tar.gz` archives up to **64 MB** and **5,000 extracted files**. Local folder openings and local ZIP/folder uploads have no fixed file-count cap.
- **Remote browser picker**: when opening Papilot in a browser on another device (such as a phone over Tailscale), **Browse…** lists non-hidden folders on the host computer so you can choose a save or paper folder without a desktop file dialog.
- **If the initial build fails**: the import dialog keeps your prepared files and offers main-file/engine selectors, **Help fix compilation** (using a connected agent, saved as uncommitted changes for inspection), **Continue later** and **Add and fix later**. See [Troubleshooting](troubleshooting.md#the-paper-does-not-compile).

## Start from a Papilot Universe template

Open **New paper → Templates** (or browse [papilot.ai/universe/](https://papilot.ai/universe/) and click **Open in Papilot** on any template):

- **Coverage**: includes university theses, conference and journal author kits, slides, posters, CVs and books, and maps **more than 400 conferences** (with common AI venues such as NeurIPS, ICML, ICLR, CVPR and ACL listed first) to the exact author kit requested by their call for papers.
- **Ready to compile**: enter a **Paper name** and **Save in** parent folder, then click **Create paper**. Papilot downloads the selected template version, verifies its SHA-256 checksum, initializes local Git history without needing a GitHub account, sets the template's main `.tex` file and LaTeX engine (`pdfLaTeX`, `XeLaTeX` or `LuaLaTeX`), and compiles the first PDF automatically. Existing folders are never overwritten.
- **Offline fallback**: the built-in **Example project** and **Blank** document work completely offline; if the online catalog is unreachable, **Retry** preserves your typed name and folder.

![Papilot Universe template gallery](../assets/readme-showcase/why-universe.png)

## Typst papers

Papilot also compiles papers written in [Typst](https://typst.app). Install the `typst` command on the host (for example `brew install typst`, `winget install --id Typst.Typst` or `cargo install --locked typst-cli`); a TeX distribution is not needed for Typst papers.

- **Opening or creating from a template**: open or import a folder as usual, or open **New paper → Templates** and switch the format selector from **LaTeX** to **Typst** to browse and create from [Typst Universe](https://typst.app/universe) templates. When a folder has no LaTeX root document, Papilot picks the Typst file that no other Typst file includes or imports, preferring `main.typ`; with several candidates it asks which one to compile. The **Files** list marks those files with **Compile this document**.
- **Notes, source editing and reviews**: Typst writes no SyncTeX, so Papilot maps the PDF back to the source by matching the printed text with the source text. Prose maps to its exact source line, including `#include`d files; formulas, tables and text a template generates may map to the nearest line or not at all. Reviews of Typst papers list their changes without grouping them by section.
- **Problems**: Typst's errors and warnings appear in the **Problems** list with their file and line. A Typst paper with an error has no new PDF, so the previous one stays on screen. **Fix with an agent…** starts a repair task directly; the build-settings diagnosis is for LaTeX papers only.

## Markdown documents

Open a single Markdown file (`.md` or `.markdown`) to read it as a page and let agents edit it. Nothing needs to be installed, and Papilot adds no Git repository or other files to the file's folder.

- **Opening**: choose **File › Open Markdown File…** in the desktop app, or enter the file's path under **Open existing folder** in the import dialog. Papilot keeps its own copy with version history in its data folder and keeps it in step with your file: saving in Papilot writes your file, and saving in another editor updates Papilot within a second or two. If both changed at once, your file wins. Opening the same file again brings back its tasks and history.
- **Reading**: the document shows as a formatted page with tables, task lists, `$…$` / `$$…$$` / `\(...\)` math and local images beside your file. Use the **Page style** menu in the toolbar to switch reading style (**Paper**, **GitHub**, or **HotCRP** rebuttal style with live word and character counts) and width (**Narrow**, **Standard**, **Wide**, **Full width**). Click a paragraph, heading or list item to open its lines in the source editor; saving updates the page. Use the print button in the toolbar (or **File › Print…**, `⌘P` / `Ctrl+P`) to print or save as PDF. Web links open in a new tab; links to other files are not followed and remote images show their description.
- **Notes on the page**: select text on the rendered page to add a note, mark a deletion/replacement, or highlight in a color group. Notes appear in **My notes**, follow your edits as lines move, and can be attached to any agent task with their quoted text, heading context and source lines.
- **Agent tasks and reviews**: tasks edit the document like any paper. The review shows each changed passage formatted, before and after, with changed words and inline formatting changes marked; accept, reject, comment and undo work as for a paper, and **Apply** writes the result to your file.
- **What is different**: AI review skills, annotated-PDF export, Version Management, the library and the file list are not available for Markdown documents. Removing a document from Papilot leaves your file untouched.

## Manage papers and multi-document repositories

- **Switch root `.tex` documents**: in the sidebar, **Manuscript** shows the active root file (such as `main.tex`). Click that filename to open **Files**: any `.tex` file with `\documentclass` has a green play button (**Compile this document**) so you can switch between a paper, slides and a rebuttal letter in the same repository while keeping separate build settings and PDF reading positions per document.
- **Rename, relocate or remove a paper**: open the paper menu at the top of the sidebar and click the **pencil** icon beside a paper. **Remove paper** deletes only Papilot's task records, conversations and notes; your `.tex` files, Git commits and worktrees on disk are never deleted.
