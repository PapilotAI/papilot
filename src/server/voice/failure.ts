// Internal failure codes only. The public routes map failures to localized
// recovery actions and never send diagnostic messages or native stacks.
export class SpeechFailure extends Error {
  constructor(readonly code: 'download' | 'size' | 'checksum' | 'inference' | 'model' | 'session' | 'cancelled' | 'cloud' | 'vad') {
    super(code);
  }
}
