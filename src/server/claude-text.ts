// Claude emits partial assistant envelopes whose content array can contain
// just one block. Its array index is not the original streaming block index
// (thinking and tool blocks also occupy indexes in the stream).
export class ClaudeText {
  current = '';
  private blocks = new Map<string, { message: string; text: string }>();
  private completed = new Set<string>();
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
    const block = this.blocks.get(id) || { message: this.current, text: '' };
    block.text += text; this.blocks.set(id, block);
    return id;
  }

  // A synthetic error may replace partial text instead of completing it
  // verbatim. Earlier completed replies can share the same message ID.
  *pendingIds(message: string) {
    for (const [id, block] of this.blocks) if (block.message === message && !this.completed.has(id)) yield id;
  }

  complete(message: string, index: number, text: string, envelope?: string, diagnostic = false) {
    const slot = `${message}:${index}`;
    const fallback = envelope ? `${message}:${envelope}:${index}` : slot;
    const key = envelope && `${diagnostic ? 'error' : 'reply'}:${fallback}`;
    if (key && this.finals.has(key)) return this.finals.get(key)!;
    const matches = [...this.blocks].filter(([, block]) => block.message === message && block.text === text);
    // A diagnostic can repeat a reply verbatim or reuse its envelope index.
    const match = matches.find(([id]) => !this.completed.has(id))
      ?? (diagnostic ? undefined : matches.find(([id]) => id === slot) ?? matches[0]);
    // A final can replace partial text. Never fall back to the completed
    // reply when a new stream already owns this slot.
    const stream = this.streamId(message, index);
    let id = match?.[0] ?? (stream !== slot && this.blocks.has(stream) ? stream : fallback);
    if (diagnostic && this.completed.has(id)) {
      id = `${message}:error:${index}`;
      for (let n = 2; this.completed.has(id); n++) id = `${message}:error:${n}:${index}`;
    }
    // A final without deltas owns its fallback slot just like a streamed reply.
    this.completed.add(id);
    if (key) this.finals.set(key, id);
    return id;
  }
}
