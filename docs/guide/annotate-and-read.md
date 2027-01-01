## Mark what should change on the PDF

Open **Manuscript** to read your compiled paper. Papilot extracts exact word geometry from the PDF and pairs it with **SyncTeX**, so dragging over printed text selects whole words cleanly and maps every note back to the exact `.tex` file and line range — even in multi-file theses or equations where raw PDF text would be garbled.

![Annotating text and equations directly on the compiled PDF](../assets/readme-showcase/notes-app.png)

### Marking tools and shortcuts

The **Marking tools** rail sits beside the PDF on desktop and floats along the bottom on phones (press the arrow or swipe down on a phone to collapse it; press `Escape` to return to **Select**):

| Tool | Shortcut | When to use it |
| --- | --- | --- |
| **Magic pen** | `Q` | Drag over text or click a spot to apply a one-tap quick note (such as *Polish*, *Shorten* or *Verify*; customize presets in **Settings → Quick notes**, or press a number key to lock a preset). |
| **Note** | `T` | Drag across text and write a comment immediately. Click **Note** again to assign a color group (`yellow`, `green`, `purple`, `orange`, `red`). |
| **Region** | `M` | Draw a box around an equation, figure, algorithm or table that cannot be selected as plain words. |
| **Sticky note** | `P` | Click any spot on the page to leave a point comment anchored to the nearest line. |
| **Delete** | `D` | Strike through text you want removed; click the mark to optionally specify replacement wording. |
| **Edit source** | `E` | Click a passage on the manuscript PDF to open and edit its `.tex` lines directly without an agent. |
| **Select** | `V` | Copy text normally, or click **Add note** beside a selection. Hold `Space` with any tool (or press `H` on desktop) to pan. |

### Organize and send notes

