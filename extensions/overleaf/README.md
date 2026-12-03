# Try Papilot with an open Overleaf project

This experimental Chromium extension uses the Overleaf Cloud tab you choose. You can download the complete project and review a local edit to the open source file before sending it back to the Overleaf editor.

1. In Ego Lite or a Chromium browser, open the extensions manager, enable **Developer mode**, select **Load unpacked**, and choose this directory (the one containing `manifest.json`).
2. In your usual browser profile, open your project on **overleaf.com**, select a `.tex`, `.ltx` or `.bib` file in the source editor, and click the extension in the toolbar. Keep both tabs open.
3. Select **Download project ZIP**, extract it, and open the extracted folder in Papilot using **Open existing folder**. If you already have that folder, use your existing copy. **Download source** also saves an individual file.
4. In the extension tab choose the matching local file **before** editing. Pairing checks that its name and text match the visible Overleaf file. Edit and save in Papilot, then click **Review local changes** and **Apply to Overleaf**. Check Overleaf's save indicator.
5. If someone edits the Overleaf copy, download the new source and reconcile the two files in Papilot before pairing again. Use a separate local copy of a project that already has Papilot's automatic Overleaf synchronization enabled.

![Previewing a local edit before applying it in the Overleaf source editor](../../docs/assets/overleaf-browser-extension.png)

The extension pairs one source file at a time. It keeps the pairing in that tab's memory. Reloading the Overleaf page or closing the extension tab requires a new pairing. The preview shows the range between the first and last differences. Multiple edits within that range are submitted together and may affect comment anchors. For a single passage, make and apply that edit before starting the next one.

The extension uses `activeTab` and `scripting` on a toolbar click. The browser handles the project's regular ZIP download. The extension reads the visible source editor and the one local file selected in the browser picker. No account tokens, cookie permissions, background synchronization, Papilot server access or network bridge are needed. The editor hook used by this experiment is unstable. A change in Overleaf can require an extension update. [Overleaf's extension-facing editor state](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/shared/context/ide-context.tsx#L25-L37)

## 在 Ego Lite 中试用

1. 在扩展管理页打开**开发者模式**，选择**加载已解压的扩展**，指向本目录。在平时已登录的标签页打开 Overleaf 项目，切到源码编辑器并选中一个文件，然后点击工具栏里的扩展。
2. 首次使用可点**下载项目 ZIP**，解压后在 Papilot 里选择**打开已有文件夹**。已有同一项目的本地副本时可以直接使用。
3. 编辑前点击**选择内容一致的本地文件**配对。在 Papilot 里修改并保存，再回扩展点击**预览本地修改**，检查后点**应用到 Overleaf**。在 Overleaf 标签页确认保存状态。
4. 如果合作者先改了同一文件，扩展会停止写回。下载最新源码，在本地对比合并后再配对。

本原型支持 Overleaf 云端项目，每次回写一个源文件。浏览器负责登录和下载；两边修改文件都需要你主动操作。
