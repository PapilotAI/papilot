# Voice input

Dictate instructions for a new task, a follow-up or a PDF note. Papilot inserts text at the cursor. Your agent receives the text when you submit it. Papilot does not attach the recording.

## Set up dictation

1. Open **Settings → Voice input** or click the microphone in an input field.
2. For local recognition, choose **Workspace computer**, select a model, click **Download**, then **Use for dictation**. The menu shows each model's download size and license. Try Qwen3 ASR for Chinese or Whisper Small for multilingual dictation. Model downloads come from Hugging Face and are checked against a pinned checksum.
3. Under **Advanced**, select a microphone. **Test microphone** records up to ten seconds and plays it back on the current device. **Test model** sends audio to the selected recognizer and displays its transcript. Allow microphone access when prompted.

In a browser, use HTTPS or localhost. If your microphone is disconnected, choose **System default** or another available input. On macOS, the experimental Typeless integration takes precedence for new PDF notes while enabled.

## Dictate and review

- Click the microphone, speak and click Stop. You can edit the inserted text before submitting. To replace a phrase, select it before recording and leave the selection in place.
- With the field focused, press **Ctrl+Shift+D** (**⌘+Shift+D** on Mac). Tap to toggle or hold to record until you release. You can choose a single shortcut mode under **Advanced**.
- To submit directly, click the send button while recording. If you edit the draft while waiting for the transcript, check it and submit manually.
- Press **Esc** to discard the recording. Leaving the field's workspace view also cancels dictation. If transcription fails, choose **Retry** to reuse the recording. Cancel to discard it.
- Recording stops automatically after five minutes. Papilot buffers 16 kHz mono audio in memory for retries. Longer instructions can be dictated in parts.

## Recognition and privacy

**Workspace computer** runs the model on the computer hosting Papilot. When you connect remotely, audio travels to that computer. Streaming can show partial text before you stop, depending on the model. **Advanced** lets you set CPU use, silence filtering and when to unload the model. Some models can translate speech into English.

For cloud recognition, select OpenAI, Grok, ElevenLabs or OpenRouter and save the provider's API key from the workspace computer. If a key is already configured, choose **Use for dictation**. Papilot stores the key as a plain text file under `PAPILOT_DATA/voice` on that computer. Anyone with access to that workspace can use the configured provider. Use **Remove** there to delete the key. Each cloud transcription sends the recording through the workspace computer to the configured provider and may incur charges.

**Dictionary** entries apply to this browser and workspace environment. The **Project dictionary** adds project-specific names. Use one entry per line, for example `LaTeX | lay tech`. Providers that accept vocabulary hints may receive these terms. Papilot also corrects alternate spellings in the result.

**Clean up transcripts** is off by default. Enabling it sends the text and any cleanup instructions to your background model, even with local speech recognition. Choose **Skip** to use the original transcript. If cleanup fails, review and submit the original text manually.

Papilot adapts the recording and recognition pipeline from [T3 Code](https://github.com/pingdotgg/t3code/tree/649fc67fc85e37894ed1ba59d7afa3669cded71a) under the [MIT license](../src/server/voice/T3-LICENSE.txt).