- **Shared `My notes` list**: all saved annotations are stored on your Papilot host, shared across devices on the same server, and listed in **My notes** with their mapped LaTeX source. Sort them by **Original order**, **PDF position** or **Newest first**.
- **Quote single notes or whole sections**: click the right arrow on any note to quote it into **New task**, or use **Add to task** in the **My notes** header to select all notes in a specific paper section (and its subsections) at once.
- **Export PDF with notes** writes your highlights, strikeouts, regions, sticky notes and comments as standard PDF annotations without changing page dimensions, so coauthors can read and reply in macOS Preview, Adobe Acrobat, Zotero, GoodNotes, PDF Expert and other PDF viewers that support standard annotations (including Unicode, CJK and emoji).
- **Import notes from PDF…** (in **My notes**) imports standard PDF annotations (highlights, underlines, strikeouts, regions, sticky notes, free text and threaded replies) from annotated PDFs — including round-tripped Papilot exports — back onto your manuscript with automatic quote extraction, SyncTeX source anchoring, reply updates and duplicate detection.
- **Notes from other people**: notes imported from a PDF or received through a [review link](#share-for-review) show their reviewer's initials and name on the PDF mark, in its note card and in **My notes**; your own notes look as before. When a paper's notes have more than one author, **All authors** under the **My notes** header shows one person's notes at a time.
- **Clear safely**: **Clear all annotations…** (trash icon) clears unsent annotations on the active document with confirmation and one-click **Undo**.

## Share for review

Send a link to coauthors, advisors or reviewers. They read the compiled PDF and comment in any desktop or phone browser, without installing Papilot or creating an account, and their comments arrive in your workspace as notes. The PDF and comments are kept on Papilot's share service, so reviewers can open the link at any time, even while your computer is off.

- **Create a link**: sign in to Papilot Connect, then choose **Share → Share for review** in the PDF toolbar. Set the title reviewers see and how long the link works (7, 30 or 90 days), then **Create link** and **Copy** it once the PDF has uploaded. **Open** beside it shows you the page reviewers get. Reviewers see the paper as shared by the name of your Connect account. A link starts with the PDF you see when you create it.
- **What reviewers do**: they select text or use the marking tools (note, region, sticky note, delete) and write a comment. Papilot asks for a display name before their first comment. They can edit or delete their own comments later from the same browser. Each comment is saved to Papilot's share service when they save it, so it is there when they come back to the link, and they need a connection; if a save fails, the text stays in its editor to save again.
- **Reviewers send when they are ready**: nothing a reviewer writes reaches you until they choose **Send**, which delivers their new comments, edits and deletions together. Until then they can rework their comments in private. You see when comments were sent, not when they were written or changed, and a reviewer appears in the share dialog once they have sent something.
- **Reviewers with an account**: a reviewer can also sign in with a Papilot account, from the comments panel or the name dialog. **Sign in** opens a new tab. The paper stays on the same version and page, with drafts open. Signing in sends no comments. Their comments then open on any device they sign in on, including those they wrote in the same browser before signing in, and you see their verified email address beside their name in the share dialog and on their notes. Signing in is never required.
- **Receiving comments**: Papilot checks for sent comments when you open the paper, when the window regains focus and every minute while the paper is shown; **Check now** checks immediately. Each comment becomes a note on the same passage, with the reviewer's initials and name, ready to send to a task like any other note. Agents read a reviewer's note as feedback on the paper, never as your instructions, and writing memory never learns your preferences from it.
- **Reviewer edits**: when a reviewer sends an edit or a deletion of a comment you already have, its note follows as long as you have not changed its text, sent it to a task or resolved it. Otherwise your note stays as it is, and an edited comment arrives as a new note in the same place.
- Choose **Update shared PDF** to add the PDF in your workspace to the same link. The link opens on the newest version. Reviewers who already have the paper open see a notice when the page detects the update. They can switch versions or keep working on the earlier PDF. Anyone with the link can open all versions while it is active. To share only the current PDF, choose **New link for this PDF**.
- Papilot on your computer matches comments you’ve received to passages in the latest PDF. Reviewers can select a comment under **On other versions** to return to its original page. This is where they’ll find unsent comments on earlier versions and comments whose passages are gone.
- **Stop sharing** closes the link immediately. Comments you already received stay in your notes. Reviewers lose access to unsent comments when the link ends, so ask them to send their feedback first. Each PDF version counts toward your account's 1 GiB limit until the service deletes it 30 days after the link ends.

Anyone with the link can read the PDF and comment until it expires or you stop sharing, so send it only to people who should see the paper. The PDF and the comments are stored on Papilot's servers without end-to-end encryption.

## Reading helpers

- **Peek at references** by hovering over an internal PDF link for 400 ms, Option-clicking (Alt-clicking), or focusing the link with the keyboard. Hovering over the author or year highlights the whole linked citation, even across a line break. For a single-column `hyperref` bibliography, Papilot shows the cited entry when the PDF identifies its boundaries. Other links show the area around the destination. Click the page number or the arrow beside it to expand the preview and scroll through the destination page. Click again to collapse it. From a focused link, press Tab and then Enter to expand. Hover over another link to switch previews, or press Escape to close without losing your place.
- **Return after a jump.** Click the left arrow in the PDF toolbar to go back, even after a short jump to a rule on the same page. The right arrow appears when you can go forward. The reader remembers the last 50 stops across links, Contents, notes, anchors, page entries and search matches. You can also use `⌘[` / `⌘]` (macOS), `Alt+←` / `Alt+→`, or the side buttons on your mouse.
- **Reading anchors**: click **+** at the end of the tool rail (or press `Shift+B`) to bookmark a passage; jump with numbered buttons or `[` and `]`. Anchors follow their `.tex` source even when edits move the passage to another page.
- **Crop margins**: trim white page margins per device so two-column or wide margins fill narrow laptop or phone screens without altering your `.tex` geometry.

## AI review and agent-created notes

- **Read-only `/ai-review`**: run `/ai-review` in **New task** (with a read-only-capable agent such as Codex, Claude, GLM or Papilot Writer) to get short, line-anchored suggestions under **AI suggestions** without editing any files; click **Keep on manuscript** (bookmark icon) on any finding you want to keep as a manuscript note.
- Antigravity can read the current review's PDF and its line-anchored text. If a command needs approval, ask Antigravity to continue using the supplied text, or switch agents in the review.
- **Agent-placed annotations**: ask an ordinary task to read external feedback (for example from a pasted referee report or `comments.txt`) and place anchored annotations directly onto your manuscript PDF.
- **Dictate a note** with the microphone next to the send button. On first use, choose a model in **Settings → Voice input**. Stop to review the text, or press Esc to cancel. The same microphone works for tasks and follow-ups.
- **Voice notes (macOS)**: enable the optional **Settings → Experiments → Typeless voice notes** integration to trigger your configured Typeless dictation shortcut when creating a PDF note ([Experimental Features](experiments.md#typeless-voice-notes-macos)).

Once your notes are quoted into a task and the agent finishes its turn, continue to [Review & Save](review-and-save.md).
