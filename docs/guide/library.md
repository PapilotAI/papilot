## One library for every document

**Library** holds the works you read and cite, across all your documents. Switch between **Papers** and **Library** at the top of the sidebar, or open the library from the Welcome screen. A work can be in the library before any document uses it.

Open **References** in a document or select its name under **Papers** in **Library**. Both open the same list for that document. Search, sort, select several works, edit details and read PDFs just as you would in the full library. Each work has one shared record, including its tags, PDF and reading notes. Each document keeps its own citation keys.

The list includes works from the bibliography file and works you saved for later. Each row shows the citation key or **Collected**. Click the work count next to the sort button to filter the list. On a phone, tap the quotation marks. Choose **All** to clear this filter.

Click a page tag beside the author and year to open the citing document’s PDF at that page. Papilot briefly highlights the citation when it can locate the line. If the page cannot be confirmed, click the file and line number to open the source editor. The full library identifies each citing document. Select a document to see only its citations. When space is tight, click the **+** count to see the remaining locations.

In **References**, select a work to see the sentences that cite it, the verdict for each sentence and the original bibliography entry. Each citation shows the section when available. Click the file name and line number to jump to the citation in the source editor, even before running a check. Expand a checked sentence and click a quote to open its page in the cited PDF. Use the work count menu to find works with flagged citations or missing PDFs. Missing citation keys appear under **Problems** above the list.

**Check citations** in the toolbar starts a check immediately when the document has eligible citations or uncited sentences to check. The task shows progress. Return to **References** to see the results alongside each work. **Open Library** takes you to the selected work in the full library. **Remove from Collected** removes the link to this document and keeps the work in the library.

If you know Zotero, you know the layout: collections and tags on the left, the works in the middle, and the details of the selected work on the right.

Works from the bibliographies of your open documents appear in **Library** by themselves, each under the name of its document in the sidebar. Removing a document from Papilot keeps its works.

## Add works

Drop one or more PDFs on the library. Papilot looks up the title, authors, venue, year and abstract, then saves each work without asking for confirmation. You can keep working in Papilot while it imports the files. Leave the window open until the import finishes.

| Drop them on | Where they go |
| --- | --- |
| The list of works | The current collection or document. In **References**, PDFs are saved for that document |
| A bibliography work without a PDF in **References** | Drop one PDF on its row or on **Add PDF** to attach it to that work |
| A collection, document or tag in the sidebar | That collection or tag, or the works you collected for that document |
| **Library** at the top of the sidebar | The library, while you work on a document |

- A PDF of a work you already have goes to that work. Drop it again to fill a missing abstract from the first page, even offline. Papilot keeps abstracts you edited or cleared. If the work has another PDF, Papilot keeps that one and offers **Use this PDF**.
- When Papilot matches an arXiv preprint to its published version, the work keeps the arXiv ID and shows the publication venue and year.
- A PDF that no source knows is saved under the title printed in it, or else under its file name. Correct the title or add a DOI, then click **Find details**.
- A PDF can be up to 50 MB.

You can also click **Add work** (**+**, next to the search field) and choose a way:

| Choice | What you do |
| --- | --- |
| **By identifier…** | Enter a DOI or arXiv ID. Papilot looks it up and adds the work at once. |
| **From PDFs…** | Choose PDFs. They are added as if you had dropped them. |
| **From BibTeX…** | Paste one or more entries. Check the details, then add them. |
| **By hand…** | Enter a title, then fill in the rest on the right. |

If a collection is open, new works go into it. With a document open in **References** or selected in **Library**, new works go into **Collected**. If an entry matches a work already in the library, choose **Collect for paper** to reuse that record.

To search online, turn on **Look up references online** in **Settings → Review preferences**. Papilot sends identifiers, titles and author names to lookup services. The PDF and its filename stay local. With online lookup off, Papilot can still match works in your library and read titles and abstracts from the page.

## Import from Zotero

