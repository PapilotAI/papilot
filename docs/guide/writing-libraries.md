Open **Knowledge base** below **Library** in the sidebar on the local computer. Choose **Domain knowledge** for evidence and terminology or **Writing style** for examples of phrasing. Check the main file at the top of the panel. A paper and its response letter can live in one repository and use different libraries.

## Add and inspect sources

1. Expand **Add sources** and choose **Local files**. Select **Add to both libraries** first if you want to use a source in both.
2. Choose a PDF with selectable text or a file in TeX, DOCX, Markdown, plain text or BibTeX format. Select a TeX root and the files it includes together. Papilot expands only the files you supply. Scans need OCR first.
3. Click the file name and inspect `source.md`. Check the extracted text, particularly equations, tables and columns. For DOCX files, the importer reads the document body.
4. Write a note in `knowledge.md` or `style.md` and click **Save**. It stays with this paper. A nonempty note takes precedence over the generated analysis. Clear the note and save to use that analysis again.

![A terminology source and a local note in the domain library](../assets/readme-showcase/writing-libraries.png)

**Search** looks through enabled sources. Open **Pin paragraphs** to give a passage priority. **Pin once** expires when Papilot includes the passage in a request. Pin it again if the agent fails to start. A pinned passage still needs to fit the budget.

## Choose what the model can use

**Manual only** adds context when you ask for it. Try `@domain Check the terminology in section 2` or `@style Polish the introduction`. **On demand** lets Papilot select context for matching tasks. In either mode, agents can also search the library directly. Choose **Off** to prevent future retrieval from that library.

**Settings → Token budget settings** controls how much context Papilot adds automatically. Enter a whole number or a value such as `1.5k` for 1,500. These estimates exclude other messages and direct agent searches. They do not predict the cost of a request.

For optional analysis, select sources and choose **Analyze new**. Check the estimated calls and input before you confirm. Papilot sends text to your configured quick model in chunks and charges may apply. Deep analysis uses smaller chunks. You can pause and resume. **Reanalyze selected sources** sends all chunks again. Check the results against the original.

## Share a source or customize prompts

Open the library in the destination paper once. Return to the original, select a source you own, choose the destination, then click **Share**. This gives the other paper access to the source and generated analysis. Each paper keeps its own edits. Use **Revoke** before removing a shared original. Revocation cannot retract prior messages or exports.

Under **Edit prompts**, choose the prompt for learning or applying a library. Save a paper override or confirm a personal default. Paper overrides take priority. You can restore an earlier version from **History**. Changing the prompt does not automatically reanalyze sources.

The `knowledge` folder beside Papilot’s data store holds the local index, cached sources, notes, prompts and job records. Removing a source may leave cached copies. Keep this folder private and out of the manuscript repository.

## Import and update linked sources

- **Zotero** — If Zotero is running and **Settings → Advanced → Allow other applications on this computer to communicate with Zotero** is enabled, Papilot tries the [local API](https://www.zotero.org/support/dev/web_api/v3/local_api) first. The local database still supplies linked PDFs, group identities and Better BibTeX keys. If the API is unavailable, Papilot reads the local database as before. A separately selected data directory takes priority. Connected accounts continue to use the Web API.

- **Obsidian** — For a connected vault folder, **Check updates** and applying changes try the [Obsidian CLI](https://obsidian.md/help/cli) when the app is running and its CLI is on the system path. Papilot verifies the vault path and reads missing or unavailable notes from the folder. Selecting files in a browser still uploads those files directly.

**Zotero** uses the configuration under **Settings → Library**. Filter the available records and select PDFs, or a local item's annotations and notes, to import. **Obsidian** lets you pick a vault folder and select Markdown notes, or connect a vault folder on this computer with **Obsidian vault folder** and **Use**. Wiki links and frontmatter are cleaned into readable Markdown.

**Choose how to import a note.** The browser file picker imports a snapshot. To follow future edits, connect the vault, choose **Check updates**, select the new note and click **Apply selected changes**. If you already uploaded a snapshot, it stays separate. Each connected note belongs to its original vault. Switching folders leaves its content, analysis and sharing permissions intact, even if another vault contains an identical note at the same path. After switching, check again before applying changes.

**Check updates** lists new vault notes and modified or removed sources. Choose new Zotero items in the Zotero picker. Applying updates preserves shared access, local notes and existing analysis for the selected sources and marks changed sources for reanalysis. Removing the original marks it missing while preserving your notes. New notes go to the current library or to both when **Add to both libraries** is checked. If the vault or Zotero cannot be read, Papilot reports the source as unavailable.
