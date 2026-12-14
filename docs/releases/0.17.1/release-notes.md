# Papilot 0.17.1

This patch fixes two delays when reopening a workspace.

- **After the workspace appears.** In projects with many files or folders, clicks could go unanswered while Papilot built a hidden file list. Papilot now reads the list when you open **Files** and removes the rows when you close it. In a large project, loading the manuscript and opening **Files** for the first time can still take several seconds.
- **While opening or refreshing the workspace.** Papilot 0.17.0 could pause for several seconds while checking the version of `cloudflared`, even if you had never used Papilot Connect. Connect now checks the helper when needed, and other requests can continue during the check.

## Update or install

- In the 0.17.0 desktop app, open **Settings → Updates** and select **Update now**. The desktop shell is unchanged, so the in-app update downloads only Papilot's code.
- If you cannot reach Settings, quit Papilot and install the matching desktop package from the assets below. On macOS, choose the Apple Silicon or Intel DMG for your Mac and replace Papilot in Applications. Your documents, tasks and settings stay in place.
- For a managed installation, update through your package manager.
- For the CLI or web server, run `npm install -g papilot@0.17.1` with Node.js 22.22 or newer, then restart Papilot.

[Detailed changelog](https://github.com/PapilotAI/papilot/blob/v0.17.1/CHANGELOG.md) · [All changes since 0.17.0](https://github.com/PapilotAI/papilot/compare/v0.17.0...v0.17.1)