1. Open **Settings → Library**. Papilot finds Zotero on this computer. To read your online library instead, click **Connect account**.
2. Under **Import from Zotero**, turn on each library you want: your own or a group.

Papilot imports the items with their manual tags, collections and PDF annotations, then follows later changes in Zotero. It never changes anything in Zotero.

| In Zotero | In Papilot |
| --- | --- |
| Item | A work, or details added to the work you already have |
| Collection | The same collection, with the ones inside it. A group library becomes a collection of its own. |
| Highlight, underline, sticky note, image, ink or text | A reading note on the same place in the PDF |

- What you change in Papilot stays. A note you edit stops following Zotero, and works, notes, tags and collections you delete do not come back. A collection you rename or move, and a work whose collections you change, also stop following Zotero there.
- An item you delete in Zotero leaves the library only if you never used its work in Papilot.
- With an account connected, Papilot reads whichever is newer: Zotero on this computer or your online library. Items that you have not synced yet can disappear while the online library is ahead, and return after Zotero syncs.
- Turning a library off stops the updates and keeps what was imported.
- **Use PDFs from Zotero** decides whether Papilot opens the PDFs Zotero keeps. Annotations wait until Papilot has their PDF. PDFs in your online account are downloaded when you find a work's PDF, not all at once.
- When a work has several PDFs, Papilot opens the one you added yourself, then the main PDF in Zotero, then a supplement. Imported highlights stay with the PDF they were made on.
- Zotero's own notes, and annotations saved inside a PDF file, are not imported.

## Find and organize works

The sidebar groups the places you can open: **My Library** (everything) and **Recently Read** first, then **Papers** (one list for each document) and **Collections**, with **Trash** at the bottom. **Duplicate Items** appears when Papilot finds some, and **Unfiled Items** once you have a collection. Click **Papers**, **Collections** or **Tags** to hide what is in that group, and again to show it.

### Search

Type in the search field above the list. The button in front of it chooses where to look:

| Choice | What it searches |
| --- | --- |
| **Title, Creator, Year** | Only these three |
| **All Fields & Tags** | Also venues, tags, citation keys, DOIs and arXiv IDs |
| **Everything** | The text of the PDFs and your reading notes, in the whole library or one document |

With **Everything**, put a phrase in double quotes. A result opens the PDF at that place. The first search can take a while, because Papilot reads every PDF once. Results appear as PDFs become searchable. For a work with several PDFs, only the one Papilot opens is searched.

In **References**, choose **Everything** to search the PDFs and notes of works in both **Bibliography** and **Collected**.

### Collections

- Click the button beside **Collections** in the sidebar to create one. Right-click a collection to add one inside it, rename, move, export or delete it.
- Drag works onto a collection to add them. A work can be in several collections. Drag a collection onto another to put it inside.
- Deleting a collection keeps its works, unless you choose **Delete collection and works…**.
- Drag works onto a document to save them under **Collected** there. The bibliography stays unchanged.

### Tags

- The tags of the works you see are below the collections. Click one or more to list only the works that have all of them.
- Drag works onto a tag to add it, or right-click the works and choose **Add tags…**.
- Right-click a tag to rename or delete it, or to give it a color and a position from 1 to 9. Press the number to add that tag to the selected works, or to remove it.

### The list

The icon in front of a title shows the type of work, such as a journal article, conference paper, preprint or book. Point at it to see the name. The authors, year and venue are under the title, and the tags, number of notes and a PDF icon are on the right. To change the order, click **Sort by Title** to the left of the search box and choose another field, such as **Date added**. Right-click a work for everything you can do with it. Select several works with `Ctrl` (`⌘` on macOS) or `Shift` to change them together. On a phone, tap **Select** first.

| Key | What it does |
| --- | --- |
| `Enter` or double-click | Open the PDF |
| `Ctrl+A` / `⌘A` | Select every work in the list |
| `Delete` | Remove from the open collection. In **My Library**, move to **Trash**. |
| `F2` | Rename the selected collection |
| Letters | Jump to the title that starts with them |

