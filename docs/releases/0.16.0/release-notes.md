# Papilot 0.16.0

Arrange workspace panels into draggable **tab groups and detached windows**, compare any **saved version against your current manuscript PDF**, discover models and test endpoints in **Papilot Writer's Custom API** or connect directly to **MiniMax (`minimax.io` / `minimax.cn`)**, install native **Windows ARM64** builds, and enjoy faster PDF-to-source jumps, `\import` PDF diffs, and signed Git commit support.

## Workspace tab groups, docking, and detached windows

- **Editor-style side panel tabs.** **New task**, the LaTeX source editor, and open task chats now live as tabs in resizable groups around the PDF or review pane. Drag any tab onto another group, onto a group's lower half to split it, to the left/right/bottom edge to dock a new group, or onto the page to float it — letting you place the source editor on the left or keep it open beside a chat. **Hide panels** gives the PDF the full area, and **Reset panel layout** restores the default right-hand group. ([#336](https://github.com/PapilotAI/papilot/issues/336), [#384](https://github.com/PapilotAI/papilot/issues/384), [#372](https://github.com/PapilotAI/papilot/pull/372), [#391](https://github.com/PapilotAI/papilot/pull/391), [#406](https://github.com/PapilotAI/papilot/pull/406))
- **Multi-monitor pop-out windows & tab-first `⌘W` / `Ctrl+W`.** Click **Open in a new window** (or drop a floating tab group in the desktop app) to edit LaTeX or watch task chats on another display with unsaved drafts, undo history, and review cards intact. Desktop windows remember their last position and interface size. **⌘W** / **Ctrl+W** now closes the active chat or source tab before closing the window (preserving source drafts), while **⌘⇧W** / **Ctrl+Shift+W** closes the focused window. ([#399](https://github.com/PapilotAI/papilot/issues/399), [#372](https://github.com/PapilotAI/papilot/pull/372), [#400](https://github.com/PapilotAI/papilot/pull/400))

## Version comparison against the current draft

- **Compare any saved version with your current manuscript PDF.** From **Version history**, open a side-by-side typeset PDF comparison between any earlier commit and your working draft (including uncommitted edits). Changed passages and figures are highlighted, LaTeX error warnings appear per side, notes added to the current draft feed straight into manuscript tasks, and closing the comparison cancels any in-flight PDF build. ([#379](https://github.com/PapilotAI/papilot/issues/379), [#397](https://github.com/PapilotAI/papilot/pull/397))

## Papilot Writer: Custom API discovery & regional MiniMax

- **Model discovery, configuration, and connection testing for Custom API.** Choose OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, or Google Gemini in **Settings → Agents → Papilot Writer → Custom API**, click **Fetch models** to pull available models and advertised limits/efforts, override context/output limits or default reasoning effort, and run **Test connection** before saving. Custom requests honor the host's proxy and trusted CA settings. ([#395](https://github.com/PapilotAI/papilot/pull/395))
- **Direct MiniMax (`minimax.io` / `minimax.cn`) support.** Save a regional MiniMax key (`MINIMAX_API_KEY` or `MINIMAX_CN_API_KEY`) directly in Writer settings. Papilot discovers regional models from `/v1/models`, filters non-chat entries, routes M3+ models through MiniMax's native OpenAI Chat Completions endpoint with 1M context, image input, and reasoning effort controls (with safe always-thinking compaction handling and automatic fallback to active `MiniMax-M4` during discovery outages). ([#419](https://github.com/PapilotAI/papilot/pull/419))
- **On-demand model refresh & failed step recovery.** Refresh connected agents' model lists on demand in **Settings → Agents** (and on reconnect) without discarding the cached catalog if a probe fails, and recover failed turns with **Retry** and **Refresh** buttons directly on the error card. ([#376](https://github.com/PapilotAI/papilot/pull/376))

## Native Windows ARM64 & self-hosted deployments

- **Native Windows ARM64 builds & WinGet.** Releases now publish native Windows ARM64 installers (`Papilot-0.16.0-win-arm64.exe` and `Papilot-0.16.0-win-arm64-portable.exe`) verified on native `windows-11-arm` CI runners, alongside WinGet `arm64` manifest support. ([#408](https://github.com/PapilotAI/papilot/issues/408), [#416](https://github.com/PapilotAI/papilot/pull/416))
- **Managed web host controls.** Added self-hosted options for an agent allowlist, single-paper mode, streamlined single-agent chrome, and faster startup. ([#370](https://github.com/PapilotAI/papilot/pull/370), [#373](https://github.com/PapilotAI/papilot/pull/373))

## Git signing, LaTeX, and reliability fixes

- **Signed Git commits.** Keep commits readable in the Git panel and **Version history** when `log.showSignature` is enabled ([#411](https://github.com/PapilotAI/papilot/pull/411)), honor `commit.gpgsign=true` for restore, task-delivery, and GitHub snapshot commits, and surface signing failures during Git sync ([#417](https://github.com/PapilotAI/papilot/pull/417)).
- **LaTeX & PDF editing reliability.** Render typeset PDF diffs for files included via `\import{directory}{file}` ([#380](https://github.com/PapilotAI/papilot/pull/380)), speed up **Edit source (`E`)** jumps on long manuscripts by reusing SyncTeX data per build ([#414](https://github.com/PapilotAI/papilot/issues/414), [#415](https://github.com/PapilotAI/papilot/pull/415)), fix Windows SyncTeX lookup and TeX log attribution on non-ASCII paths under legacy ANSI code pages ([#375](https://github.com/PapilotAI/papilot/issues/375), [#378](https://github.com/PapilotAI/papilot/pull/378)), let Antigravity read the current AI review PDF across turns ([#374](https://github.com/PapilotAI/papilot/issues/374), [#377](https://github.com/PapilotAI/papilot/pull/377)), and keep source-editor change bars stable across saves and commits ([#371](https://github.com/PapilotAI/papilot/pull/371)).
- **Security & supply-chain hardening.** Hardened CI supply-chain checks and upgraded `cross-spawn` to `7.1.2` (addressing Windows command injection advisories) along with `@fastify/static` and `glob`. ([#382](https://github.com/PapilotAI/papilot/pull/382), [#385](https://github.com/PapilotAI/papilot/pull/385), [#387](https://github.com/PapilotAI/papilot/pull/387), [#389](https://github.com/PapilotAI/papilot/pull/389), [#392](https://github.com/PapilotAI/papilot/pull/392), [#401](https://github.com/PapilotAI/papilot/pull/401), [#402](https://github.com/PapilotAI/papilot/pull/402), [#403](https://github.com/PapilotAI/papilot/pull/403))

## Update or install

- **Desktop:** upgrading from 0.15.0 requires a new 0.16.0 desktop installer/package because the desktop shell changed (`desktop/main.ts`, `desktop/popout-windows.ts`, `desktop/preload.cts`). Download the matching release asset (macOS Apple Silicon/Intel DMG or ZIP, Windows x64 or ARM64 installer/portable executable, or Linux x64 AppImage/deb) or open the release link from **Settings → Updates**. Quit Papilot before replacing the application; your papers, tasks, and settings stay intact.
- **Package managers:**
  - macOS (Homebrew): `brew upgrade --cask PapilotAI/tap/papilot` (or `brew tap PapilotAI/tap && brew trust PapilotAI/tap && brew install --cask PapilotAI/tap/papilot`)
  - Windows (WinGet / Scoop): `winget upgrade PapilotAI.Papilot` (now supports x64 and ARM64) or `scoop update papilot`
  - Debian/Ubuntu (signed APT) & Arch Linux (AUR): upgrade via `apt` or your AUR helper (`papilot-bin`)
- **Command line and web server:** run `npm install -g papilot@0.16.0` with Node.js 22.22 or newer, then restart Papilot.
- **VS Code:** install or update **Papilot Workspace** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=PapilotAI.papilot-vscode).

Compiling manuscripts requires Git and a TeX distribution on the host. Experiments remain off unless enabled.

## Thanks

A huge thank-you to every community contributor and issue reporter who helped shape Papilot 0.16.0:

- [@jiangsy](https://github.com/jiangsy) — built dockable/floating workspace panels ([#372](https://github.com/PapilotAI/papilot/pull/372)), side-panel tab groups ([#391](https://github.com/PapilotAI/papilot/pull/391)), tab-closing shortcuts ([#400](https://github.com/PapilotAI/papilot/pull/400)), faster PDF-to-source jumps ([#415](https://github.com/PapilotAI/papilot/pull/415)), and source-editor change bar stability ([#371](https://github.com/PapilotAI/papilot/pull/371))
- [@Zhong0118](https://github.com/Zhong0118) — built saved-version vs. current-draft PDF comparison ([#397](https://github.com/PapilotAI/papilot/pull/397)) and Writer Custom API discovery, configuration, and connection testing ([#395](https://github.com/PapilotAI/papilot/pull/395))
- [@octo-patch](https://github.com/octo-patch) — added regional MiniMax integration in Papilot Writer ([#419](https://github.com/PapilotAI/papilot/pull/419))
- [@iyuzhang](https://github.com/iyuzhang) — fixed Git panel and Version history rendering for signed commits ([#411](https://github.com/PapilotAI/papilot/pull/411))
- [@Sigewinne-330](https://github.com/Sigewinne-330) — added PDF diff rendering for LaTeX files loaded with `\import` ([#380](https://github.com/PapilotAI/papilot/pull/380))
- [@marslicy](https://github.com/marslicy) — requested native Windows ARM64 builds ([#408](https://github.com/PapilotAI/papilot/issues/408))
- [@Zi-Shen](https://github.com/Zi-Shen) — reported slow PDF-to-source navigation on long manuscripts ([#414](https://github.com/PapilotAI/papilot/issues/414))
- [@choucaicai](https://github.com/choucaicai) — requested side-panel tabs and tab-first `⌘W` closing ([#384](https://github.com/PapilotAI/papilot/issues/384), [#399](https://github.com/PapilotAI/papilot/issues/399))
- [@xiang1234-bit](https://github.com/xiang1234-bit) — reported Windows non-ASCII SyncTeX lookup and Antigravity AI-review PDF access issues ([#374](https://github.com/PapilotAI/papilot/issues/374), [#375](https://github.com/PapilotAI/papilot/issues/375))
- [@b-burton](https://github.com/b-burton) — requested movable and left-dockable manuscript editor panes ([#336](https://github.com/PapilotAI/papilot/issues/336))

See the [detailed changelog](https://github.com/PapilotAI/papilot/blob/v0.16.0/CHANGELOG.md) and [all changes since 0.15.0](https://github.com/PapilotAI/papilot/compare/v0.15.0...v0.16.0).
