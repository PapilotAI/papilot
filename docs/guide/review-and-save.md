## Review typeset changes

When an agent finishes editing its isolated Git worktree, Papilot compiles the paper and opens the **Review** workspace. On desktop the chat is a tab beside the review: **Hide panels** in the review toolbar leaves the review on its own, **Show panels** brings the chat back (choosing the task again in the list does too, after you close its tab), and **Fill the window** in its group's position menu shows the chat alone (see [Arrange panels and windows](quickstart.md#arrange-panels-and-windows)). Phones switch between **Review** and **Chat** tabs:

![Reviewing typeset before-and-after PDF diffs](../assets/readme-showcase/why-review.png)

Red and green marks show the edit within the shaded lines. For example, if an inline sum’s upper limit changes from `N` to `M`, look for the red `N` and green `M` above the unchanged lower limit.

- **Decide one by one or in a batch**: changes render directly on the full PDF with a ChangeMap scrollbar, and each change card shows the typeset **Before** and **After** side by side (or stacked on narrow screens), with a **LaTeX** button that opens the file in the workspace **Source** editor; multi-edit blocks expose numbered chips (`1`, `2`, …) for annotated groups or an **N edits** menu so you can inspect secondary files and accept or reject individual edits. **Accept all** and **Reject all** in the review toolbar act only on *undecided* changes — existing decisions and comments stay untouched, and one **Undo** (`⌘Z` / `Ctrl+Z`) reverses the batch.
- **Side-by-side whole-page comparison**: select the two-page button in the review toolbar on desktop windows (≥ 720 px) to view the old PDF on the left and the new PDF on the right, paired by content, with red/green highlights and a numbered change bar between the pages; click a bar (or change) to shade its lines on both pages and open its accept/reject/comment/LaTeX controls (plus a note button whenever manuscript annotations are linked to that change, opening the linked notes in a compact popover), and click again or press `Escape` to deselect. Papilot remembers your chosen layout while keeping page, contents, zoom and find controls synchronized.
- **Bibliography verification**: added or modified `.bib` entries are reviewed whole (never split mid-entry) and checked online against doi.org, arXiv, Crossref and DBLP (**Verified**, **Differs from the record**, **Not verified** or **Could not check**; toggle in **Settings → Review preferences → Check references online**, or audit the whole paper anytime under **Research Tools → Reference check**). **Accept all** skips entries with warnings so you confirm them explicitly or mark **I checked it myself**.
- **Indirect changes and note alternatives**: enable **Settings → Review preferences → Track indirect changes** when you want Papilot to run extra builds that detect downstream effects (such as redefined macros or renumbered equations, shown as **Affects N places**). Enable **Prepare alternatives for PDF notes** when you want the agent to draft selectable alternative phrasings inline on the change card.

## Accept, Apply, Commit and Sync

An edit moves through three places, and each move is yours to make: **in the task**, you keep or reject each of the agent's edits and click **Apply**; **in Uncommitted**, you commit what is in your paper, together with your own edits.

| Step | Task worktree | Your paper files on disk | Local Git commit history | Remote Git / Overleaf |
| --- | --- | --- | --- | --- |
| **1. Agent finishes turn** | Edited | Untouched | Untouched | Untouched |
| **2. Click `Accept` or `Reject` on each change** | Decisions recorded in this task | **Still untouched** | Untouched | Untouched |
| **3. Click `Apply`** | Task marked applied | **Accepted edits added on disk** | Uncommitted working-tree edits | Syncs to **Overleaf** (~1 s if linked); Git remote untouched |
| **4. `Commit…` in `Uncommitted`** | Unchanged | Unchanged | **New commit** on the current branch, with everything uncommitted | Syncs to **Overleaf** if linked; **Git remote still untouched** |
| **5. `Version Management → Sync` (or `Push`)** | Unchanged | Unchanged | Pulls/merges incoming if needed | **Pushed to Git remote** (e.g., GitHub) |

**Concrete example**: suppose you ask Codex to rewrite Section 3 (`3 changes`), accept two changes and reject one. Until you click **Apply**, `section3.tex` in your paper folder has zero edits. **Apply** writes the two accepted changes into `section3.tex`, and the task says **Added to the paper**. Select **Commit…** beside it to open the manuscript's **Uncommitted** view: the two edits appear there marked **From task: Rewrite Section 3**, next to your own edits in `intro.tex`. **Commit…** in the toolbar commits both files together. To commit only the changes in `section3.tex`, stage the whole file in the Git panel of [Git & Version History](git-and-history.md) and commit from there. Nothing is pushed to GitHub until you choose **Sync** or **Push**.

