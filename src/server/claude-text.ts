// Claude emits partial assistant envelopes whose content array can contain
// just one block. Its array index is not the original streaming block index
// (thinking and tool blocks also occupy indexes in the stream).
type Repeat = { id: string; text: string };
type Stream = { message: string; index: number; text: string; visible: boolean; stopped?: boolean; repeat?: Repeat };

export class ClaudeText {
  current = '';
  private pending = new Map<string, Stream>();
  private openRepeats = new Map<string, Repeat>();
  private completed = new Map<string, { message: string; index: number; text: string; kind: 'reply' | 'error' } | { kind: 'retired' }>();
  private finals = new Map<string, string>();
  private diagnosticEnvelopes = new Set<string>();

  // Even a textless error can end a stream. Its replay must not end a retry.
  isDiagnosticReplay(uuid: string) {
    if (this.diagnosticEnvelopes.has(uuid)) return true;
    this.diagnosticEnvelopes.add(uuid);
    return false;
  }

  // A new stream can reuse a completed slot, even after a UUID-less final.
  // All its deltas share the first unfinished identity.
  private streamId(message: string, index: number) {
    let id = `${message}:${index}`;
    for (let n = 1; this.completed.has(id); n++) id = `${message}:stream:${n}:${index}`;
    return id;
  }

  startMessage(message: string) {
    this.openRepeats.clear();
    this.current = message;
  }

  blockBoundary(index: number, stopped: boolean) {
    this.openRepeats.delete(`${this.current}:${index}`);
    const block = this.pending.get(this.streamId(this.current, index));
    if (block) block.stopped = stopped;
  }

  delta(index: number, text: string) {
    const id = this.streamId(this.current, index);
    const slot = `${this.current}:${index}`;
    const block = this.pending.get(id) || { message: this.current, index, text: '', visible: false, repeat: this.openRepeats.get(slot) };
    this.openRepeats.delete(slot);
    // Keep leading whitespace for the first visible delta. A blank block
    // alone shouldn't create a timeline row that needs a visible final.
    block.text += text;
    this.pending.set(id, block);
    // Until the next final, a delta after an open repeat could extend that
    // reply or start another one. Don't publish a speculative extra row.
    const delta = block.visible ? text : block.text;
    block.visible ||= Boolean(text.trim());
    return { id, delta: block.visible && !block.repeat ? delta : '' };
  }

  discardBlank(message: string, index: number) {
    const stream = this.streamId(message, index);
    if (this.pending.get(stream)?.visible === false) {
      this.pending.delete(stream);
      return;
    }
    for (const [id, block] of this.pending) {
      if (block.message === message && !block.visible) { this.pending.delete(id); return; }
    }
  }

  // A synthetic error may replace partial text instead of completing it
  // verbatim. Earlier completed replies can share the same message ID.
  *pendingIds(message: string) {
    for (const [id, block] of this.pending) if (block.message === message) yield id;
  }

  // A synthetic error can have its own message ID. All outstanding
  // top-level streams belong to the interrupted attempt.
  *retirePending() {
    this.openRepeats.clear();
    for (const [id, { text }] of this.pending) {
      this.pending.delete(id);
      // Reserve the ID without treating partial text as a replayable final.
      this.completed.set(id, { kind: 'retired' });
      yield { id, text };
    }
  }

  *terminalReplies(errors: string[]) {
    const diagnostics = new Set(errors.map(error => error.trim()));
    for (const [id, block] of this.completed) {
      if (block.kind === 'reply' && diagnostics.has(block.text.trim())) yield id;
    }
  }

  private matchingStream(message: string, stream: string, text: string, diagnostic: boolean) {
    // Compact finals can shift the index, trim whitespace and append text.
    // Prefer the most specific nonempty prefix.
    const final = text.trim();
    let match: { id: string; prefix: string; continuation?: string } | undefined;
    for (const [id, block] of this.pending) {
      if (block.message !== message) continue;
      const combined = block.repeat && !diagnostic ? (block.repeat.text + block.text).trim() : '';
      const continues = combined.length > 0 && final.startsWith(combined);
      const prefix = continues ? combined : block.text.trim();
      if (!prefix || !final.startsWith(prefix)) continue;
      if (!match || prefix.length > match.prefix.length || (prefix.length === match.prefix.length && id === stream)) {
        match = { id, prefix, continuation: continues ? block.repeat?.id : undefined };
      }
    }
    return match;
  }

  complete(message: string, index: number, text: string, envelope?: string, diagnostic = false) {
    const kind = diagnostic ? 'error' : 'reply';
    const fallback = envelope ? `${message}:${envelope}:${index}` : `${message}:${index}`;
    const key = envelope && `${kind}:${fallback}`;
    const previous = key && this.finals.get(key);
    if (previous) return { id: previous, replayed: true };

    const stream = this.streamId(message, index);
    const match = this.matchingStream(message, stream, text, diagnostic);
    const sameIndex = this.pending.has(stream) ? stream : undefined;
    // A new reply can share the opening words of a UUID-less replay.
    // Only a fully streamed repeat outranks a known reply. Diagnostics
    // can replace partial text, so a matching prefix still suffices there.
    const existing = !envelope && [...this.completed].findLast(([, block]) =>
      block.kind === kind && block.message === message && block.index === index && block.text === text);
    if (existing && (!match || (!diagnostic && match.prefix !== text.trim()))) {
      return { id: existing[0], replayed: true };
    }

    // Either kind can arrive first and claim the shared fallback.
    const active = match?.id ?? sameIndex;
    let id = match?.continuation ?? active ?? fallback;
    if (!active && (this.completed.has(id) || this.pending.has(id))) {
      id = `${message}:${kind}:${index}`;
      for (let n = 2; this.completed.has(id) || this.pending.has(id); n++) id = `${message}:${kind}:${n}:${index}`;
    }
    if (active) {
      const block = this.pending.get(active)!;
      // A UUID-less repeat before block_stop may still be a replay of the
      // earlier final. Remember the streaming index even for compact finals.
      if (existing && !diagnostic && !block.stopped) {
        this.openRepeats.set(`${message}:${block.index}`, { id, text: match?.continuation ? text : block.text });
      }
      this.pending.delete(active);
    }
    this.completed.set(id, { message, index, text, kind });
    if (key) this.finals.set(key, id);
    return { id, replayed: false };
  }
}
