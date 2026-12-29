// Claude emits partial assistant envelopes whose content array can contain
// just one block. Its array index is not the original streaming block index
// (thinking and tool blocks also occupy indexes in the stream).
export class ClaudeText {
  current = '';
  private pending = new Map<string, { message: string; text: string; visible: boolean }>();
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

  delta(index: number, text: string) {
    const id = this.streamId(this.current, index);
    const block = this.pending.get(id) || { message: this.current, text: '', visible: false };
    // Keep leading whitespace for the first visible delta. A blank block
    // alone shouldn't create a timeline row that needs a visible final.
    block.text += text;
    this.pending.set(id, block);
    if (block.visible) return { id, delta: text };
    block.visible = Boolean(text.trim());
    return { id, delta: block.visible ? block.text : '' };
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
    for (const [id, { text }] of this.pending) {
      this.pending.delete(id);
      // Reserve the ID without treating partial text as a replayable final.
      this.completed.set(id, { kind: 'retired' });
      yield { id, text };
    }
  }

  private matchingStream(message: string, stream: string, text: string) {
    // Compact finals can shift the index, trim whitespace and append text.
    // Prefer the most specific nonempty prefix.
    const final = text.trim();
    let match: string | undefined, length = 0;
    for (const [id, block] of this.pending) {
      if (block.message !== message) continue;
      const prefix = block.text.trim();
      if (!prefix || !final.startsWith(prefix)) continue;
      if (prefix.length > length || (prefix.length === length && id === stream)) {
        match = id;
        length = prefix.length;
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
    const match = this.matchingStream(message, stream, text);
    const sameIndex = this.pending.has(stream) ? stream : undefined;
    // A new reply can share the opening words of a UUID-less replay.
    // Only a fully streamed repeat outranks a known reply. Diagnostics
    // can replace partial text, so a matching prefix still suffices there.
    if (!envelope && (!match || (!diagnostic && this.pending.get(match)?.text !== text))) {
      const existing = [...this.completed].findLast(([, block]) =>
        block.kind === kind && block.message === message && block.index === index && block.text === text);
      if (existing) return { id: existing[0], replayed: true };
    }

    // Either kind can arrive first and claim the shared fallback.
    const active = match ?? sameIndex;
    let id = active ?? fallback;
    if (!active && (this.completed.has(id) || this.pending.has(id))) {
      id = `${message}:${kind}:${index}`;
      for (let n = 2; this.completed.has(id) || this.pending.has(id); n++) id = `${message}:${kind}:${n}:${index}`;
    }
    this.pending.delete(id);
    this.completed.set(id, { message, index, text, kind });
    if (key) this.finals.set(key, id);
    return { id, replayed: false };
  }
}
