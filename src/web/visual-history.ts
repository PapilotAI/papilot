import type { VisualBlock } from './visual-latex.ts';

// Native undo does not cover DOM edits made by the table, figure or format
// tools. Store just the changed blocks per transaction. Never snapshot the PDF.
type BlockChange = { position: number; html: string };
type Change = { before: BlockChange[]; after: BlockChange[]; columns: boolean; bytes: number };
type Block = { id: string; html: string };

function elements(host: HTMLElement) {
  return Array.from(host.querySelectorAll<HTMLElement>(':scope > .ve-block'));
}

export class VisualHistory {
  private current: Block[] = [];
  private undo: Change[] = [];
  private redo: Change[] = [];
  private bytes = 0;
  private columns = false;

  private readonly html = new WeakMap<Element, string>();
  private readonly sources = new WeakMap<Element, { base: VisualBlock; block: VisualBlock }>();
  private observer?: MutationObserver;
  private readonly root: HTMLElement;

  constructor(host: HTMLElement) {
    this.root = host;
    if (typeof MutationObserver !== 'undefined') {
      this.observer = new MutationObserver(records => this.invalidate(records));
      this.observer.observe(host, { subtree: true, attributes: true, characterData: true, childList: true });
    }
    this.current = this.snapshot(host);
    this.columns = host.dataset.twoColumn === 'true';
  }

  disconnect() {
    this.observer?.disconnect();
    this.observer = undefined;
  }

  private forget(block: Element) {
    this.html.delete(block);
    this.sources.delete(block);
  }

  private invalidate(records: MutationRecord[]) {
    for (const { target, addedNodes } of records) {
      if (target === this.root) {
        // A block can be edited while detached and then reinserted.
        for (const node of addedNodes) if (node instanceof Element) this.forget(node);
        continue;
      }
      let node: Node | null = target;
      while (node && node.parentNode !== this.root) node = node.parentNode;
      if (node instanceof Element) this.forget(node);
    }
  }

  private flush(host: HTMLElement) {
    // Input handlers can record synchronously before observer delivery.
    if (host !== this.root || !this.observer) return false;
    this.invalidate(this.observer.takeRecords());
    return true;
  }

  // Live source preview and undo use the same DOM invalidation boundary.
  // No LaTeX data is retained in the undo or redo stacks.
  previewSources(host: HTMLElement) {
    return this.flush(host) ? this.sources : undefined;
  }

  private snapshot(host: HTMLElement) {
    const cache = this.flush(host) ? this.html : undefined;
    return elements(host).map(block => {
      const id = block.dataset.blockId!;
      let html = cache?.get(block);
      if (html === undefined) {
        html = block.outerHTML;
        cache?.set(block, html);
      }
      return { id, html };
    });
  }

  record(host: HTMLElement) {
    const next = this.snapshot(host);
    const columns = host.dataset.twoColumn === 'true';
    const oldIds = new Set(this.current.map(block => block.id));
    const newIds = new Set(next.map(block => block.id));
    const common = this.current.filter(block => newIds.has(block.id));
    const moved = new Set<string>();
    next.filter(block => oldIds.has(block.id)).forEach((block, i) => {
      if (common[i].id !== block.id) moved.add(block.id);
    });
    const changes = (a: Block[], b: Block[]) => {
      const other = new Map(b.map(block => [block.id, block.html]));
      return a.flatMap(({ id, html }, position) => !moved.has(id) && other.get(id) === html ? [] : [{ position, html }]);
    };
    const before = changes(this.current, next), after = changes(next, this.current);
    if (!before.length && !after.length && columns === this.columns) return;
    const bytes = [...before, ...after].reduce((sum, item) => sum + item.html.length * 2, 0);
    this.undo.push({ before, after, columns: columns !== this.columns, bytes });
    this.bytes += bytes;
    while (this.undo.length > 1 && this.bytes > 16 * 1024 * 1024) this.bytes -= this.undo.shift()!.bytes;
    this.redo = [];
    this.current = next;
    this.columns = columns;
  }

  step(host: HTMLElement, forward: boolean) {
    const change = (forward ? this.redo : this.undo).pop();
    if (!change) return false;
    const remove = forward ? change.before : change.after;
    const insert = forward ? change.after : change.before;
    const blocks = elements(host);
    for (const { position } of [...remove].reverse()) blocks.splice(position, 1)[0]?.remove();
    for (const { position, html } of insert) {
      const holder = document.createElement('template');
      holder.innerHTML = html;
      const block = holder.content.firstElementChild as HTMLElement;
      block.classList.remove('ve-projected', 've-dragging', 've-live-ink');
      delete block.dataset.typing;
      host.insertBefore(block, blocks[position] || host.querySelector('.ve-pdf-page'));
      blocks.splice(position, 0, block);
    }
    if (change.columns) this.columns = !this.columns;
    host.dataset.twoColumn = String(this.columns);
    this.current = this.snapshot(host);
    this.bytes += forward ? change.bytes : -change.bytes;
    (forward ? this.undo : this.redo).push(change);
    return true;
  }
}
