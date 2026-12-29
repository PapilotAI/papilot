// Claude emits partial assistant envelopes whose content array can contain
// just one block. Its array index is not the original streaming block index
// (thinking and tool blocks also occupy indexes in the stream).
type Repeat = { id: string; text: string };
type Reply = { message: string; index: number; text: string; kind: 'reply' | 'error'; group: symbol; terminal?: boolean };
type Stream = {
  message: string; index: number; text: string; visible: boolean; stopped?: boolean;
  extension?: { prefix: string; offset: number };
  repeat?: Repeat; candidate?: { index: number; text: string; group: symbol; duplicate?: boolean };
};

export class ClaudeText {
  current = '';
  private pending = new Map<string, Stream>();
  private unpublished = new Set<string>();
  private completed = new Map<string, Reply | { kind: 'retired' }>();
  private finals = new Map<string, { id: string; streamIndex?: number }>();
  private stoppedRepeat?: Repeat & { index: number };
  private diagnosticEnvelopes = new Set<string>();

  constructor(private discard?: (id: string) => void) {}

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

  // Without a stop event an exact replay and a second identical reply
  // look alike. Keep the stream open until a new block or turn end confirms
  // the repeat, so a longer final can still claim the original stream ID.
  private settleRepeat(id: string) {
    const block = this.pending.get(id);
    if (!block?.candidate) return;
    const { message, candidate } = block;
    this.pending.delete(id);
    if (candidate.duplicate) {
      this.completed.set(id, { kind: 'retired' });
      this.discard?.(id);
      return;
    }
    this.completed.set(id, { message, ...candidate, kind: 'reply' });
    this.unpublished.add(id);
    return { id, text: block.text, index: candidate.index };
  }

  settleRepeats() {
    this.stoppedRepeat = undefined;
    for (const id of this.pending.keys()) this.settleRepeat(id);
  }

  startMessage(message: string) {
    this.settleRepeats();
    this.current = message;
  }

  blockBoundary(index: number, stopped: boolean) {
    const id = this.streamId(this.current, index);
    const repeat = this.settleRepeat(id);
    // A longer compact final can still correct the just-stopped block.
    this.stoppedRepeat = stopped ? repeat : undefined;
    const block = this.pending.get(id);
    if (block) block.stopped = stopped;
  }

  delta(index: number, text: string) {
    this.stoppedRepeat = undefined;
    let id = this.streamId(this.current, index);
    const open = this.pending.get(id);
    // More text disambiguates a short prefix from a replay. Exact matches
    // can also start a new implicit block, handled by repeat below.
    if (open?.candidate && (open.candidate.duplicate || open.text.trim() !== open.candidate.text.trim())) {
      // The replay may supply punctuation omitted by the stream. Keep
      // both possible prefixes for matching the eventual compact final.
      open.extension = { prefix: open.candidate.text, offset: open.text.length };
      open.candidate = undefined;
    }
    const repeat = this.settleRepeat(id);
    if (repeat) id = this.streamId(this.current, index);
    const block = this.pending.get(id) || { message: this.current, index, text: '', visible: false, repeat };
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
    for (const [id, { text }] of this.pending) {
      this.pending.delete(id);
      // Reserve the ID without treating partial text as a replayable final.
      this.completed.set(id, { kind: 'retired' });
      yield { id, text };
    }
  }

  *takeReplies() {
    for (const id of this.unpublished) {
      this.unpublished.delete(id);
      const block = this.completed.get(id);
      if (block && block.kind !== 'retired') yield { id, text: block.text, diagnostic: block.kind === 'error' || block.terminal };
    }
  }

