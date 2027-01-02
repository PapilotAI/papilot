For paper-specific literature and style guidance, see [Writing libraries](writing-libraries.md).

## Reusable skills

Type `/` at the start of a prompt, after a space or after full-width punctuation (or open the **+** menu beside the composer) to apply a reusable instruction set instead of retyping the same review rubric every time. You can add optional scope text after a skill, such as `Section 3 only` or `keep within 8 pages`.

### Mention and open parts of the paper

Type `@` in a new task or follow-up to find a label, section, citation or file. Search by name, title, author or path. Use ↑ and ↓ to choose, Enter or Tab to insert, and Escape to dismiss suggestions for the current mention. Move the caret to another mention to see its suggestions. For example, `Check @fig:ablation against @cite:demo2026` keeps both references in your message. You can also insert a skill in the middle of a draft. Undo restores the slash text and any previous skill. Redo selects the skill again.

Click a source reference such as `sections/method.tex:42` or a **Changes** row in chat to see the matching review change, PDF passage or Markdown block. Bibliography, code and configuration references open directly in Source. Papilot also opens the task’s own source if the review cannot locate a passage. Before the first review, a task can use the manuscript preview only when the file matches the compiled version. Its source opens read-only and becomes editable when the first review is published. If the file was deleted before publication, Source shows a missing-file error. Earlier review rounds stay read-only.

Alt-click (Option-click on Mac) to go straight to the file. Hover over a reference, focus it with the keyboard or tap **…** on mobile to open the source or copy the path and line number. A reference such as `main.tex:7:3` opens line 7 and keeps the column number when copied. References outside the project can only be copied. Apostrophes, commas and ASCII semicolons inside a `file://` URL are part of the path. A line number ends the URL, so `main.tex:7` and `refs.bib:2` can also appear together as `file://./main.tex:7,refs.bib:2`.

Filenames and folders can include Chinese, Japanese or Korean characters, as in `附录A.tex:2` and `章节/引言.tex:2`. Use backticks around a full path that contains spaces, as in `` `my dir/my paper.tex:7` ``, or put the path in angle brackets inside a Markdown link. When a path touches surrounding text, Papilot looks for the longest matching filename or folder. On macOS and Linux, `请阅读附录\_A.tex:7` opens line 7 of `附录_A.tex` even if the file is missing from the initial list. You can mix plain and formatted references, as in `` 见main.tex:7和`my paper.tex:7`。 ``.

On Windows, plain paths, inline code, Markdown links (including reference-style links) and file URLs use the capitalization from the workspace, even when the file list is incomplete. A backslash in `chapters\_main.tex#L7C3` separates the folder from the filename. This reference opens line 7 and copies as `chapters/_main.tex:7:3`. The folder is preserved even when Markdown escapes the line, column or range markers, as in `chapters\_main.tex\:7\:3` or `chapters\_main.tex\#L7\-L10`. A Markdown link without a line number opens the file at line 1. In the third example below, Papilot reads `&amp;` as `&` and opens `D&E/_main.tex`.

For Markdown images that point to a source location, click the image label to open the file. Both **Figure** labels below open line 7 without loading an image.

```markdown
[chapter](<my dir/my paper.tex:7>)
[chapter](chapters\_main.tex)
[chapter](D&amp;E\_main.tex)
![Figure](chapters/main.tex:7)
![Figure][a]

[a]: chapters/main.tex:7
```

### Built-in skills

| Skill | What it asks the agent to do | Edits files? |
| --- | --- | --- |
| **Polish** | Improve clarity, flow and academic phrasing while keeping technical meaning intact | Yes (worktree) |
| **Proofread** | Fix grammar, spelling, punctuation and typographical slips | Yes (worktree) |
| **Shorten** | Tighten wording to meet page or column limits without dropping key claims | Yes (worktree) |
| **Check math** | Audit derivations, notation consistency and proof steps | Yes (worktree) |
| **Consistency** | Align terminology, symbols, capitalization and cross-references across sections | Yes (worktree) |
| **Fix LaTeX warnings** | Resolve overfull boxes, broken references and compiler warnings | Yes (worktree) |
| **Address reviewers** | Plan and apply revisions responding to pasted or attached referee comments | Yes (worktree) |
| **AI review** (`/ai-review`) | Produce short, line-anchored suggestions under **AI suggestions** | **No** (read-only) |

### Custom skills

Manage your own skills in **Settings → Skills**:

- **Global skills**: stored under `~/.papilot/skills/` and available across every paper you open.
- **This paper**: stored under `<paper>/.papilot/skills/` for venue-specific checklists or coauthor conventions.

## Writing memory

Save lasting writing preferences (such as voice, terminology, claim strength, LaTeX macros or heading case) in **Settings → Memory** so every editing task, `/ai-review` run and Collaboration mode worker follows them automatically:

| Scope | File | Who receives it |
| --- | --- | --- |
| **This paper** | `<paper>/.papilot/memory.local.md` | Only this checkout (excluded locally via `.git/info/exclude`). |
| **Shared with coauthors** | `<paper>/.papilot/memory.md` | Everyone sharing the Git repository once committed (skipped by Overleaf sync). |
| **All papers** | `~/.papilot/memory.md` | Every paper you open (override with `PAPILOT_MEMORY`). |

### Learning from reviews and chat

- **Learning from reviews**: after you finish reviewing a task, Papilot can read repeated corrections in a read-only background turn and propose a lasting preference below the save bar. Nothing is saved until you click **Remember** (with **Undo** available); turn learning off or choose **Memory language** anytime in **Settings → Memory**.
- **Asking an agent directly**: tell an agent in chat to remember, reword or forget a preference; it updates the matching Markdown list using the built-in memory tools. Current task instructions and PDF notes always take precedence over saved memory.

## File and image attachments

Attach reference materials via **+ → Add files…**, drag-and-drop onto the composer, or pasting an image from your clipboard, or add files and folders directly to your document directory from the **Files** menu:

- **Direct project files**: open **Files** in the toolbar to upload files or entire folders (or drag-and-drop onto the file list or a subfolder like `figures/`), create folders, rename or delete entries, preview images/PDFs inline, or reveal the folder locally.
- **No artificial upload caps**: both chat attachments and direct project file uploads stream directly to disk with no fixed file count, size or type limits. Very large raster images stay attached on disk and are referenced by path when they exceed a vision API's inline image payload limit.
- **Send without waiting**: press **Enter** while a file uploads and the message goes out once it is ready. The message keeps the **Queue** or **Steer** action you chose, even if the default changes during the upload. In VS Code, if you switch tasks during the upload, the message waits until you return. **Esc**, **Cancel** or editing the message holds it back.
- **How agents receive them**: Codex, Claude, Papilot Writer, Kimi and other vision-capable models receive raster images natively (DeepSeek Harness is text-only). Other files are stored outside the manuscript tree and passed by local path so any agent (including Antigravity and Papilot Writer) can read referee PDFs, data tables or external folders — or copy a new figure into the task worktree for typeset review.
