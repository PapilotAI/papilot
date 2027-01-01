# Voice input

Dictate instructions for a new task, a follow-up or a PDF note. Papilot inserts text at the cursor. Your agent receives the text when you submit it. Papilot does not attach the recording.

## Set up dictation

1. Click the microphone in a task or PDF note. On the workspace computer, review the suggested model and download size, then select **Download model**. You can pick another model here. When setup finishes, press the microphone to start recording.
2. For a remote workspace, choose a destination in **Settings → Voice input → Transcribe with** before you record. Papilot remembers the choice for this browser and environment. Switching environments cancels recording. There is no automatic fallback to another host or cloud provider.
3. Use **Compare models** to filter the 64-model catalog by language. Speed estimates show the time to process 30 seconds of audio on reference hardware. Ratings and recommendations use the available language benchmarks. The workspace checks downloaded files against pinned checksums. It looks for matching files in the Hugging Face cache and Handy first. **Use existing** links a verified GGUF file from a local path or folder. Removing a link leaves the original in place.
4. In **Settings → Voice input → Microphone**, move devices up or down to rank them. Papilot uses the first connected microphone, including **System default**. **Test microphone** plays back up to ten seconds locally. **Test model** sends audio to the selected recognizer and skips cleanup.

In a browser, use HTTPS or localhost. If your microphone is disconnected, choose **System default** or another available input. On macOS, the experimental Typeless integration takes precedence for new PDF notes while enabled.

## Dictate and review

- Click the microphone, speak and click Stop. You can edit the inserted text before submitting. To replace a phrase, select it before recording and leave the selection in place.
- With the field focused, press **Ctrl+Shift+D** (**⌘+Shift+D** on Mac). Tap to toggle or hold to record until you release. Choose **Auto**, **Hold** or **Toggle** next to **Dictation shortcut** in **Settings → Voice input**. To change the keys, click the current shortcut and press the new combination. You can also do this under **Keyboard shortcuts**.
- To submit directly, click the send button while recording. If you edit the draft while waiting for the transcript, check it and submit manually.
- Press **Esc** to discard the recording. If you switch tabs within a project, a floating control keeps the recording tied to the original task draft. Stop there to insert the transcript without submitting it. Closing a PDF note or queued edit cancels its recording. Hiding the browser page also stops capture. If transcription fails, choose **Retry** to reuse the recording. Cancel to discard it.
- Recording stops automatically after five minutes. Papilot buffers 16 kHz mono audio in memory for retries. Longer instructions can be dictated in parts.

| Task follow-up | PDF note | New task on mobile |
| --- | --- | --- |
| ![A partial transcript beside the waveform in a task draft](assets/voice-input/task.png) | ![Stop and send controls while dictating a PDF note](assets/voice-input/note.png) | ![Recording in a narrow, dark-mode task editor](assets/voice-input/mobile.png) |

## Recognition and privacy

**Workspace computer** runs the model on the computer hosting Papilot. When you connect remotely, audio travels to that computer. The **Workspace computer** section lets you choose the hardware, filter silence and set when to unload the model. Leave **Hardware** on **Auto** or select a specific GPU or CPU. Streaming can show partial text before you stop, depending on the model. Hovering over or focusing a configured microphone preloads the model unless you choose **Immediately**. **Unload now** frees idle model memory. Some models can translate speech into English.

**Apple Speech** runs locally on supported macOS 26+ desktop builds with the Apple speech helper. Choose a language and allow its assets to download. Papilot filters filler words on the Mac. Apple Speech uses the dictionary only with cleanup and does not offer silence filtering.

**On this device** appears when the browser supports explicitly local speech recognition and language packs. On mobile Papilot checks that option first. Availability depends on the browser, OS and language. Papilot runs in the mobile browser and does not bundle T3's native iOS or Android clients. If the browser cannot run offline recognition, choose a workspace or cloud destination. Papilot never substitutes a network speech service for device recognition.

For cloud recognition, select OpenAI, Grok, ElevenLabs or OpenRouter and save the provider's API key from the workspace computer. If a key is already configured, choose **Use for dictation**. For OpenRouter, **Sign in with OpenRouter** opens a sign-in page and returns to a temporary loopback listener on the workspace computer. The model menu uses the provider's zero data retention catalog. Papilot requests zero data retention for each transcription. To keep a key outside Papilot, enter an environment variable reference such as `env:OPENAI_API_KEY`. Papilot stores the reference, pasted key or sign-in key as a plain text file under `PAPILOT_DATA/voice` on that computer. Anyone with access to that workspace can use the configured provider. Use **Remove** there to delete the key. Each cloud transcription sends the recording through the workspace computer to the configured provider and may incur charges.

**Remove filler words** is on by default. Papilot filters standalone hesitations such as “uh”, “嗯” and “呃” from the final transcript without calling a cleanup model. Turn it off in **Settings → Voice input** to keep them. Papilot preserves any saved choice.

**Dictionary** entries apply to this browser and workspace environment. The **Project dictionary** adds project-specific names. Use one entry per line, for example `LaTeX | lay tech`. Providers that accept vocabulary hints may receive these terms. Project entries take priority. The first 100 entries are used, with up to eight aliases per term and 50 characters per spelling. Papilot corrects alternate spellings in the result and again after cleanup.

**Clean up transcripts** is off by default. Enabling it sends the transcript, draft text before and after the cursor, any selection, the dictionary and cleanup preferences to the workspace. The background model or the selected **Cleanup model** receives the transcript, draft context and instructions, even with local recognition. The cleanup request contains no audio. Use a **Correction cue** such as “scratch that” to mark spoken corrections. Choose **Skip** to use the original transcript. If cleanup fails, review and submit the original text manually.

Papilot adapts the recording and recognition pipeline from [T3 Code](https://github.com/pingdotgg/t3code/tree/649fc67fc85e37894ed1ba59d7afa3669cded71a) under the [MIT license](../src/server/voice/T3-LICENSE.txt).