  *terminalReplies(errors: string[]) {
    // SDK finals can split one diagnostic into multiple text blocks or
    // compact envelopes. Preserve envelope boundaries when a message ID
    // is reused for an independent reply.
    const normalize = (text: string) => text.trim().replace(/\s+/g, ' ');
    const diagnostics = new Set(errors.map(normalize));
    const groups = new Map<symbol | string, Reply[]>();
    for (const block of this.completed.values()) {
      if (block.kind !== 'reply') continue;
      for (const key of [block.group, block.message]) {
        const parts = groups.get(key) ?? [];
        parts.push(block);
        groups.set(key, parts);
      }
    }
    const matches = (text: string) => diagnostics.has(normalize(text));
    const terminal = new Set<Reply>();
    for (const [key, parts] of groups) {
      const texts = parts.map(part => part.text);
      if ((typeof key === 'symbol' && texts.some(matches)) ||
          matches(texts.join('')) || matches(texts.join(' '))) {
        for (const part of parts) terminal.add(part);
      }
    }
    for (const [id, block] of this.completed) {
      if (block.kind === 'reply' && !block.terminal && terminal.has(block)) {
        block.terminal = true;
        yield id;
      }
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
      const extension = block.extension && (block.extension.prefix + block.text.slice(block.extension.offset)).trim();
      const prefix = continues ? combined : extension && final.startsWith(extension) ? extension : block.text.trim();
      if (!prefix || !final.startsWith(prefix)) continue;
      if (!match || prefix.length > match.prefix.length || (prefix.length === match.prefix.length && id === stream)) {
        match = { id, prefix, continuation: continues ? block.repeat?.id : undefined };
      }
    }
    return match;
  }

  complete(message: string, index: number, text: string, envelope?: string, diagnostic = false, group = Symbol()) {
    const kind = diagnostic ? 'error' : 'reply';
    const fallback = envelope ? `${message}:${envelope}:${index}` : `${message}:${index}`;
    const key = envelope && `${kind}:${envelope}:${index}`;
    const previous = key && this.finals.get(key);
    if (previous) {
      // Replay the stored block, including any terminal error classification.
      // Never write the incoming text directly over a redacted row.
      this.unpublished.add(previous.id);
      // Compact finals can use a different index from the original delta.
      // Only the original slot can contain a duplicate of this UUID. Keep
      // an open prefix available for a real retry until the block ends.
      if (previous.streamIndex !== undefined) {
        const id = this.streamId(message, previous.streamIndex);
        const block = this.pending.get(id);
        if (block?.visible && text.trim().startsWith(block.text.trim())) {
          block.candidate = { index, text, group, duplicate: true };
          if (block.stopped) this.settleRepeat(id);
        }
      }
      return { id: previous.id, replayed: true };
    }

    const stream = this.streamId(message, index);
    const match = this.matchingStream(message, stream, text, diagnostic);
    const sameIndex = this.pending.has(stream) ? stream : undefined;
    // A new reply can share the opening words of a UUID-less replay.
    // After block_stop even a short prefix can claim its own final.
    // Diagnostics can replace partial text without a stop.
    const existing = !envelope && [...this.completed].findLast(([, block]) =>
      block.kind === kind && block.message === message && block.index === index && block.text === text);
    if (existing) {
      const block = match && this.pending.get(match.id);
      if (!block || (!diagnostic && !block.stopped)) {
        if (block) block.candidate = { index, text, group };
        return { id: existing[0], replayed: true };
      }
    }

    // Either kind can arrive first and claim the shared fallback.
    const active = match?.id ?? sameIndex;
    const streamIndex = active ? this.pending.get(active)?.index : undefined;
    const stopped = this.stoppedRepeat;
    this.stoppedRepeat = undefined;
    const correction = !active && !diagnostic && stopped?.index === index && this.current === message && text.trim().startsWith(stopped.text.trim())
      ? stopped.id : undefined;
    let id = match?.continuation ?? active ?? correction ?? fallback;
    if (!active && !correction && (this.completed.has(id) || this.pending.has(id))) {
      id = `${message}:${kind}:${index}`;
      for (let n = 2; this.completed.has(id) || this.pending.has(id); n++) id = `${message}:${kind}:${n}:${index}`;
    }
    if (active) this.pending.delete(active);
    const previousBlock = this.completed.get(id);
    if (previousBlock?.kind !== 'reply' || !previousBlock.terminal) {
      this.completed.set(id, { message, index, text, kind, group });
      this.unpublished.add(id);
    }
    if (key) this.finals.set(key, { id, streamIndex });
    return { id, replayed: false };
  }
}
