// Shared by Chat and PDF. Completion comes from server state, so a successful
// request never prevents retrying a later review or confirming a merge.
type State = { busy: boolean; error: string };
export class TaskApplyState {
  private state: State = { busy: false, error: '' };
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.state;
  private update(value: Partial<State>) { this.state = { ...this.state, ...value }; for (const listener of this.listeners) listener(); }
  async apply(send: () => Promise<unknown>) {
    if (this.state.busy) return;
    this.update({ busy: true, error: '' });
    try { await send(); }
    catch (error) { this.update({ error: error instanceof Error ? error.message : String(error) }); }
    finally { this.update({ busy: false }); }
  }
}