### Correct the details

Select a work and click a value on the right to change it. Only fields with a value are shown. To fill in another one, such as the volume or the abstract, click **Add details…**. Press `Enter` or click elsewhere to save, or `Esc` to cancel. Your corrections stay when Papilot reads the bibliography again. They do not change the bibliography file.

### Merge duplicates

**Duplicate Items** lists works that look like the same publication. Papilot never merges them by itself. Select a group, click **Merge works…** and choose the work to keep. It takes over the notes, tags, collections and documents of the others. You cannot undo a merge.

### Delete and restore

**Move to Trash…** takes a work out of the library. Open **Trash** to restore it, or to delete it for good with its tags and reading notes. Papilot never empties the trash by itself. A work that a document still cites cannot be moved to the trash.

### Export

Right-click a collection or the selected works and choose **Export collection…** or **Export BibTeX…** to download a `.bib` file.

## Add a work to a bibliography

Choose **Add to bibliography…** on a work, then confirm the document, the `.bib` file and the citation key. Papilot adds one entry at the end of that file. It does not change the text of your document, so you decide where to cite the work.

The work then moves from **Collected** to **Bibliography**. If you remove the entry from the `.bib` file later, a work you collected returns to **Collected**. Dropping a PDF or adding a work by title, identifier or pasted BibTeX leaves the document files unchanged.

### Cite a work while you write

In the source editor, start a citation, such as `\cite{` in LaTeX or `@` in Typst. Papilot suggests the entries in your bibliography first, then other works under **Library**, by title, author, year or key. When you choose one from **Library**, Papilot adds its entry to the bibliography and inserts the key.

Papilot adds entries to `.bib` files only. A Typst document that uses only a Hayagriva file (`.yml` or `.yaml`) can collect works, but you add the entry to that file yourself. Markdown documents have no **References**. In a repository whose main document is Markdown, suggestions from the library still work when the front matter names a `.bib` file, such as `bibliography: refs.bib`.

## Read and take notes

In **Library**, each PDF opens in its own tab. **My Library** in the same row brings you back to the list. In **References**, use **Back to References** to return to the document's list.

While you read, your notes are to the right of the PDF, as in your manuscript, and the PDF's sections are under **Contents** in its toolbar. **Thumbnails** and **Info**, next to **Notes**, show the pages and the work's details instead. The notes button in the toolbar hides and shows this side.

Mark the PDF with the same tools as your manuscript:

| Tool | Shortcut | Result |
| --- | --- | --- |
| **Note** | `T` | A highlight, with an optional comment |
| **Region** | `M` | A box around a figure, table or equation |
| **Sticky note** | `P` | A comment at one point on the page |

- Reading notes belong to the work, so you see the same notes from every document that uses it. They are never sent to an agent as instructions.
- Click a note in the list to go to its page. Use the search box below the list to find one, or **⋯** on a note to edit it, change its color or delete it. After you delete a note, you can undo it for one minute.
- **Export PDF with notes** downloads a copy with standard PDF annotations. Papilot never changes the original PDF, including files in your Zotero folder.
- If you replace the PDF with another version, highlights move to the same text when it occurs once. Other notes stay in the list as **Location unavailable**. Papilot keeps the PDF you added before in the `library` folder.

### Use a note as evidence

1. Open the PDF of a work your document cites, and click a note.
2. Click **Use as evidence…** and choose the sentence it supports.
3. Click **Supported** or **Partly supported**.

This works for LaTeX and Typst documents. The sentence then shows your evidence in **References** and on the manuscript PDF. You can add more notes to the same sentence. Citation checks and agents do not replace your evidence. To take it back, click **Remove evidence**. If you replace the PDF, your evidence stays and is marked **Earlier PDF**. Choose new evidence from the new PDF, or remove the old evidence so that the citation can be checked again.

## Back up the library

The library is stored on the computer that runs Papilot. See [CLI commands and background service](reference.md#cli-commands-and-background-service) for the folder and what to include in a backup.
