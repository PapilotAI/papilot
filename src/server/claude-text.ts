// Claude emits partial assistant envelopes whose content array can contain
// just one block. Its array index is not the original streaming block index
// (thinking and tool blocks also occupy indexes in the stream).
export class ClaudeText {
  current = '';
  private pending = new Map<string, { message: string; text: string }>();
  private completed = new Map<string, { message: string; index: number; text: string; kind: 'reply' | 'error' }>();
  private finals = new Map<string, string>();

  // A new stream can reuse a completed slot, even after a UUID-less final.
  // All its deltas share the first unfinished identity.
  private streamId(message: string, index: number) {
    let id = `${message}:${index}`;
    for (let n = 1; this.completed.has(id); n++) id = `${message}:stream:${n}:${index}`;
    return id;
  }

  delta(index: number, text: string) {
    const id = this.streamId(this.current, index);
    const block = this.pending.get(id) || { message: this.current, text: '' };
    block.text += text; this.pending.set(id, block);
    return id;
  }

  // A synthetic error may replace partial text instead of completing it
  // verbatim. Earlier completed replies can share the same message ID.
  *pendingIds(message: string) {
    for (const [id, block] of this.pending) if (block.message === message) yield id;
  }

  complete(message: string, index: number, text: string, envelope?: string, diagnostic = false) {
    const kind = diagnostic ? 'error' : 'reply';
    const fallback = envelope ? `${message}:${envelope}:${index}` : `${message}:${index}`;
    const key = envelope && `${kind}:${fallback}`;
    if (key && this.finals.has(key)) return this.finals.get(key)!;

    // The final can revise the active stream's text. Compact envelopes can
    // also move a streamed block to a different index after thinking or tools.
    const stream = this.streamId(message, index);
    const active = this.pending.has(stream) ? stream
      : [...this.pending].find(([, block]) => block.message === message && block.text === text)?.[0];
    const existing = active ?? [...this.completed].findLast(([, block]) =>
      block.message === message && block.index === index && block.kind === kind && block.text === text)?.[0];

    // Either kind can arrive first and claim the shared fallback.
    let id = existing ?? fallback;
    if (!existing && (this.completed.has(id) || this.pending.has(id))) {
      id = `${message}:${kind}:${index}`;
      for (let n = 2; this.completed.has(id); n++) id = `${message}:${kind}:${n}:${index}`;
    }
    this.pending.delete(id);
    this.completed.set(id, { message, index, text, kind });
    if (key) this.finals.set(key, id);
    return id;
  }
}