**Commit just one task**: **Apply and commit…**, next to **Apply**, applies the task and commits only its accepted edits, leaving your other uncommitted edits as they are. If another uncommitted edit, such as another task's, changed the same passages, the commit has to take those passages as this task leaves them. Papilot then shows a warning with exactly what the commit contains, file by file, and commits only when you select **Commit together**. Select **Apply without committing** instead to review everything in **Uncommitted** first and commit from there.

If applying or committing is interrupted, **Retry apply** or **Retry commit** resumes the recorded operation. A commit keeps its original message. If a file changes during delivery, Papilot stops. Save a copy of your edits before restoring the file and retrying. If the commit already reached your branch, retrying finishes that same commit.

**Bring manuscript edits into other tasks.** When the manuscript changes after another task started (for example after applying a finished task or editing the paper), opening that task shows a compact banner above the composer summarizing the update. **Sync** stays disabled while the task needs a status check. Select **Sync** to update the task's files and attach the changes to your next message. If you want the agent to inspect the changes immediately (or queue the request while it works), select **Notify agent** beside the synced context chip in the composer. Select **Dismiss** (`×`) to hide the banner for the current manuscript update; it stays hidden as you switch tasks and reappears automatically if newer manuscript edits arrive.

If **Sync** stops before updating any files, you can retry once the problem is resolved. The error clears when another client syncs the files or you revert the manuscript edit, unless an agent notification is still pending.

If the connection drops during sync, Papilot checks which edits reached the task when it reconnects or you open the chat. If the agent notification is still pending, select **Retry** beside the synced changes. Sending a regular message does not retry the notification. If you use **Sync** for later edits, your next message carries those edits and leaves the earlier notification pending. Retrying first sends both sets of edits together. Removing synced context only dismisses the version you saw. Restoring an archived task lets you retry its pending notification with the original edits.

Sync reads your latest saved edits even with `core.ignoreStat`, `core.checkStat=minimal` or `core.trustctime=false`. Open previews and new tasks pick up changes to Git attributes and filters even when the files they affect are untouched. This includes ignored `.gitattributes` files and rules in `.git/info/attributes`, `.git/config` and an external `core.attributesFile`, including rules reached through chains of symbolic links or included Git configuration files. Previews and sync preserve CRLF line endings already stored in Git when you enable `core.autocrlf`. Sync uses the receiving task’s final Git rules for text encoding, line endings and filters, including when a previous **Apply** removed an attributes file. **Apply** uses the manuscript’s rules and can reuse a PDF built in advance even when Git checks out TeX files with CRLF line endings. Both honor inherited `.gitattributes` files above the source folder and local overrides in `.git/info/attributes`. A change to `.gitattributes` can update the encoding of a file even if it’s untracked or staged for deletion but still on disk. Ignored copies of staged deletions are converted on disk and stay out of the manuscript PDF. If Git cannot convert the text safely or a clean filter would discard local edits, sync stops before changing the task.

If you remove a tracked `.gitattributes` file with **Apply**, Git still reads its staged rules until you stage the deletion. Manuscript previews and sync use those rules too, including when the file is missing only in the receiving task. **Apply and commit…** removes the rules from the index too and converts affected files in the same operation. If checkout rules change after an interrupted delivery, restore the previous rules before retrying. Merge reviews use the task’s checkout encoding.

If you staged only part of a file, sync keeps your staged edits separate from changes you already applied. Sync includes both sides of a staged rename, even when you move a file outside the document’s source folder. Files that remain in the Git index keep their `assume-unchanged` and `skip-worktree` flags. Sync stops if an incoming file would overwrite a conflicting staged change, including a staged submodule.

An unresolved Git conflict in the manuscript blocks sync for all tasks. Finish or abort the merge and tasks can sync again automatically. If the preview fails to load, resolve the reported problem and select **Retry**, or **Dismiss** the banner until the manuscript changes. If an incoming change or deletion conflicts with an ignored local file, Papilot lists the path and leaves the local file intact. Move the local file aside before retrying.

If a file marked `skip-worktree` is absent from the manuscript folder, Papilot uses its staged contents and file mode. If a receiving task also skips a file that is absent on disk, sync updates or removes its index entry without checking it out. Sync adds new files excluded by the receiving task’s sparse checkout rules to the index only.

Sync preserves symbolic Git refs and stops if a task’s base or accepted ref is symbolic. Sync also stops if the task worktree has local commits or a branch checked out, even if that branch points to the task’s base. Save any local commits on a branch, then return the task worktree to its original base with a detached HEAD before retrying.

On Linux, sync preserves Git index permissions and keeps each file’s existing permissions unless its executable status changes in Git. If sync fails after replacing a folder with a file, Papilot restores the folder’s contents and permissions, including special permission bits.

Symbolic links must stay inside the task folder and cannot form loops. Papilot exports the document’s source folder separately for builds, so links in that folder must also stay inside it, even when they pass through other links.

