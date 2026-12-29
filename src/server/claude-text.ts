// Claude emits partial assistant envelopes whose content array can contain
// just one block. Its array index is not the original streaming block index
// (thinking and tool blocks also occupy indexes in the stream).
export class ClaudeText {
  current = '';
  private blocks = new Map<string, { message: string; text: string; completed: boolean }>();
  private finals = new Map<string, string>();

  delta(index: number, text: string) {
    const id = `${this.current}:${index}`;
    const block = this.blocks.get(id) || { message: this.current, text: '', completed: false };
    block.text += text; this.blocks.set(id, block);
    return id;
  }

  // A synthetic error may replace partial text instead of completing it
  // verbatim. Earlier completed replies can share the same message ID.
  *pendingIds(message: string) {
    for (const [id, block] of this.blocks) if (block.message === message && !block.completed) yield id;
  }

  complete(message: string, index: number, text: string, envelope?: string, diagnostic = false) {
    const key = envelope ? `${envelope}:${index}` : undefined;
    if (key && this.finals.has(key)) return this.finals.get(key)!;
    const slot = `${message}:${index}`;
    const matches = [...this.blocks].filter(([, block]) => block.message === message && block.text === text);
    // A diagnostic can repeat a reply verbatim or reuse its envelope index.
    const match = matches.find(([, block]) => !block.completed)
      ?? (diagnostic ? undefined : matches.find(([id]) => id === slot) ?? matches[0]);
    const fallback = envelope || (diagnostic && this.blocks.get(slot)?.completed ? 'error' : undefined);
    const id = match?.[0] || (fallback ? `${message}:${fallback}:${index}` : slot);
    if (match) match[1].completed = true;
    if (key) this.finals.set(key, id);
    return id;
  }
}
