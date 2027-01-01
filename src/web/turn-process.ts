import type { Task, TimelineItem } from '../shared.ts';
import { workflowKind } from './tool-calls.ts';

// A finished turn reads as its answer. The steps that led there, and what the
// agent said between them, fold into one line; whatever the author still has
// to see or decided themselves stays in the thread.

// Items are named task:turn:item; a user message starts the next turn.
export const turnOf = (item: TimelineItem) => item.type === 'user' ? null : item.id.split(':')[1] || null;
export const toolState = (item: TimelineItem) => item.status === 'inProgress' ? 'running' : item.status === 'interrupted' ? 'stopped' : item.status && item.status !== 'completed' ? 'failed' : '';

// An answer replaces routine tool activity, but not a terminal error or stop.
export function answersReplaceTool(item: TimelineItem) {
  const state = toolState(item);
  return Boolean(item.meta?.answered) && state !== 'failed' && state !== 'stopped';
}

const steered = (item: TimelineItem) => item.meta?.intent === 'steer' || item.meta?.intent === 'promoted_queued_to_steer';
const stays = (item: TimelineItem) => toolState(item) === 'failed' || Boolean(item.meta?.answered || item.meta?.advisor) || item.type === 'demo-progress';

export interface TurnProcess {
  /** Identifies the group across renders. */
  key: string;
  turn: string;
  /** Index of the entry whose place the group takes. */
  at: number;
  /** What folds away, per entry index. The rest of those entries stays. */
  folded: Map<number, TimelineItem[]>;
  items: TimelineItem[];
}

/** The turn still being worked on, or that ended without finishing. */
export function openTurns(entries: readonly TimelineItem[][], task: Pick<Task, 'status' | 'turnId'>): Set<string> {
  const open = new Set<string>();
  for (const item of entries.flat()) if (item.status === 'inProgress') { const turn = turnOf(item); if (turn) open.add(turn); }
  const running = task.status === 'running' || task.status === 'waiting_input';
  if (running && task.turnId) open.add(task.turnId);
  // Nothing has followed the last turn: a stopped or failed one stays laid
  // out until the next run starts.
  const last = entries.findLast(entry => entry[0].type !== 'user' || !steered(entry[0]));
  const turn = last && turnOf(last[0]);
  if (turn && ((running && !task.turnId) || ['interrupted', 'failed', 'uncertain'].includes(task.status)
    || !running && entries.some(entry => entry.some(item => turnOf(item) === turn && item.status === 'interrupted')))) open.add(turn);
  return open;
}

// Failures stay visible even in an open turn. The dispatch card needs all
// workers to compute its status and separates its own failed rows.
export function apartFromFailures(entry: TimelineItem[]): TimelineItem[][] {
  if (entry.length < 2 || !entry.some(item => toolState(item) === 'failed') || entry.some(item => workflowKind(item) === 'workflow_route')) return [entry];
  const parts: TimelineItem[][] = [];
  let group: TimelineItem[] | null = null;
  for (const item of entry) {
    if (toolState(item) === 'failed') { parts.push([item]); group = null; }
    else if (group) group.push(item);
    else parts.push(group = [item]);
  }
  return parts;
}

// Keep the complete dispatch for the worker chips, but render a failed
// candidate only once, alongside the card with its own steps still attached.
export function dispatchRows(items: TimelineItem[], steps: Map<string, TimelineItem[]>) {
  const byId = new Map<string, TimelineItem>(), rowSteps = new Map<string, TimelineItem[]>();
  const failures: TimelineItem[] = [], details: TimelineItem[] = [];
  for (const item of items) (toolState(item) === 'failed' ? failures : details).push(item);
  const queue = [...items];
  for (const item of queue) {
    if (byId.has(item.id)) continue;
    byId.set(item.id, item);
    const children = steps.get(item.id);
    if (!children) continue;
    queue.push(...children);
    const nested = children.filter(child => {
      const kind = workflowKind(child);
      if (toolState(child) !== 'failed' || (kind !== 'workflow_racer' && kind !== 'workflow_judge')) return true;
      failures.push(child);
      return false;
    });
    if (nested.length) rowSteps.set(item.id, nested);
  }
  return { byId, failures, details, rowSteps };
}

/** Which entries of each finished turn fold together, keyed by entry index. */
export function turnProcesses(entries: readonly TimelineItem[][], open: ReadonlySet<string>): Map<number, TurnProcess> {
  const result = new Map<number, TurnProcess>();
  const lastReply = new Map<string, number>();
  entries.forEach(([item], index) => { const turn = turnOf(item); if (turn && item.type === 'assistant') lastReply.set(turn, index); });
  // A reply can arrive as several messages in a row.
  const isReply = (index: number, turn: string) => {
    for (let at = lastReply.get(turn) ?? -1; at >= index; at--) {
      if (entries[at][0].type !== 'assistant') return false;
      if (at === index) return true;
    }
    return false;
  };
  let group: TurnProcess | null = null;
  const close = () => {
    // One line already is as short as the group would be.
    if (group && group.folded.size > 1) for (const index of group.folded.keys()) result.set(index, group);
    group = null;
  };
  entries.forEach((entry, index) => {
    const turn = turnOf(entry[0]);
    if (!turn || open.has(turn)) { close(); return; }
    if (group?.turn !== turn) close();
    if (isReply(index, turn) || entry.some(item => workflowKind(item) === 'workflow_route')) return;
    const folded = entry.filter(item => !stays(item));
    if (!folded.length) return;
    group ??= { key: `${turn}:${folded[0].id}`, turn, at: index, folded: new Map(), items: [] };
    group.folded.set(index, folded);
    group.items.push(...folded);
  });
  close();
  return result;
}