**When the paper changed meanwhile**: if the task's accepted edits overlap passages that changed in your paper folder since the task started, **Apply** first asks Papilot (or the conflict-resolution agent chosen in **Settings → Git**) for a merge suggestion. Review it, then select **Confirm and apply**, or **Keep latest wording and apply** to keep your newer text in the overlapping passages.

## Review everything uncommitted

Switch the manuscript from **PDF** to **Uncommitted** (next to **PDF** above the manuscript) to see everything in your paper folder that is not committed yet, drawn on the PDF like a task's review: edits you made in the source editor or another editor, `git pull` results you have not committed, and edits from tasks you applied.

- **Where each change came from**: a change added by a task is marked **From task: …** in its header. Changes without a mark are yours, or a task's edit you have since reworded.
- **Revert or commit**: **Revert** restores the committed text of one change in your paper folder. **Commit…** in the toolbar commits everything uncommitted at once.
- **Side by side**: on desktop windows (≥ 720 px), the two-page button next to the zoom control shows the last commit on the left and your paper folder on the right, as in a task's review.

The Git panel in **Version Management** shows text diffs by file. Stage whole files there to choose which ones to commit. If you stage a change and then restore the file on disk to its last committed version, **Uncommitted** leaves that change staged. It also skips new build output such as `paper.aux` and respects staged deletions even when an ignored copy remains on disk.

## Revise or reject a change

When a proposed edit is not right yet, choose between **iterating in the same task** and **rejecting the change**:

- **Ask for another round (`Comment` → `Send feedback`)**: click **Comment** on the change card, write what should be different (for example, *"Write this as the T-Abs inference rule instead of prose"*), and click **Send feedback** (or send a message in Chat). You can also add a follow-up note directly on the **After** PDF strip. If you reject *every* change in a round, **Send feedback** also appears so you can tell the agent why and get a fresh attempt in the same task.
- **What happens when you click `Reject` (`0.12.1+`)**:
  1. The rejected edit is excluded from your paper; the review shows the clean original passage.
  2. Any manuscript annotations linked to that edit — including cross-file, bibliography, and multi-round follow-up edits whose links carry forward across subsequent rounds — **automatically return to `Manuscript`** (with a card-flight indicator beside **Manuscript** in the sidebar) so your original note is never lost when an agent's edit misses the mark.
  3. In Chat and on the change card, the returned note dims: click its muted note icon if you want to pull it back into the current task, or press `⌘Z` / `Ctrl+Z` in Review to undo the rejection and bring both the change and its notes back together.
  4. You can also click the checked note icon on any annotation in Chat or on a change card to manually return an unaddressed note to **Manuscript** (`⌘Z` / `Ctrl+Z` undoes a manual return) and send it to a new task later.

## Edit LaTeX source yourself

You never have to ask an agent for a one-word tweak or a bracket fix:

- Choose **Search project files** in **Files** or the **Command Palette** (`⌘K` / `Ctrl+K`), or press `⌘⇧F` / `Ctrl+Shift+F` directly. Search covers saved project files such as `.tex`, `.typ`, `.md`, `.markdown`, `.txt` and `.bib`. Save pending edits to include them.
- In the main palette, prefix a query with `%` to search immediately. Try `%lemma` to find both `lemma` and `Lemma`. An uppercase letter makes the search case-sensitive. Use `↑` / `↓` to choose a match and press `Enter` to select it in **Source**. Reopening project search in the same session restores your query and selection.
- **Inside a task review**: click **LaTeX** (`</>` / **Show LaTeX source**) on any change card to open its file in the workspace **Source** editor tab (beside Chat on desktop, or in a full-screen editor with a **Save** button on phones). Edit the file with syntax highlighting and inline review cards, then press `⌘S` / `Ctrl+S` (or tap **Save** on touch devices). Papilot updates the task worktree and recompiles the before-and-after PDF review immediately — without calling an agent. Unsaved drafts persist automatically in your browser if you close the tab, and earlier rounds open as read-only snapshots.
- **Directly on the manuscript**: choose the **Edit source (`E`)** tool on the Manuscript PDF and click any passage, or click the **folder** button (**Files**) beside the document name at the top of the sidebar to open a text file in the **Source** tab beside the PDF. On desktop, the scrollbar shows changes since the last commit on the left, Find matches in the middle and compile errors on the right. Untracked files have no Git marks. Hover over the editor or scroll to reveal the thumb. Click the track to jump or drag the thumb to scroll. Saving recompiles the manuscript automatically.
- **From LaTeX to the PDF**: in a manuscript `.tex` or `.ltx` file, put the cursor on a line or select a passage. Click the target icon (**Show LaTeX source in PDF**) beside the source tabs or press `⌘⇧Enter` on macOS or `Ctrl+Shift+Enter` on Windows/Linux. The PDF scrolls to the passage and briefly highlights it. Save any edits and wait for compilation first. Comments, definitions and files outside the compiled document may have no PDF position.
