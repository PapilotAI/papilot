import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PRESET_QUICK_NOTES, QUICK_NOTE_LIMIT, validateQuickNotes, type ConnectSettingsSyncScopes, type ConnectSettingsSyncState, type QuickNote } from '../../shared.ts';
import type { ActivityEventKind, ActivityEventRow } from '../activity.ts';
import type { Store } from '../store.ts';
import type { Memory } from '../memory.ts';
import { CHATGPT_PRO_ENABLED } from '../manual-agent.ts';
import { SkillLibrary } from '../skill-library.ts';
import { parseSkill, SKILL_NAME } from '../skills.ts';

export const SYNCED_CLIENT_PREFERENCE_KEYS = [
  'papilot:language',
  'papilot:theme',
  'papilot:appearance',
  'papilot:editor-font-size',
  'papilot:notifications',
  'papilot:review:references',
  'papilot:advanced-git',
  'papilot:commit-message-language',
  'papilot:commit-message-agent',
  'papilot:conflict-resolution-agent',
  'papilot:note-sort',
  'papilot:agent',
] as const;

export const SYNCED_CLIENT_SHORTCUT_KEYS = [
  'papilot:review:shortcuts',
  'papilot:review:shortcut-bindings',
] as const;

export const SYNCED_SERVER_PREFERENCE_KEYS = [
  'indirect-changes',
  'note-alternatives',
  'note-alternative-range',
  'memory-learning',
  'memory-language',
  'quick-model',
  'agents-off',
  'hidden-models',
  'collaboration',
  'collaboration-settings',
  CHATGPT_PRO_ENABLED,
  'chatgpt-pro-auto-sync-github',
  'chatgpt-pro-executor',
] as const;

const CLIENT_PREFERENCE_SET = new Set<string>(SYNCED_CLIENT_PREFERENCE_KEYS);
const CLIENT_SHORTCUT_SET = new Set<string>(SYNCED_CLIENT_SHORTCUT_KEYS);
const SERVER_PREFERENCE_SET = new Set<string>(SYNCED_SERVER_PREFERENCE_KEYS);

const MAX_CLIENT_VALUE_BYTES = 32 * 1024;
const MAX_MEMORY_BYTES = 128 * 1024;
const MAX_SKILL_COUNT = 64;
const MAX_SKILLS_TOTAL_BYTES = 256 * 1024;
const ACTIVITY_SYNC_BATCH_SIZE = 500;

const VALID_ACTIVITY_KINDS = new Set<ActivityEventKind>([
  'task_started',
  'agent_turn',
  'token_usage',
  'review_decision',
  'annotation_created',
  'annotations_sent',
  'task_delivered',
  'git_commit',
]);

interface RelayActivityEventWire {
  seq: number;
  key: string;
  at: number;
  kind: string;
  projectId: string | null;
  projectName: string | null;
  taskId: string | null;
  agent: string | null;
  model: string | null;
  undoneAt: number | null;
  data: Record<string, unknown>;
  sourceDevice: string | null;
  updatedAt: string;
}

interface RelayActivityPullResponse {
  events: RelayActivityEventWire[];
  nextSeq: number;
  hasMore: boolean;
  totalCount: number;
}

export interface CloudSettingsSyncPayload {
  schemaVersion: 1;
  preferences?: {
    client: Record<string, string | null>;
    server: Record<string, unknown>;
  };
  shortcuts?: {
    client: Record<string, string | null>;
  };
  quickNotes?: unknown;
  memory?: string;
  skills?: Record<string, string>;
}

type SnapshotScopeKey = 'preferences' | 'shortcuts' | 'quickNotes' | 'memory' | 'skills';

const SNAPSHOT_SCOPE_KEYS: readonly SnapshotScopeKey[] = [
  'preferences',
  'shortcuts',
  'quickNotes',
  'memory',
  'skills',
];

interface PendingSkillRemoval {
  id: string;
  contentHash: string;
  kind: 'remove' | 'overwrite' | 'ambiguous';
}

interface PendingMemoryCommit {
  targetText: string;
  localHash: string;
  provenance: 'cloud-accepted' | 'local-merge' | 'ambiguous';
  baselineText?: string;
  remoteContribution?: string;
  positionalBaseText?: string;
  positionalRemoteText?: string;
  replacedSharedBaseline?: boolean;
  reconciled?: RecoveredMemoryReconcile;
  clearGeneration?: number;
  accountId?: string;
}

function skillContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function trimBlankOuterLines(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === '') start++;
  while (end > start && lines[end - 1]!.trim() === '') end--;
  return lines.slice(start, end);
}

function trimBlankOuterText(text: string): string {
  if (!text.trim()) return '';
  return trimBlankOuterLines(splitMemoryLines(text)).join('\n');
}

function findMemoryBlockMatch(haystack: string, needle: string): { prefix: string; suffix: string } | null {
  const trimmed = trimBlankOuterText(needle);
  if (!trimmed) return null;
  let from = 0;
  while (from <= haystack.length - trimmed.length) {
    const idx = haystack.indexOf(trimmed, from);
    if (idx < 0) return null;
    const end = idx + trimmed.length;
    const leftOk = idx === 0 || haystack[idx - 1] === '\n' || (idx === 1 && haystack[0] === '\uFEFF');
    const rightOk = end === haystack.length || haystack[end] === '\n' || haystack[end] === '\r';
    if (leftOk && rightOk) {
      return {
        prefix: trimBlankOuterText(haystack.slice(0, idx)),
        suffix: trimBlankOuterText(haystack.slice(end)),
      };
    }
    from = idx + 1;
  }
  return null;
}

function containsMemoryBlock(haystack: string, needle: string): boolean {
  const trimmed = trimBlankOuterText(needle);
  if (!trimmed) return true;
  return findMemoryBlockMatch(haystack, trimmed) !== null;
}

/**
 * Combines an extracted peer memory block with a local memory block while checking
 * structural unit-level containment in both directions so lines inside fenced code blocks
 * never match ordinary rules and leading indentation is preserved.
 */
function combineRemoteAndLocalMemory(
  remoteText: string,
  localText: string,
): { combined: string; independentRemote: string } {
  const remoteTrim = remoteText.trim();
  const localTrim = localText.trim();
  if (!remoteTrim) return { combined: localText, independentRemote: '' };
  if (!localTrim) return { combined: remoteText, independentRemote: remoteText };
  const localLines = splitMemoryLines(localText);
  const remoteLines = splitMemoryLines(remoteText);
  const localUnits = tokenizeMemoryDocument(localLines);
  const remoteUnits = tokenizeMemoryDocument(remoteLines);
  if (findContiguousUnitSpan(localUnits, remoteUnits)) {
    return { combined: localText, independentRemote: '' };
  }
  const remoteSpan = findContiguousUnitSpan(remoteUnits, localUnits);
  if (remoteSpan) {
    const prefix = trimBlankOuterLines(remoteLines.slice(0, remoteUnits[remoteSpan.start]!.startIdx)).join('\n');
    const suffix = trimBlankOuterLines(remoteLines.slice(remoteUnits[remoteSpan.end]!.endIdx + 1)).join('\n');
    const independentRemote = [prefix, suffix].filter(Boolean).join('\n\n');
    return { combined: remoteText, independentRemote };
  }
  return {
    combined: `${remoteText.trimEnd()}\n\n${localText.replace(/^(?:[ \t]*\r?\n)+/, '')}`,
    independentRemote: remoteText,
  };
}

/**
 * Reconciles a recovery memory snapshot (`reconciled` metadata recorded when
 * `reconcileLocalEditWithRemote()` wrote tentative peer text onto disk) against the
 * current disk text (`localText`) and latest cloud text (`remoteText`):
 * - Strips unchanged tentatively-installed peer text from `localText` before re-merging
 *   with the latest cloud state so peer removals, clears, and replacements never resurrect
 *   deleted peer text even if the user edited disk meanwhile.
 * - Deduplicates overlapping blocks in both directions (e.g. `NEW|MINE` vs `MINE` and
 *   `OLD|EXTRA|PEER` vs `PEER|MINE`).
 */
interface MemoryDocUnit {
  key: string;
  contextBefore: string;
  contextAfter: string;
  headingStackAfter: readonly string[];
  isHeading: boolean;
  isStandardHeader: boolean;
  isFence: boolean;
  lines: string[];
  startIdx: number;
  endIdx: number;
}

function splitMemoryLines(text: string): string[] {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
}

function serializeUnitKey(
  headingStack: readonly string[],
  kind: 'heading' | 'fence' | 'line',
  body: string,
): string {
  return JSON.stringify([headingStack, kind, body]);
}

function tokenizeMemoryDocument(
  lines: string[],
  initialHeadingStack: Array<{ level: number; text: string }> = [],
): MemoryDocUnit[] {
  const units: MemoryDocUnit[] = [];
  const headingStack = initialHeadingStack.map(h => ({ ...h }));
  const stackTexts = () => headingStack.map(h => h.text);
  const stackContext = () => JSON.stringify(stackTexts());
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    if (raw.trim() === '') {
      i++;
      continue;
    }
    const backtickFence = /^( {0,3})(`{3,})[^`]*$/.exec(raw);
    const tildeFence = !backtickFence ? /^( {0,3})(~{3,})/.exec(raw) : null;
    const fenceTokens = backtickFence ? backtickFence[2]! : tildeFence ? tildeFence[2]! : null;
    if (fenceTokens) {
      const fenceChar = fenceTokens[0]!;
      const fenceLen = fenceTokens.length;
      const startIdx = i;
      const blockLines: string[] = [raw];
      const ctx = stackContext();
      const ctxList = stackTexts();
      i++;
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      while (i < lines.length) {
        const line = lines[i]!;
        blockLines.push(line);
        i++;
        if (closeRe.test(line)) break;
      }
      units.push({
        key: serializeUnitKey(ctxList, 'fence', blockLines.map(l => l.trimEnd()).join('\n')),
        contextBefore: ctx,
        contextAfter: ctx,
        headingStackAfter: ctxList,
        isHeading: false,
        isStandardHeader: false,
        isFence: true,
        lines: blockLines,
        startIdx,
        endIdx: i - 1,
      });
      continue;
    }
    // CommonMark ATX heading: optional closing `#` sequence must be preceded by horizontal whitespace,
    // so headings like `## C#` stay distinct from `## C`.
    const headingMatch = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(raw);
    if (headingMatch) {
      const contextBefore = stackContext();
      const level = headingMatch[1]!.length;
      const titleText = headingMatch[2]!.trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text: `${'#'.repeat(level)} ${titleText}` });
      const ctxList = stackTexts();
      const contextAfter = stackContext();
      const isStandardHeader = level === 1 && titleText === 'Papilot memory' && headingStack.length === 1;
      units.push({
        key: serializeUnitKey(ctxList, 'heading', ''),
        contextBefore,
        contextAfter,
        headingStackAfter: ctxList,
        isHeading: true,
        isStandardHeader,
        isFence: false,
        lines: [raw],
        startIdx: i,
        endIdx: i,
      });
      i++;
      continue;
    }
    const ctxList = stackTexts();
    const ctx = stackContext();
    units.push({
      key: serializeUnitKey(ctxList, 'line', raw.trimEnd()),
      contextBefore: ctx,
      contextAfter: ctx,
      headingStackAfter: ctxList,
      isHeading: false,
      isStandardHeader: false,
      isFence: false,
      lines: [raw],
      startIdx: i,
      endIdx: i,
    });
    i++;
  }
  return units;
}

function matchOrderedUnitIndices(
  units: readonly MemoryDocUnit[],
  targetUnits: readonly MemoryDocUnit[],
): number[] | null {
  const indices: number[] = [];
  let cursor = 0;
  for (const target of targetUnits) {
    let found = -1;
    for (let i = cursor; i < units.length; i++) {
      const candidate = units[i]!;
      if (candidate.key === target.key || (target.isStandardHeader && candidate.isStandardHeader)) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    indices.push(found);
    cursor = found + 1;
  }
  return indices;
}

function hasOrderedBaseline(text: string, base: string): boolean {
  if (!base) return true;
  const baseUnits = tokenizeMemoryDocument(splitMemoryLines(base));
  if (baseUnits.length === 0) return true;
  const textUnits = tokenizeMemoryDocument(splitMemoryLines(text));
  return matchOrderedUnitIndices(textUnits, baseUnits) !== null;
}

function extractPeerAdditionsFromBaseline(base: string, remote: string): string {
  if (!remote) return '';
  if (!base) return remote;
  const baseUnits = tokenizeMemoryDocument(splitMemoryLines(base));
  if (baseUnits.length === 0) return remote;
  const remoteLines = splitMemoryLines(remote);
  const remoteUnits = tokenizeMemoryDocument(remoteLines);
  const remotePos = matchOrderedUnitIndices(remoteUnits, baseUnits);
  if (!remotePos) {
    const baseMatch = findMemoryBlockMatch(remote, base);
    return baseMatch ? [baseMatch.prefix, baseMatch.suffix].filter(Boolean).join('\n\n') : remote;
  }
  const blocks: string[] = [];
  for (let slot = 0; slot <= baseUnits.length; slot++) {
    const start = slot === 0 ? 0 : remoteUnits[remotePos[slot - 1]!]!.endIdx + 1;
    const end = slot === baseUnits.length ? remoteLines.length : remoteUnits[remotePos[slot]!]!.startIdx;
    // Trim ONLY blank outer lines so meaningful leading indentation on peer lines is preserved.
    const trimmedLines = trimBlankOuterLines(remoteLines.slice(start, end));
    if (trimmedLines.length > 0) blocks.push(trimmedLines.join('\n'));
  }
  return blocks.join('\n\n');
}

function countUnitKeys(units: readonly MemoryDocUnit[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const u of units) {
    counts.set(u.key, (counts.get(u.key) ?? 0) + 1);
  }
  return counts;
}

function isSerializedUnitKey(entry: string): boolean {
  if (!entry.startsWith('[')) return false;
  try {
    const parsed = JSON.parse(entry) as unknown;
    return (
      Array.isArray(parsed)
      && parsed.length === 3
      && Array.isArray(parsed[0])
      && parsed[0].every((h: unknown) => typeof h === 'string')
      && (parsed[1] === 'heading' || parsed[1] === 'fence' || parsed[1] === 'line')
      && typeof parsed[2] === 'string'
    );
  } catch {
    return false;
  }
}

function normalizeDismissedUnitKeys(entries: readonly string[] | undefined): string[] {
  if (!entries || entries.length === 0) return [];
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.trim()) continue;
    if (isSerializedUnitKey(entry)) {
      out.push(entry);
    } else {
      for (const u of tokenizeMemoryDocument(splitMemoryLines(entry))) {
        out.push(u.key);
      }
    }
  }
  return out;
}

function stripUnitOccurrencesFromText(
  text: string,
  countsToStrip: ReadonlyMap<string, number>,
): string {
  if (!text || countsToStrip.size === 0) return text;
  const lines = splitMemoryLines(text);
  const units = tokenizeMemoryDocument(lines);
  if (units.length === 0) return text;
  const remaining = new Map(countsToStrip);
  const surviving: MemoryDocUnit[] = [];
  for (const u of units) {
    const count = remaining.get(u.key) ?? 0;
    if (count > 0) {
      remaining.set(u.key, count - 1);
    } else {
      surviving.push(u);
    }
  }
  if (surviving.length === units.length) return text;
  if (surviving.length === 0) return '';
  const out: string[] = [];
  for (let i = 0; i < surviving.length; i++) {
    const u = surviving[i]!;
    if (i > 0) {
      const prev = surviving[i - 1]!;
      const hadBlankBetween = lines.slice(prev.endIdx + 1, u.startIdx).some(l => l.trim() === '');
      if (hadBlankBetween) out.push('');
    }
    out.push(...u.lines);
  }
  return out.join('\n') + (text.endsWith('\n') ? '\n' : '');
}

function findExactLineSliceMatch(
  haystackLines: readonly string[],
  needleLines: readonly string[],
  preferEnd = false,
): number {
  if (needleLines.length === 0 || needleLines.length > haystackLines.length) return -1;
  const matches = (start: number): boolean => {
    for (let j = 0; j < needleLines.length; j++) {
      if (haystackLines[start + j]!.trimEnd() !== needleLines[j]!.trimEnd()) return false;
    }
    return true;
  };
  if (preferEnd) {
    for (let i = haystackLines.length - needleLines.length; i >= 0; i--) {
      if (matches(i)) return i;
    }
    return -1;
  }
  for (let i = 0; i <= haystackLines.length - needleLines.length; i++) {
    if (matches(i)) return i;
  }
  return -1;
}

/**
 * Partitions `reconciled.reconciledText`'s tokenized units into those owned by the tentatively
 * installed peer block (`peerCounts`) and the full document counts (`recCounts`).
 * Matches the peer block by exact complete-line boundaries (never mid-line substring search)
 * so prepending a Markdown heading never shifts local lines into peer ownership and substrings
 * like `PEER` inside `MINEPEER` never match local lines.
 */
function partitionReconciledPeerUnits(reconciled: RecoveredMemoryReconcile): {
  recCounts: Map<string, number>;
  peerCounts: Map<string, number>;
} {
  const recLines = splitMemoryLines(reconciled.reconciledText);
  const recUnits = tokenizeMemoryDocument(recLines);
  const recCounts = countUnitKeys(recUnits);
  const peerCounts = new Map<string, number>();
  if (!reconciled.installedRemote) {
    return { recCounts, peerCounts };
  }
  const installedLines = trimBlankOuterLines(splitMemoryLines(reconciled.installedRemote));
  const localBeforeLines = trimBlankOuterLines(splitMemoryLines(reconciled.localBeforeReconcile));
  // If `reconciledText` starts with `localBeforeReconcile` (e.g. `MINEPEER\n\nPEER`), prefer
  // matching `installedRemote` at the end so an identical line in `localBeforeReconcile` stays local.
  const localAtStart =
    localBeforeLines.length > 0
    && findExactLineSliceMatch(recLines, localBeforeLines, false) === 0;
  const startLine = findExactLineSliceMatch(recLines, installedLines, localAtStart);
  if (startLine >= 0) {
    const endLine = startLine + installedLines.length - 1;
    for (const u of recUnits) {
      if (u.startIdx >= startLine && u.endIdx <= endLine) {
        peerCounts.set(u.key, (peerCounts.get(u.key) ?? 0) + 1);
      }
    }
    if (peerCounts.size > 0) {
      return { recCounts, peerCounts };
    }
  }
  // Fallback when `installedRemote` is not a single contiguous block (e.g. positional merge).
  const installedUnits = tokenizeMemoryDocument(splitMemoryLines(reconciled.installedRemote));
  if (reconciled.localBeforeReconcile) {
    const localUnits = tokenizeMemoryDocument(splitMemoryLines(reconciled.localBeforeReconcile));
    const pairs = computeLineLcsPairs(localUnits.map(u => u.key), recUnits.map(u => u.key));
    const localMatchedIdx = new Set(pairs.map(p => p.r));
    const remainingInstalled = countUnitKeys(installedUnits);
    for (let idx = 0; idx < recUnits.length; idx++) {
      if (localMatchedIdx.has(idx)) continue;
      const key = recUnits[idx]!.key;
      const want = remainingInstalled.get(key) ?? 0;
      if (want > 0) {
        remainingInstalled.set(key, want - 1);
        peerCounts.set(key, (peerCounts.get(key) ?? 0) + 1);
      }
    }
    if (peerCounts.size > 0) {
      return { recCounts, peerCounts };
    }
  }
  for (const u of installedUnits) {
    const recCount = recCounts.get(u.key) ?? 0;
    const cur = peerCounts.get(u.key) ?? 0;
    if (cur < recCount) {
      peerCounts.set(u.key, cur + 1);
    }
  }
  return { recCounts, peerCounts };
}

/**
 * Projects previously accepted local unit additions (`targetText` minus `origRemoteText`)
 * onto `currentRemoteText` using LCS positional alignment, stripping ONLY the exact
 * occurrence positions added by local while keeping earlier/later baseline occurrences intact.
 */
function stripAcceptedLocalUnitsPositional(
  targetText: string,
  origRemoteText: string,
  currentRemoteText: string,
): string {
  if (!currentRemoteText || !targetText || !origRemoteText) return currentRemoteText;
  const targetUnits = tokenizeMemoryDocument(splitMemoryLines(targetText));
  const origRemoteUnits = tokenizeMemoryDocument(splitMemoryLines(origRemoteText));
  const curLines = splitMemoryLines(currentRemoteText);
  const curUnits = tokenizeMemoryDocument(curLines);
  if (targetUnits.length === 0 || curUnits.length === 0) return currentRemoteText;

  const origToTarget = computeLineLcsPairs(origRemoteUnits.map(u => u.key), targetUnits.map(u => u.key));
  const origMatchedInTarget = new Set(origToTarget.map(p => p.r));
  const acceptedLocalTargetIndices = new Set<number>();
  for (let i = 0; i < targetUnits.length; i++) {
    if (!origMatchedInTarget.has(i)) acceptedLocalTargetIndices.add(i);
  }
  if (acceptedLocalTargetIndices.size === 0) return currentRemoteText;

  const targetToCur = computeLineLcsPairs(targetUnits.map(u => u.key), curUnits.map(u => u.key));
  const stripCurIndices = new Set<number>();
  for (const p of targetToCur) {
    if (acceptedLocalTargetIndices.has(p.l)) {
      stripCurIndices.add(p.r);
    }
  }
  if (stripCurIndices.size === 0) return currentRemoteText;
  const surviving = curUnits.filter((_, idx) => !stripCurIndices.has(idx));
  if (surviving.length === 0) return '';
  const out: string[] = [];
  for (let i = 0; i < surviving.length; i++) {
    const u = surviving[i]!;
    if (i > 0) {
      const prev = surviving[i - 1]!;
      const hadBlankBetween = curLines.slice(prev.endIdx + 1, u.startIdx).some(l => l.trim() === '');
      if (hadBlankBetween) out.push('');
    }
    out.push(...u.lines);
  }
  return out.join('\n') + (currentRemoteText.endsWith('\n') ? '\n' : '');
}

function computeTentativePeerCounts(reconciled: RecoveredMemoryReconcile): Map<string, number> {
  return partitionReconciledPeerUnits(reconciled).peerCounts;
}

function hasUnseenUnitOccurrences(targetText: string, candidateText: string): boolean {
  if (!candidateText) return false;
  const candidateCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(candidateText)));
  if (candidateCounts.size === 0) return false;
  const targetCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(targetText)));
  for (const [key, count] of candidateCounts) {
    if (count > (targetCounts.get(key) ?? 0)) return true;
  }
  return false;
}

function hasUnseenPositionalPeerUnits(
  currentText: string,
  positionalBaseText: string,
  positionalRemoteText: string,
): boolean {
  const baseCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(positionalBaseText)));
  const remoteCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(positionalRemoteText)));
  const currentCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(currentText)));
  for (const [key, remoteCount] of remoteCounts) {
    const baseCount = baseCounts.get(key) ?? 0;
    if (remoteCount > baseCount && (currentCounts.get(key) ?? 0) < remoteCount) {
      return true;
    }
  }
  return false;
}

/**
 * Reconciles a recovery memory snapshot (`reconciled` metadata recorded when
 * `reconcileLocalEditWithRemote()` wrote tentative peer text onto disk) against the
 * current disk text (`localText`) and latest cloud text (`remoteText`):
 * - Uses heading-context-qualified, multiplicity-preserving unit matching so partial peer
 *   removals, edits, and dismissals consume each occurrence once without touching identical
 *   rules in unrelated Markdown sections or duplicating surviving peer rules.
 * - Deduplicates overlapping blocks in both directions (e.g. `NEW|MINE` vs `MINE` and
 *   `OLD|EXTRA|PEER` vs `PEER|MINE`).
 */
function reconcileRecoveredMemoryConflict(
  reconciled: RecoveredMemoryReconcile,
  localText: string,
  remoteText: string,
): {
  combined: string;
  unseenRemote: string;
  userLocal: string;
  nextReconciled: RecoveredMemoryReconcile | null;
} {
  if (localText === '') {
    return { combined: '', unseenRemote: '', userLocal: '', nextReconciled: null };
  }
  const incMatch =
    reconciled.reconciledText
    && reconciled.installedRemote !== ''
    && (!reconciled.dismissedRemote || reconciled.dismissedRemote.length === 0)
    && (reconciled.sharedBase === undefined || !hasOrderedBaseline(remoteText, reconciled.sharedBase))
      ? findMemoryBlockMatch(remoteText, reconciled.reconciledText)
      : null;
  if (incMatch) {
    const extraParts = [incMatch.prefix, incMatch.suffix].filter(Boolean);
    const extraRemote = extraParts.join('\n\n');
    if (localText === reconciled.reconciledText) {
      return {
        combined: extraRemote ? remoteText : localText,
        unseenRemote: extraRemote,
        userLocal: reconciled.localBeforeReconcile || localText,
        nextReconciled: null,
      };
    }
    const { combined, independentRemote } = combineRemoteAndLocalMemory(extraRemote, localText);
    return {
      combined,
      unseenRemote: independentRemote,
      userLocal: localText,
      nextReconciled: null,
    };
  }

  const newlyDismissedKeys: string[] = [];
  const stripFromLocalCounts = new Map<string, number>();
  let userLocal = localText;
  if (localText === reconciled.reconciledText && reconciled.localBeforeReconcile) {
    userLocal = reconciled.localBeforeReconcile;
  } else if (reconciled.installedRemote) {
    const { recCounts, peerCounts } = partitionReconciledPeerUnits(reconciled);
    const curLocalCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(localText)));
    for (const [key, addedPeer] of peerCounts) {
      if (addedPeer === 0) continue;
      const recCount = recCounts.get(key) ?? addedPeer;
      const curCount = curLocalCounts.get(key) ?? 0;
      const dismissedCount = Math.min(addedPeer, Math.max(0, recCount - curCount));
      const survivingTentative = Math.min(addedPeer - dismissedCount, curCount);
      for (let d = 0; d < dismissedCount; d++) {
        newlyDismissedKeys.push(key);
      }
      if (survivingTentative > 0) {
        stripFromLocalCounts.set(key, survivingTentative);
      }
    }
    if (stripFromLocalCounts.size > 0) {
      userLocal = stripUnitOccurrencesFromText(localText, stripFromLocalCounts);
    }
  }

  const allDismissedKeys = [
    ...normalizeDismissedUnitKeys(reconciled.dismissedRemote),
    ...newlyDismissedKeys,
  ];

  // Positional recovery provenance: when prior recovery replayed positional peer additions onto
  // `localBeforeReconcile`, strip accepted local units from `remoteText` by occurrence position
  // and re-run 3-way structural merging against `positionalBase` so subsequent 409 peer edits
  // (`C -> D` or `Z -> Z2`) replace tentative `C` cleanly without resurrecting `C` or `B`.
  if (reconciled.positionalBase !== undefined) {
    let cleanedRemote = remoteText;
    if (cleanedRemote !== '' && reconciled.positionalTarget && reconciled.positionalOrigRemote !== undefined) {
      if (cleanedRemote === reconciled.positionalTarget) {
        cleanedRemote = reconciled.positionalOrigRemote;
      } else {
        const inc = findMemoryBlockMatch(cleanedRemote, reconciled.positionalTarget);
        if (inc && (inc.prefix || inc.suffix)) {
          cleanedRemote = [inc.prefix, reconciled.positionalOrigRemote, inc.suffix].filter(Boolean).join('\n\n');
        } else {
          cleanedRemote = stripAcceptedLocalUnitsPositional(
            reconciled.positionalTarget,
            reconciled.positionalOrigRemote,
            cleanedRemote,
          );
        }
      }
    }
    const posLocalToStrip =
      reconciled.acceptedLocal
      || (
        reconciled.localBeforeReconcile
        && containsMemoryBlock(userLocal, reconciled.localBeforeReconcile)
          ? reconciled.localBeforeReconcile
          : undefined
      );
    if (cleanedRemote && posLocalToStrip && containsMemoryBlock(cleanedRemote, posLocalToStrip)) {
      const localInCleaned = findMemoryBlockMatch(cleanedRemote, posLocalToStrip);
      if (localInCleaned) {
        cleanedRemote = [localInCleaned.prefix, localInCleaned.suffix].filter(Boolean).join('\n\n');
      }
    }
    if (allDismissedKeys.length > 0 && cleanedRemote) {
      const dismissedCounts = new Map<string, number>();
      for (const key of allDismissedKeys) {
        dismissedCounts.set(key, (dismissedCounts.get(key) ?? 0) + 1);
      }
      cleanedRemote = stripUnitOccurrencesFromText(cleanedRemote, dismissedCounts);
    }
    const posMerged = cleanedRemote === ''
      ? { combined: userLocal, independentRemote: '' }
      : (
          mergeThreeWayMemoryUnits(reconciled.positionalBase, userLocal, cleanedRemote)
          ?? combineRemoteAndLocalMemory(cleanedRemote, userLocal)
        );
    const localCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(localText)));
    const unseenRemote = posMerged.independentRemote
      ? stripUnitOccurrencesFromText(posMerged.independentRemote, localCounts)
      : '';
    const nextReconciled: RecoveredMemoryReconcile | null =
      posMerged.independentRemote || allDismissedKeys.length > 0
        ? {
            anchorMemory: remoteText,
            ...(reconciled.sharedBase !== undefined ? { sharedBase: reconciled.sharedBase } : {}),
            positionalBase: reconciled.positionalBase,
            ...(reconciled.positionalTarget !== undefined ? { positionalTarget: reconciled.positionalTarget } : {}),
            ...(reconciled.positionalOrigRemote !== undefined ? { positionalOrigRemote: reconciled.positionalOrigRemote } : {}),
            installedRemote: posMerged.independentRemote,
            ...(allDismissedKeys.length > 0 ? { dismissedRemote: allDismissedKeys } : {}),
            ...(reconciled.acceptedLocal ? { acceptedLocal: reconciled.acceptedLocal } : {}),
            localBeforeReconcile: userLocal,
            reconciledText: posMerged.combined,
          }
        : null;
    return { combined: posMerged.combined, unseenRemote, userLocal, nextReconciled };
  }

  let latestPeer = '';
  if (remoteText !== '') {
    if (reconciled.sharedBase !== undefined) {
      latestPeer = reconciled.sharedBase
        ? extractPeerAdditionsFromBaseline(reconciled.sharedBase, remoteText)
        : remoteText;
    } else {
      const anchorMatch = reconciled.anchorMemory ? findMemoryBlockMatch(remoteText, reconciled.anchorMemory) : null;
      latestPeer = anchorMatch
        ? [anchorMatch.prefix, reconciled.installedRemote, anchorMatch.suffix].filter(Boolean).join('\n\n')
        : remoteText;
    }
  }

  const localContributionToStrip =
    reconciled.acceptedLocal
    || (
      reconciled.localBeforeReconcile
      && containsMemoryBlock(userLocal, reconciled.localBeforeReconcile)
        ? reconciled.localBeforeReconcile
        : undefined
    );
  if (latestPeer && localContributionToStrip && containsMemoryBlock(latestPeer, localContributionToStrip)) {
    const localInPeer = findMemoryBlockMatch(latestPeer, localContributionToStrip);
    if (localInPeer) {
      latestPeer = [localInPeer.prefix, localInPeer.suffix].filter(Boolean).join('\n\n');
    }
  }

  if (allDismissedKeys.length > 0 && latestPeer) {
    // Strip each dismissed peer occurrence AT MOST ONCE within its exact heading context,
    // preserving identical rules added under other headings or new peer duplicates.
    const dismissedCounts = new Map<string, number>();
    for (const key of allDismissedKeys) {
      dismissedCounts.set(key, (dismissedCounts.get(key) ?? 0) + 1);
    }
    latestPeer = stripUnitOccurrencesFromText(latestPeer, dismissedCounts);
  }

  const { combined, independentRemote } = combineRemoteAndLocalMemory(latestPeer, userLocal);
  let unseenRemote = '';
  if (independentRemote) {
    const localCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(localText)));
    unseenRemote = stripUnitOccurrencesFromText(independentRemote, localCounts);
  }

  const nextReconciled: RecoveredMemoryReconcile | null =
    independentRemote || allDismissedKeys.length > 0
      ? {
          anchorMemory: remoteText,
          ...(reconciled.sharedBase !== undefined ? { sharedBase: reconciled.sharedBase } : {}),
          installedRemote: independentRemote,
          ...(allDismissedKeys.length > 0 ? { dismissedRemote: allDismissedKeys } : {}),
          ...(reconciled.acceptedLocal ? { acceptedLocal: reconciled.acceptedLocal } : {}),
          localBeforeReconcile: userLocal,
          reconciledText: combined,
        }
      : null;
  return { combined, unseenRemote, userLocal, nextReconciled };
}

function computeLineLcsPairs(a: readonly string[], b: readonly string[]): Array<{ l: number; r: number }> {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return [];
  if (m * n > 250_000) {
    // O(m + n) indexed ordered alignment fallback for very large single-slot diffs.
    const positions = new Map<string, number[]>();
    for (let j = 0; j < n; j++) {
      const key = b[j]!;
      let list = positions.get(key);
      if (!list) {
        list = [];
        positions.set(key, list);
      }
      list.push(j);
    }
    const nextPtr = new Map<string, number>();
    const pairs: Array<{ l: number; r: number }> = [];
    let rCursor = 0;
    for (let i = 0; i < m && rCursor < n; i++) {
      const key = a[i]!;
      const list = positions.get(key);
      if (!list) continue;
      let ptr = nextPtr.get(key) ?? 0;
      while (ptr < list.length && list[ptr]! < rCursor) ptr++;
      if (ptr < list.length) {
        const matchIdx = list[ptr]!;
        pairs.push({ l: i, r: matchIdx });
        rCursor = matchIdx + 1;
        ptr++;
      }
      nextPtr.set(key, ptr);
    }
    return pairs;
  }
  const dp = new Int32Array((m + 1) * (n + 1));
  const stride = n + 1;
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * stride + j]!;
        const right = dp[i * stride + (j + 1)]!;
        dp[i * stride + j] = down >= right ? down : right;
      }
    }
  }
  const pairs: Array<{ l: number; r: number }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      pairs.push({ l: i, r: j });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

function stackEquals(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function stackStartsWith(stack: readonly string[], prefix: readonly string[]): boolean {
  return stack.length >= prefix.length && prefix.every((item, idx) => stack[idx] === item);
}

function findContiguousUnitSpan(
  haystack: readonly MemoryDocUnit[],
  needle: readonly MemoryDocUnit[],
): { start: number; end: number } | null {
  if (needle.length === 0) return null;
  if (needle.length > haystack.length) return null;
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      const h = haystack[i + j]!;
      const n = needle[j]!;
      if (h.key !== n.key && !(h.isStandardHeader && n.isStandardHeader)) {
        ok = false;
        break;
      }
    }
    if (ok) return { start: i, end: i + needle.length - 1 };
  }
  return null;
}

function containsContiguousUnits(
  haystack: readonly MemoryDocUnit[],
  needle: readonly MemoryDocUnit[],
): boolean {
  if (needle.length === 0) return true;
  return findContiguousUnitSpan(haystack, needle) !== null;
}

function commonStackPrefixLen(stack: readonly string[], target: readonly string[]): number {
  let len = 0;
  const max = Math.min(stack.length, target.length);
  while (len < max && stack[len] === target[len]) len++;
  return len;
}

function mergeAlignedMemorySlot(
  lSlice: string[],
  rSlice: string[],
  lUnits: MemoryDocUnit[],
  rUnits: MemoryDocUnit[],
  inheritedStack: readonly string[],
): { lines: string[]; addedRemote: string[] } {
  if (rUnits.length === 0) return { lines: lSlice, addedRemote: [] };
  if (lUnits.length === 0) {
    return {
      lines: rSlice,
      addedRemote: [rUnits.flatMap(u => u.lines).join('\n')],
    };
  }

  const pairs = computeLineLcsPairs(
    lUnits.map(u => u.key),
    rUnits.map(u => u.key),
  );
  const out: string[] = [];
  const addedRemote: string[] = [];
  let prevEndedWithFence = false;
  const pushSegment = (
    slice: string[],
    units: MemoryDocUnit[],
    fromIdx: number,
    toIdx: number,
    rawStartLimit: number,
  ) => {
    if (fromIdx >= toIdx) return;
    const firstUnit = units[fromIdx]!;
    const lastUnit = units[toIdx - 1]!;
    const segStart = Math.max(rawStartLimit, firstUnit.startIdx);
    const hasLeadingBlank =
      firstUnit.startIdx > rawStartLimit && slice[firstUnit.startIdx - 1]!.trim() === '';
    const needsStructuralBlank =
      out.length > 0
      && out[out.length - 1] !== ''
      && (prevEndedWithFence || firstUnit.isFence || firstUnit.isHeading);
    const trimmedSeg = slice.slice(segStart, lastUnit.endIdx + 1);
    while (trimmedSeg.length > 0 && trimmedSeg[0]!.trim() === '') trimmedSeg.shift();
    while (trimmedSeg.length > 0 && trimmedSeg[trimmedSeg.length - 1]!.trim() === '') trimmedSeg.pop();
    if (trimmedSeg.length === 0) return;
    if ((hasLeadingBlank || needsStructuralBlank) && (out.length === 0 || out[out.length - 1] !== '')) {
      out.push('');
    }
    out.push(...trimmedSeg);
    prevEndedWithFence = lastUnit.isFence;
  };
  // Partition an unmatched unit range into monotonic descending priority levels relative to
  // `ctxStack` (depth D):
  // - p = D + 1: direct body inside `ctxStack` (before any heading)
  // - p = D .. 0: headings/subtrees sharing a common ancestor prefix of length `p` with `ctxStack`
  //   (e.g. for `## A / ### X` (D=2), `#### Sub` has p=2, sibling `### Z` has p=1, `## B` has p=0).
  const partitionByAncestorDepth = (
    units: MemoryDocUnit[],
    from: number,
    to: number,
    ctxStack: readonly string[],
  ): Array<{ priority: number; start: number; end: number }> => {
    const runs: Array<{ priority: number; start: number; end: number }> = [];
    const maxDepth = ctxStack.length;
    let curPriority = maxDepth + 1;
    let runStart = from;
    for (let idx = from; idx < to; idx++) {
      const u = units[idx]!;
      const unitPriority =
        !u.isHeading && stackEquals(u.headingStackAfter, ctxStack)
          ? maxDepth + 1
          : commonStackPrefixLen(u.headingStackAfter, ctxStack);
      const effectivePriority = Math.min(curPriority, unitPriority);
      if (effectivePriority < curPriority) {
        if (idx > runStart) runs.push({ priority: curPriority, start: runStart, end: idx });
        curPriority = effectivePriority;
        runStart = idx;
      }
    }
    if (to > runStart) runs.push({ priority: curPriority, start: runStart, end: to });
    return runs;
  };

  for (let k = 0; k <= pairs.length; k++) {
    const lUnitFrom = k === 0 ? 0 : pairs[k - 1]!.l + 1;
    const lUnitTo = k === pairs.length ? lUnits.length : pairs[k]!.l;
    const rUnitFrom = k === 0 ? 0 : pairs[k - 1]!.r + 1;
    const rUnitTo = k === pairs.length ? rUnits.length : pairs[k]!.r;

    const lRawStart = k === 0 ? 0 : lUnits[pairs[k - 1]!.l]!.endIdx + 1;
    const rRawStart = k === 0 ? 0 : rUnits[pairs[k - 1]!.r]!.endIdx + 1;
    const gapStack = k === 0 ? inheritedStack : lUnits[pairs[k - 1]!.l]!.headingStackAfter;

    const lRuns = partitionByAncestorDepth(lUnits, lUnitFrom, lUnitTo, gapStack);
    const rRuns = partitionByAncestorDepth(rUnits, rUnitFrom, rUnitTo, gapStack);
    const maxP = gapStack.length + 1;
    const lRawFor = (idx: number) => (idx === lUnitFrom ? lRawStart : lUnits[idx - 1]!.endIdx + 1);
    const rRawFor = (idx: number) => (idx === rUnitFrom ? rRawStart : rUnits[idx - 1]!.endIdx + 1);

    let li = 0;
    let ri = 0;
    for (let p = maxP; p >= 0; p--) {
      while (li < lRuns.length && lRuns[li]!.priority === p) {
        const run = lRuns[li]!;
        pushSegment(lSlice, lUnits, run.start, run.end, lRawFor(run.start));
        li++;
      }
      while (ri < rRuns.length && rRuns[ri]!.priority === p) {
        const run = rRuns[ri]!;
        pushSegment(rSlice, rUnits, run.start, run.end, rRawFor(run.start));
        ri++;
      }
    }
    if (rUnitFrom < rUnitTo) {
      addedRemote.push(rUnits.slice(rUnitFrom, rUnitTo).flatMap(u => u.lines).join('\n'));
    }

    if (k < pairs.length) {
      const lAnchor = lUnits[pairs[k]!.l]!;
      const rAnchor = rUnits[pairs[k]!.r]!;
      const anchorNeedsBlank =
        (lAnchor.startIdx > 0 && lSlice[lAnchor.startIdx - 1]!.trim() === '')
        || (rAnchor.startIdx > 0 && rSlice[rAnchor.startIdx - 1]!.trim() === '')
        || (out.length > 0 && out[out.length - 1] !== '' && (prevEndedWithFence || lAnchor.isFence));
      if (anchorNeedsBlank && (out.length === 0 || out[out.length - 1] !== '')) {
        out.push('');
      }
      out.push(...lAnchor.lines);
      prevEndedWithFence = lAnchor.isFence;
    } else {
      const trailingBlank =
        (lSlice.length > 0 && lSlice[lSlice.length - 1]!.trim() === '')
        || (rSlice.length > 0 && rSlice[rSlice.length - 1]!.trim() === '');
      if (trailingBlank && out.length > 0 && out[out.length - 1] !== '') {
        out.push('');
        prevEndedWithFence = false;
      }
    }
  }
  return { lines: out, addedRemote };
}

/**
 * Merges independent additions made on both sides on top of an established shared memory
 * baseline `b` (such as concurrent `Memory.add()` calls on two devices or a pull followed
 * by another peer append), tokenizing complete documents first so fenced code blocks stay
 * atomic, heading contexts stay intact, and meaningful indentation is preserved.
 * When the peer retains the ordered baseline while local edited or deleted some or all baseline
 * anchors, surviving baseline anchors are aligned via LCS and missing heading contexts are
 * re-emitted for peer additions so peer rules never migrate into unrelated sections.
 */
function mergeConcurrentMemoryAdditions(
  base: string,
  local: string,
  remote: string,
): { combined: string; independentRemote: string } | null {
  const localLines = splitMemoryLines(local);
  const remoteLines = splitMemoryLines(remote);
  const localUnits = tokenizeMemoryDocument(localLines);
  const remoteUnits = tokenizeMemoryDocument(remoteLines);
  let baseUnits = base !== '' ? tokenizeMemoryDocument(splitMemoryLines(base)) : [];

  // When starting from empty memory and both sides created standard `# Papilot memory` documents
  // (requiring an EXACT header-line match, never a prefix like `# Papilot memory rules`), use the
  // canonical header unit as the single ordered anchor so overlapping rules align cleanly.
  const MEMORY_HEADER = '# Papilot memory';
  if (
    baseUnits.length === 0
    && localUnits[0]?.isStandardHeader
    && remoteUnits[0]?.isStandardHeader
  ) {
    baseUnits = tokenizeMemoryDocument([MEMORY_HEADER]);
  }

  // Structural whole-value containment: require complete unit-level contiguous matches with
  // compatible heading/fence contexts so lines inside fenced code blocks never match ordinary rules.
  if (containsContiguousUnits(localUnits, remoteUnits)) {
    return { combined: local, independentRemote: '' };
  }
  const remoteContainsSpan = findContiguousUnitSpan(remoteUnits, localUnits);
  if (remoteContainsSpan) {
    const localRetainsBase =
      baseUnits.length === 0 || matchOrderedUnitIndices(localUnits, baseUnits) !== null;
    if (localRetainsBase) {
      const prefix = trimBlankOuterLines(remoteLines.slice(0, remoteUnits[remoteContainsSpan.start]!.startIdx)).join('\n');
      const suffix = trimBlankOuterLines(remoteLines.slice(remoteUnits[remoteContainsSpan.end]!.endIdx + 1)).join('\n');
      const independentRemote = [prefix, suffix].filter(Boolean).join('\n\n');
      return { combined: remote, independentRemote };
    }
  }

  if (baseUnits.length > 0) {
    const remotePos = matchOrderedUnitIndices(remoteUnits, baseUnits);
    if (!remotePos) {
      return null;
    }
    const localPos = matchOrderedUnitIndices(localUnits, baseUnits);
    const anchorPairs: Array<{ baseIdx: number; localIdx: number }> = localPos
      ? localPos.map((localIdx, baseIdx) => ({ baseIdx, localIdx }))
      : computeLineLcsPairs(
          baseUnits.map(u => (u.isStandardHeader ? '__STD_HEADER__' : u.key)),
          localUnits.map(u => (u.isStandardHeader ? '__STD_HEADER__' : u.key)),
        ).map(p => ({ baseIdx: p.l, localIdx: p.r }));
    if (anchorPairs.length === 0) {
      // Peer retained the full ordered baseline (only adding new rules) while local replaced
      // every baseline anchor: extract the peer's independent additions cleanly without
      // resurrecting the superseded baseline.
      const peerAdditions = extractPeerAdditionsFromBaseline(base, remote);
      return peerAdditions
        ? combineRemoteAndLocalMemory(peerAdditions, local)
        : { combined: local, independentRemote: '' };
    }

    const outLines: string[] = [];
    const addedRemoteBlocks: string[] = [];

    for (let k = 0; k <= anchorPairs.length; k++) {
      const lUnitStart = k === 0 ? 0 : anchorPairs[k - 1]!.localIdx + 1;
      const lUnitEnd = k === anchorPairs.length ? localUnits.length : anchorPairs[k]!.localIdx;
      const lStart = k === 0 ? 0 : localUnits[anchorPairs[k - 1]!.localIdx]!.endIdx + 1;
      const lEnd = k === anchorPairs.length ? localLines.length : localUnits[anchorPairs[k]!.localIdx]!.startIdx;

      const baseSlotFrom = k === 0 ? 0 : anchorPairs[k - 1]!.baseIdx + 1;
      const baseSlotTo = k === anchorPairs.length ? baseUnits.length : anchorPairs[k]!.baseIdx;

      const lSlice = localLines.slice(lStart, lEnd);
      const lSlotUnits = localUnits.slice(lUnitStart, lUnitEnd).map(u => ({
        ...u,
        startIdx: u.startIdx - lStart,
        endIdx: u.endIdx - lStart,
      }));
      const inheritedStack = k === 0 ? [] : baseUnits[anchorPairs[k - 1]!.baseIdx]!.headingStackAfter;

      // Collect ONLY peer-added units strictly between baseline anchors across [baseSlotFrom..baseSlotTo]
      // so edited or deleted local baseline anchors are never resurrected. If local deleted an
      // ancestor heading (e.g. `## B`) while peer added rules under it, re-emit the missing
      // heading unit(s) right before those peer additions so they never migrate into `## A`.
      const rCombinedLines: string[] = [];
      const rCombinedUnits: MemoryDocUnit[] = [];
      let activeRStack: readonly string[] = inheritedStack;
      const findBaseHeadingUnit = (headingText: string, beforeBaseIdx: number): MemoryDocUnit | null => {
        for (let bi = beforeBaseIdx - 1; bi >= 0; bi--) {
          const bu = baseUnits[bi]!;
          if (bu.isHeading && bu.headingStackAfter[bu.headingStackAfter.length - 1] === headingText) {
            return bu;
          }
        }
        return null;
      };
      for (let s = baseSlotFrom; s <= baseSlotTo; s++) {
        const rsUnitStart = s === 0 ? 0 : remotePos[s - 1]! + 1;
        const rsUnitEnd = s === baseUnits.length ? remoteUnits.length : remotePos[s]!;
        if (rsUnitStart >= rsUnitEnd) {
          if (baseSlotFrom === baseSlotTo) {
            const rsStart = s === 0 ? 0 : remoteUnits[remotePos[s - 1]!]!.endIdx + 1;
            const rsEnd = s === baseUnits.length ? remoteLines.length : remoteUnits[remotePos[s]!]!.startIdx;
            rCombinedLines.push(...remoteLines.slice(rsStart, rsEnd));
          }
          continue;
        }
        const slotStack = s === 0 ? [] : baseUnits[s - 1]!.headingStackAfter;
        const firstAdded = remoteUnits[rsUnitStart]!;
        let reemittedHeading = false;
        if (s > baseSlotFrom && !firstAdded.isHeading && !stackEquals(slotStack, activeRStack)) {
          const common = commonStackPrefixLen(slotStack, activeRStack);
          for (let hIdx = common; hIdx < slotStack.length; hIdx++) {
            const headingUnit = findBaseHeadingUnit(slotStack[hIdx]!, s);
            if (!headingUnit) continue;
            if (rCombinedLines.length === 0 || rCombinedLines[rCombinedLines.length - 1]!.trim() !== '') {
              rCombinedLines.push('');
            }
            const hStart = rCombinedLines.length;
            rCombinedLines.push(...headingUnit.lines);
            rCombinedUnits.push({
              ...headingUnit,
              startIdx: hStart,
              endIdx: rCombinedLines.length - 1,
            });
            reemittedHeading = true;
          }
          activeRStack = slotStack;
        }
        const rsStart = s === 0 ? 0 : remoteUnits[remotePos[s - 1]!]!.endIdx + 1;
        const rsEnd = s === baseUnits.length ? remoteLines.length : remoteUnits[remotePos[s]!]!.startIdx;
        const seg = remoteLines.slice(rsStart, rsEnd);
        if (
          !reemittedHeading
          && rCombinedLines.length > 0
          && rCombinedLines[rCombinedLines.length - 1]!.trim() !== ''
          && seg.length > 0
          && seg[0]!.trim() !== ''
        ) {
          rCombinedLines.push('');
        }
        const offset = rCombinedLines.length - rsStart;
        rCombinedLines.push(...seg);
        for (let idx = rsUnitStart; idx < rsUnitEnd; idx++) {
          const u = remoteUnits[idx]!;
          rCombinedUnits.push({
            ...u,
            startIdx: u.startIdx + offset,
            endIdx: u.endIdx + offset,
          });
          activeRStack = u.headingStackAfter;
        }
      }

      const mergedSlot = mergeAlignedMemorySlot(lSlice, rCombinedLines, lSlotUnits, rCombinedUnits, inheritedStack);
      outLines.push(...mergedSlot.lines);
      addedRemoteBlocks.push(...mergedSlot.addedRemote);

      if (k < anchorPairs.length) {
        const anchorBase = baseUnits[anchorPairs[k]!.baseIdx]!;
        const anchorLocal = localUnits[anchorPairs[k]!.localIdx]!;
        const anchorNeedsBlank =
          outLines.length > 0
          && outLines[outLines.length - 1] !== ''
          && (
            (anchorLocal.startIdx > 0 && localLines[anchorLocal.startIdx - 1]!.trim() === '')
            || (remotePos[anchorPairs[k]!.baseIdx]! > 0 && remoteLines[remoteUnits[remotePos[anchorPairs[k]!.baseIdx]!]!.startIdx - 1]?.trim() === '')
          );
        if (anchorNeedsBlank) outLines.push('');
        if (anchorBase.isStandardHeader) {
          outLines.push(MEMORY_HEADER);
        } else {
          outLines.push(...anchorLocal.lines);
        }
      }
    }

    if (addedRemoteBlocks.length === 0) {
      return { combined: local, independentRemote: '' };
    }
    const trailingNewline = local.endsWith('\n') || remote.endsWith('\n') ? '\n' : '';
    const combined = outLines.join('\n') + trailingNewline;
    return {
      combined,
      independentRemote: addedRemoteBlocks.join('\n\n'),
    };
  }

  return combineRemoteAndLocalMemory(remote, local);
}

/**
 * General structural 3-way unit merge used during positional recovery replay when BOTH local
 * and peer may have modified or deleted baseline anchors (e.g. local `B -> B2`, peer `Z -> Z2`).
 * Aligns common surviving baseline anchors across all three documents, drops unchanged baseline
 * anchors that the opposite side edited or deleted, and merges intervening units cleanly.
 */
function mergeThreeWayMemoryUnits(
  base: string,
  local: string,
  remote: string,
): { combined: string; independentRemote: string } | null {
  const direct = mergeConcurrentMemoryAdditions(base, local, remote);
  if (direct) return direct;
  if (!base) return combineRemoteAndLocalMemory(remote, local);
  const baseUnits = tokenizeMemoryDocument(splitMemoryLines(base));
  const localLines = splitMemoryLines(local);
  const remoteLines = splitMemoryLines(remote);
  const localUnits = tokenizeMemoryDocument(localLines);
  const remoteUnits = tokenizeMemoryDocument(remoteLines);
  if (baseUnits.length === 0) return combineRemoteAndLocalMemory(remote, local);

  const keyFor = (u: MemoryDocUnit) => (u.isStandardHeader ? '__STD_HEADER__' : u.key);
  const baseKeys = baseUnits.map(keyFor);
  const localPairs = computeLineLcsPairs(baseKeys, localUnits.map(keyFor));
  const remotePairs = computeLineLcsPairs(baseKeys, remoteUnits.map(keyFor));
  const baseToLocal = new Map(localPairs.map(p => [p.l, p.r]));
  const baseToRemote = new Map(remotePairs.map(p => [p.l, p.r]));
  const localMatchedToBase = new Map(localPairs.map(p => [p.r, p.l]));
  const remoteMatchedToBase = new Map(remotePairs.map(p => [p.r, p.l]));

  const commonAnchors: Array<{ baseIdx: number; localIdx: number; remoteIdx: number }> = [];
  for (let bIdx = 0; bIdx < baseUnits.length; bIdx++) {
    const lIdx = baseToLocal.get(bIdx);
    const rIdx = baseToRemote.get(bIdx);
    if (lIdx !== undefined && rIdx !== undefined) {
      commonAnchors.push({ baseIdx: bIdx, localIdx: lIdx, remoteIdx: rIdx });
    }
  }
  if (commonAnchors.length === 0) return null;

  const MEMORY_HEADER = '# Papilot memory';
  const outLines: string[] = [];
  const addedRemoteBlocks: string[] = [];

  const filterUnitsToSlice = (
    srcLines: readonly string[],
    srcUnits: readonly MemoryDocUnit[],
    fromIdx: number,
    toIdx: number,
    dropPredicate: (unitIdx: number) => boolean,
  ): { slice: string[]; units: MemoryDocUnit[] } => {
    const kept: MemoryDocUnit[] = [];
    for (let idx = fromIdx; idx < toIdx; idx++) {
      if (!dropPredicate(idx)) kept.push(srcUnits[idx]!);
    }
    if (kept.length === 0) return { slice: [], units: [] };
    const slice: string[] = [];
    const shifted: MemoryDocUnit[] = [];
    const firstHadLeadingBlank =
      fromIdx > 0
      && kept[0]!.startIdx > srcUnits[fromIdx - 1]!.endIdx + 1
      && srcLines.slice(srcUnits[fromIdx - 1]!.endIdx + 1, kept[0]!.startIdx).some(l => l.trim() === '');
    if (firstHadLeadingBlank) slice.push('');
    for (let i = 0; i < kept.length; i++) {
      const u = kept[i]!;
      if (i > 0) {
        const prev = kept[i - 1]!;
        const hadBlank = srcLines.slice(prev.endIdx + 1, u.startIdx).some(l => l.trim() === '');
        if (hadBlank) slice.push('');
      }
      const start = slice.length;
      slice.push(...u.lines);
      shifted.push({ ...u, startIdx: start, endIdx: slice.length - 1 });
    }
    return { slice, units: shifted };
  };

  for (let k = 0; k <= commonAnchors.length; k++) {
    const lFrom = k === 0 ? 0 : commonAnchors[k - 1]!.localIdx + 1;
    const lTo = k === commonAnchors.length ? localUnits.length : commonAnchors[k]!.localIdx;
    const rFrom = k === 0 ? 0 : commonAnchors[k - 1]!.remoteIdx + 1;
    const rTo = k === commonAnchors.length ? remoteUnits.length : commonAnchors[k]!.remoteIdx;

    // Drop unchanged baseline units that the opposite side edited or deleted so neither side
    // resurrects a baseline anchor the other side deliberately replaced or removed.
    const lFiltered = filterUnitsToSlice(localLines, localUnits, lFrom, lTo, idx => {
      const bIdx = localMatchedToBase.get(idx);
      return bIdx !== undefined && !baseToRemote.has(bIdx);
    });
    const rFiltered = filterUnitsToSlice(remoteLines, remoteUnits, rFrom, rTo, idx => {
      const bIdx = remoteMatchedToBase.get(idx);
      return bIdx !== undefined && !baseToLocal.has(bIdx);
    });
    const inheritedStack = k === 0 ? [] : baseUnits[commonAnchors[k - 1]!.baseIdx]!.headingStackAfter;
    const mergedSlot = mergeAlignedMemorySlot(
      lFiltered.slice,
      rFiltered.slice,
      lFiltered.units,
      rFiltered.units,
      inheritedStack,
    );
    outLines.push(...mergedSlot.lines);
    addedRemoteBlocks.push(...mergedSlot.addedRemote);

    if (k < commonAnchors.length) {
      const anchorBase = baseUnits[commonAnchors[k]!.baseIdx]!;
      const anchorLocal = localUnits[commonAnchors[k]!.localIdx]!;
      const anchorRemote = remoteUnits[commonAnchors[k]!.remoteIdx]!;
      const anchorNeedsBlank =
        outLines.length > 0
        && outLines[outLines.length - 1] !== ''
        && (
          (anchorLocal.startIdx > 0 && localLines[anchorLocal.startIdx - 1]!.trim() === '')
          || (anchorRemote.startIdx > 0 && remoteLines[anchorRemote.startIdx - 1]!.trim() === '')
        );
      if (anchorNeedsBlank) outLines.push('');
      if (anchorBase.isStandardHeader) {
        outLines.push(MEMORY_HEADER);
      } else {
        outLines.push(...anchorLocal.lines);
      }
    }
  }

  const trailingNewline = local.endsWith('\n') || remote.endsWith('\n') ? '\n' : '';
  return {
    combined: outLines.join('\n') + trailingNewline,
    independentRemote: addedRemoteBlocks.join('\n\n'),
  };
}

interface StoredSyncFile extends ConnectSettingsSyncState {
  accountId: string | null;
  clearGeneration: number;
  lastSyncedSkillIds: string[];
  lastSyncedPayload: CloudSettingsSyncPayload | null;
  pendingScopeInit: SnapshotScopeKey[];
  pendingReconcileScopes: SnapshotScopeKey[];
  pendingReplaceLocalScopes: SnapshotScopeKey[];
  pendingSkillRemovals: PendingSkillRemoval[];
  pendingDeletedSkills: string[];
  pendingMemoryCommit: PendingMemoryCommit | null;
  disabledMemoryBaseline?: string | null;
  activityLastSeq: number;
}

interface LocalDiskSnapshot {
  serverPrefs: Record<string, unknown>;
  quickNotes: unknown;
  memory: LocalReadResult<string>;
  skills: LocalReadResult<Record<string, string>>;
}

interface RecoveredMemoryReconcile {
  anchorMemory: string;
  sharedBase?: string;
  positionalBase?: string;
  positionalTarget?: string;
  positionalOrigRemote?: string;
  installedRemote: string;
  dismissedRemote?: string[];
  acceptedLocal?: string;
  localBeforeReconcile: string;
  reconciledText: string;
}

type LocalReadResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface RelaySettingsSyncSnapshot {
  version: number;
  clearGeneration?: number;
  payload: Record<string, unknown> | null;
  updatedAt: string | null;
  updatedByDevice: string | null;
}

export type SyncStrategy = 'merge' | 'replace-local' | 'replace-cloud';

export interface CloudSyncPreview {
  hasCloudData: boolean;
  version: number;
  clearGeneration: number;
  updatedAt: string | null;
  updatedByDevice: string | null;
}

export interface SyncNowResult {
  action: 'pulled' | 'pushed' | 'merged' | 'noop';
  state: ConnectSettingsSyncState;
  appliedClientSettings: Record<string, string | null> | null;
  syncedClientBaseline?: Record<string, string | null> | null;
  serverChanged: boolean;
  hasPendingLocalChanges?: boolean;
}

export interface SettingsSyncServiceOptions {
  dataDir: string;
  getRelayUrl: () => string;
  getDeviceLabel: () => string;
  getCloudUserId?: () => string | null;
  getStore: () => Store | null;
  getMemory: () => Memory | null;
  getSkillLibrary: () => SkillLibrary | null;
  onServerPreferencesChanged?: () => void;
  isSignOutLocked?: () => boolean;
  assertSyncAccountAllowed?: (accountId: string, opts?: { expectedUserId?: string; strictActiveSync?: boolean }) => void;
  fetcher?: typeof fetch;
}

export function defaultSyncScopes(): ConnectSettingsSyncScopes {
  return {
    preferences: true,
    shortcuts: true,
    quickNotes: true,
    memory: true,
    skills: true,
    statistics: true,
  };
}

function defaultStoredSync(): StoredSyncFile {
  return {
    enabled: false,
    accountId: null,
    clearGeneration: 0,
    scopes: defaultSyncScopes(),
    version: 0,
    lastSyncedAt: null,
    lastSyncedByDevice: null,
    lastError: null,
    lastSyncedSkillIds: [],
    lastSyncedPayload: null,
    pendingScopeInit: [],
    pendingReconcileScopes: [],
    pendingReplaceLocalScopes: [],
    pendingSkillRemovals: [],
    pendingDeletedSkills: [],
    pendingMemoryCommit: null,
    disabledMemoryBaseline: null,
    activityLastSeq: 0,
  };
}

function decodeJwtSubUnverified(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1]!, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as { sub?: unknown };
    return typeof parsed.sub === 'string' && parsed.sub.trim() ? parsed.sub.trim() : null;
  } catch {
    return null;
  }
}

const DEFAULT_PRESET_QUICK_NOTES: QuickNote[] = PRESET_QUICK_NOTES.map(id => ({ id }));
const DEFAULT_PRESET_QUICK_NOTE_MAP = new Map(DEFAULT_PRESET_QUICK_NOTES.map(item => [item.id, item]));

function isDefaultPresetQuickNotes(notes: QuickNote[]): boolean {
  return notes.length === DEFAULT_PRESET_QUICK_NOTES.length
    && notes.every((note, index) => note.id === DEFAULT_PRESET_QUICK_NOTES[index]!.id && !note.label && !note.instruction && !note.icon);
}

function mergeInitialQuickNotes(
  local: unknown,
  remote: unknown,
  hasInterveningOrigin = false,
  interveningOriginNotes?: unknown,
): LocalReadResult<unknown> {
  const hasLocal = local !== undefined && local !== null;
  const hasRemote = remote !== undefined && remote !== null;
  if (!hasLocal) {
    if (!hasRemote) return { ok: true, value: null };
    const validRemote = validateQuickNotes(remote);
    if (!validRemote) return { ok: false, error: 'Quick notes exceed the sync limit.' };
    if (hasInterveningOrigin && canonicalStringify(local) !== canonicalStringify(interveningOriginNotes)) {
      const originValid = interveningOriginNotes !== undefined && interveningOriginNotes !== null
        ? validateQuickNotes(interveningOriginNotes)
        : null;
      if (originValid && originValid.length > 0) {
        const originById = new Map(originValid.map(item => [item.id, item]));
        const usesPresets =
          originValid.some(item => DEFAULT_PRESET_QUICK_NOTE_MAP.has(item.id))
          || validRemote.some(item => DEFAULT_PRESET_QUICK_NOTE_MAP.has(item.id));
        if (!usesPresets) {
          const surviving = validRemote.filter(item => !originById.has(item.id));
          return { ok: true, value: surviving.length > 0 && !isDefaultPresetQuickNotes(surviving) ? surviving : null };
        }
        // Preset-based wheel: normalize restored presets to `DEFAULT_PRESET_QUICK_NOTES` and
        // reconcile membership, edits, and canonical order against the original local snapshot
        // while preserving independent cloud edits and cloud-only custom notes.
        const remoteById = new Map(validRemote.map(item => [item.id, item]));
        const sameIdOrder = (a: string[], b: string[]): boolean =>
          a.length === b.length && a.every((id, idx) => id === b[idx]);
        const originIds = originValid.map(item => item.id);
        const remoteIdsSet = new Set(validRemote.map(item => item.id));
        const remoteReordered = !sameIdOrder(
          validRemote.map(item => item.id).filter(id => originById.has(id)),
          originIds.filter(id => remoteIdsSet.has(id)),
        );
        const pickNote = (id: string): QuickNote | null => {
          const origItem = originById.get(id);
          const remoteItem = remoteById.get(id);
          const presetDefault = DEFAULT_PRESET_QUICK_NOTE_MAP.get(id);
          if (presetDefault) {
            if (origItem) {
              if (canonicalStringify(origItem) !== canonicalStringify(presetDefault)) {
                return presetDefault;
              }
              return remoteItem ?? null;
            }
            return remoteItem ?? presetDefault;
          }
          if (!origItem && remoteItem) return remoteItem;
          return null;
        };
        const orderedIds: string[] = [];
        const seen = new Set<string>();
        const sources = !remoteReordered
          ? [DEFAULT_PRESET_QUICK_NOTES, validRemote]
          : [validRemote, DEFAULT_PRESET_QUICK_NOTES];
        for (const list of sources) {
          for (const item of list) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              orderedIds.push(item.id);
            }
          }
        }
        const out: QuickNote[] = [];
        for (const id of orderedIds) {
          const chosen = pickNote(id);
          if (chosen) out.push(chosen);
        }
        if (out.length > QUICK_NOTE_LIMIT) {
          return { ok: false, error: 'Quick notes exceed the sync limit.' };
        }
        return { ok: true, value: out.length > 0 && !isDefaultPresetQuickNotes(out) ? out : null };
      }
      return { ok: true, value: null };
    }
    return { ok: true, value: validRemote };
  }
  if (!hasRemote) {
    const validLocal = validateQuickNotes(local);
    if (!validLocal) return { ok: false, error: 'Quick notes exceed the sync limit.' };
    return { ok: true, value: isDefaultPresetQuickNotes(validLocal) ? null : validLocal };
  }
  const validLocal = validateQuickNotes(local);
  const validRemote = validateQuickNotes(remote);
  if (!validLocal || !validRemote) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const interveningLocalById = new Map<string, (typeof validLocal)[number]>();
  const interveningDeletedIds = new Set<string>();
  let preferLocalOrder = false;
  if (hasInterveningOrigin) {
    const originValid = interveningOriginNotes !== undefined && interveningOriginNotes !== null
      ? (validateQuickNotes(interveningOriginNotes) ?? DEFAULT_PRESET_QUICK_NOTES)
      : DEFAULT_PRESET_QUICK_NOTES;
    const originMap = new Map(originValid.map(item => [item.id, canonicalStringify(item)]));
    const localIds = new Set(validLocal.map(item => item.id));
    const remoteIds = new Set(validRemote.map(item => item.id));
    for (const item of validLocal) {
      if (originMap.get(item.id) !== canonicalStringify(item)) {
        interveningLocalById.set(item.id, item);
      }
    }
    for (const id of originMap.keys()) {
      if (!localIds.has(id)) interveningDeletedIds.add(id);
    }
    const sameIdOrder = (a: string[], b: string[]): boolean =>
      a.length === b.length && a.every((id, idx) => id === b[idx]);
    const originOrder = originValid.map(item => item.id);
    const localReordered = !sameIdOrder(
      validLocal.map(item => item.id).filter(id => originMap.has(id)),
      originOrder.filter(id => localIds.has(id)),
    );
    const remoteReordered = !sameIdOrder(
      validRemote.map(item => item.id).filter(id => originMap.has(id)),
      originOrder.filter(id => remoteIds.has(id)),
    );
    preferLocalOrder = localReordered && !remoteReordered;
  }
  const seen = new Set<string>();
  const out: (typeof validLocal)[number][] = [];
  if (preferLocalOrder) {
    const remoteById = new Map(validRemote.map(item => [item.id, item]));
    for (const item of validLocal) {
      if (seen.has(item.id)) continue;
      const chosen = interveningLocalById.get(item.id) ?? remoteById.get(item.id) ?? item;
      seen.add(chosen.id);
      out.push(chosen);
    }
    for (const item of validRemote) {
      if (seen.has(item.id) || interveningDeletedIds.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  } else {
    for (const item of validRemote) {
      if (interveningDeletedIds.has(item.id)) continue;
      const chosen = interveningLocalById.get(item.id) ?? item;
      seen.add(chosen.id);
      out.push(chosen);
    }
    for (const item of validLocal) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  if (out.length > QUICK_NOTE_LIMIT) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const finalList = out.length > 0 ? out : ((validLocal && validLocal.length > 0) ? validLocal : (validRemote ?? []));
  return { ok: true, value: finalList.length > 0 && !isDefaultPresetQuickNotes(finalList) ? finalList : null };
}

/**
 * Three-way merges quick notes by stable note ID so independent additions and edits on two
 * devices combine cleanly, deletions propagate, and >QUICK_NOTE_LIMIT merges fail safely.
 */
function mergeThreeWayQuickNotes(
  base: unknown,
  local: unknown,
  remote: unknown,
  hasRemote: boolean,
): LocalReadResult<unknown> {
  const bRaw = base === null ? undefined : base;
  const lRaw = local === null ? undefined : local;
  const rRaw = hasRemote ? (remote === null ? undefined : remote) : bRaw;

  const validRemote = rRaw === undefined ? DEFAULT_PRESET_QUICK_NOTES : validateQuickNotes(rRaw);
  if (rRaw !== undefined && !validRemote) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const validLocal = lRaw === undefined ? DEFAULT_PRESET_QUICK_NOTES : validateQuickNotes(lRaw);
  if (lRaw !== undefined && !validLocal) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const validBase = bRaw === undefined ? DEFAULT_PRESET_QUICK_NOTES : (validateQuickNotes(bRaw) ?? DEFAULT_PRESET_QUICK_NOTES);

  const baseMap = new Map(validBase.map(item => [item.id, item]));
  const localMap = new Map((validLocal ?? []).map(item => [item.id, item]));
  const remoteMap = new Map((validRemote ?? []).map(item => [item.id, item]));

  const sameIdOrder = (a: string[], b: string[]): boolean =>
    a.length === b.length && a.every((id, idx) => id === b[idx]);
  const baseIds = validBase.map(item => item.id);
  const localIds = (validLocal ?? []).map(item => item.id);
  const remoteIds = (validRemote ?? []).map(item => item.id);
  const localReordered = !sameIdOrder(
    localIds.filter(id => baseMap.has(id)),
    baseIds.filter(id => localMap.has(id)),
  );
  const remoteReordered = hasRemote && !sameIdOrder(
    remoteIds.filter(id => baseMap.has(id)),
    baseIds.filter(id => remoteMap.has(id)),
  );
  const localChanged = canonicalStringify(validLocal) !== canonicalStringify(validBase);
  const remoteChanged = hasRemote && canonicalStringify(validRemote) !== canonicalStringify(validBase);

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const orderSources =
    (localChanged && !remoteChanged) || (localReordered && !remoteReordered)
      ? [validLocal ?? [], validRemote ?? [], validBase]
      : [validRemote ?? [], validLocal ?? [], validBase];
  for (const list of orderSources) {
    for (const item of list) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        orderedIds.push(item.id);
      }
    }
  }

  const out: NonNullable<typeof validLocal> = [];
  for (const id of orderedIds) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    if (canonicalStringify(l) !== canonicalStringify(b)) {
      if (l !== undefined) out.push(l);
    } else if (hasRemote && canonicalStringify(r) !== canonicalStringify(b)) {
      if (r !== undefined) out.push(r);
    } else if (l !== undefined) {
      out.push(l);
    }
  }
  if (out.length > QUICK_NOTE_LIMIT) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const finalList = out.length > 0 ? out : ((validLocal && validLocal.length > 0) ? validLocal : (validRemote ?? []));
  return { ok: true, value: finalList.length > 0 && !isDefaultPresetQuickNotes(finalList) ? finalList : null };
}

function extractClientBaseline(
  payload: CloudSettingsSyncPayload | null | undefined,
  scopes: ConnectSettingsSyncScopes,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (scopes.preferences && payload?.preferences?.client) {
    for (const key of SYNCED_CLIENT_PREFERENCE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(payload.preferences.client, key)) {
        out[key] = payload.preferences.client[key] ?? null;
      }
    }
  }
  if (scopes.shortcuts && payload?.shortcuts?.client) {
    for (const key of SYNCED_CLIENT_SHORTCUT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(payload.shortcuts.client, key)) {
        out[key] = payload.shortcuts.client[key] ?? null;
      }
    }
  }
  return out;
}

function preserveSkippedScopeBaselines(
  nextBaseline: CloudSettingsSyncPayload,
  previousBaseline: CloudSettingsSyncPayload | null,
  skippedScopes: ReadonlySet<SnapshotScopeKey>,
  partialSkillFailure?: {
    failedIds: ReadonlySet<string>;
    excludedRemovalIds: ReadonlySet<string>;
  },
): CloudSettingsSyncPayload {
  if (skippedScopes.size === 0) return nextBaseline;
  const out: CloudSettingsSyncPayload = { ...nextBaseline };
  const outRecord = out as unknown as Record<string, unknown>;
  const prevRecord = previousBaseline as unknown as Record<string, unknown> | null;
  for (const scope of skippedScopes) {
    if (scope === 'skills' && partialSkillFailure && nextBaseline.skills) {
      const mergedSkillBase: Record<string, string> = {};
      const prevSkills = previousBaseline?.skills ?? {};
      for (const [id, content] of Object.entries(nextBaseline.skills)) {
        if (!partialSkillFailure.failedIds.has(id)) {
          mergedSkillBase[id] = content;
        } else if (Object.prototype.hasOwnProperty.call(prevSkills, id)) {
          mergedSkillBase[id] = prevSkills[id]!;
        }
      }
      for (const [id, content] of Object.entries(prevSkills)) {
        if (
          !Object.prototype.hasOwnProperty.call(nextBaseline.skills, id)
          && partialSkillFailure.failedIds.has(id)
          && !partialSkillFailure.excludedRemovalIds.has(id)
        ) {
          mergedSkillBase[id] = content;
        }
      }
      out.skills = mergedSkillBase;
      continue;
    }
    if (prevRecord && Object.prototype.hasOwnProperty.call(prevRecord, scope)) {
      outRecord[scope] = prevRecord[scope];
    } else {
      delete outRecord[scope];
    }
  }
  return out;
}

function sanitizeActivityDataForSync(
  kind: ActivityEventKind,
  raw: Record<string, unknown> | null | undefined,
  projectName: string | null,
): Record<string, unknown> {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out: Record<string, unknown> = {};
  if (projectName) out.projectName = projectName;
  if (data.cleared === true) out.cleared = true;

  switch (kind) {
    case 'task_started': {
      out.mode = data.mode === 'review' ? 'review' : 'edit';
      // Deliberately omit `title` / prompt-derived text from cloud statistics sync.
      break;
    }
    case 'agent_turn': {
      if (typeof data.role === 'string' && ['edit', 'review', 'worker', 'helper'].includes(data.role)) {
        out.role = data.role;
      }
      if (typeof data.status === 'string' && data.status.trim()) {
        out.status = data.status.trim().slice(0, 32);
      }
      if (typeof data.finishedAt === 'number' && Number.isFinite(data.finishedAt)) {
        out.finishedAt = Math.round(data.finishedAt);
      }
      break;
    }
    case 'token_usage': {
      const tokens = data.tokens && typeof data.tokens === 'object' && !Array.isArray(data.tokens)
        ? (data.tokens as Record<string, unknown>)
        : {};
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
      out.tokens = {
        input: num(tokens.input),
        cached: num(tokens.cached),
        cacheWrite: num(tokens.cacheWrite),
        output: num(tokens.output),
        reasoning: num(tokens.reasoning),
        total: num(tokens.total),
      };
      if (typeof data.costUsd === 'number' && Number.isFinite(data.costUsd) && data.costUsd >= 0) {
        out.costUsd = data.costUsd;
      }
      if (data.costSource === 'reported' || data.costSource === 'estimated' || data.costSource === 'unknown') {
        out.costSource = data.costSource;
      }
      break;
    }
    case 'review_decision': {
      if (data.action === 'accept' || data.action === 'reject' || data.action === 'comment') {
        out.action = data.action;
      }
      if (typeof data.count === 'number' && Number.isFinite(data.count) && data.count > 0) {
        out.count = Math.round(data.count);
      }
      if (typeof data.source === 'string' && data.source.trim()) {
        out.source = data.source.trim().slice(0, 32);
      }
      // Deliberately omit `restores` nested event payloads.
      break;
    }
    case 'annotation_created': {
      if (typeof data.source === 'string' && data.source.trim()) {
        out.source = data.source.trim().slice(0, 32);
      }
      break;
    }
    case 'annotations_sent': {
      if (typeof data.count === 'number' && Number.isFinite(data.count) && data.count > 0) {
        out.count = Math.round(data.count);
      }
      break;
    }
    case 'task_delivered': {
      if (typeof data.mode === 'string' && data.mode.trim()) {
        out.mode = data.mode.trim().slice(0, 32);
      }
      break;
    }
    case 'git_commit':
      break;
  }
  return out;
}

function enumerateUserSkillFilesStrict(
  root: string,
): LocalReadResult<Array<{ id: string; file: string; folder?: string }>> {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: true, value: [] };
    }
    return { ok: false, error: 'Could not read all personal skills for sync.' };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, error: 'Could not read all personal skills for sync.' };
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { ok: false, error: 'Could not read all personal skills for sync.' };
  }
  const results: Array<{ id: string; file: string; folder?: string }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      return { ok: false, error: 'Could not read all personal skills for sync.' };
    }
    if (entry.isDirectory()) {
      const skillMd = path.join(fullPath, 'SKILL.md');
      try {
        const st = fs.lstatSync(skillMd);
        if (st.isSymbolicLink() || !st.isFile()) {
          return { ok: false, error: 'Could not read all personal skills for sync.' };
        }
        const id = entry.name.toLowerCase();
        if (!SKILL_NAME.test(id)) {
          return { ok: false, error: 'Could not read all personal skills for sync.' };
        }
        results.push({ id, file: skillMd, folder: fullPath });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      const id = entry.name.replace(/\.md$/i, '').toLowerCase();
      if (!SKILL_NAME.test(id)) {
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      results.push({ id, file: fullPath });
    }
  }
  return { ok: true, value: results };
}

function atomicWriteJson(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function sanitizeClientMap(
  input: unknown,
  allowedKeys: Set<string>,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!allowedKeys.has(key)) continue;
    if (value === null) {
      out[key] = null;
    } else if (typeof value === 'string') {
      if (Buffer.byteLength(value, 'utf8') <= MAX_CLIENT_VALUE_BYTES) {
        out[key] = value;
      }
    }
  }
  return out;
}

function sanitizeServerPreferences(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!SERVER_PREFERENCE_SET.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function sanitizeMemoryText(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  if (input.includes('\0')) return undefined;
  if (Buffer.byteLength(input, 'utf8') > MAX_MEMORY_BYTES) return undefined;
  return input;
}

function validateMergedSkills(
  merged: Record<string, string>,
): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const entries = Object.entries(merged);
  if (entries.length > MAX_SKILL_COUNT) {
    return { ok: false, error: 'Personal skills exceed the sync count limit.' };
  }
  let totalBytes = 0;
  for (const [, content] of entries) {
    if (typeof content !== 'string') {
      return { ok: false, error: 'Could not read all personal skills for sync.' };
    }
    totalBytes += Buffer.byteLength(content, 'utf8');
    if (totalBytes > MAX_SKILLS_TOTAL_BYTES) {
      return { ok: false, error: 'Personal skills exceed the sync size limit.' };
    }
  }
  return { ok: true, value: merged };
}

function inspectCloudPayload(raw: unknown): {
  payload: CloudSettingsSyncPayload;
  rejected: Map<SnapshotScopeKey, string>;
} {
  const result: CloudSettingsSyncPayload = { schemaVersion: 1 };
  const rejected = new Map<SnapshotScopeKey, string>();
  if (!raw || typeof raw !== 'object') return { payload: result, rejected };
  const record = raw as Record<string, unknown>;
  const resultRecord = result as unknown as Record<string, unknown>;

  if (record.preferences && typeof record.preferences === 'object') {
    const prefs = record.preferences as Record<string, unknown>;
    result.preferences = {
      client: sanitizeClientMap(prefs.client, CLIENT_PREFERENCE_SET),
      server: sanitizeServerPreferences(prefs.server),
    };
  }
  if (record.shortcuts && typeof record.shortcuts === 'object') {
    const shortcuts = record.shortcuts as Record<string, unknown>;
    result.shortcuts = {
      client: sanitizeClientMap(shortcuts.client, CLIENT_SHORTCUT_SET),
    };
  }
  if (Object.prototype.hasOwnProperty.call(record, 'quickNotes') && record.quickNotes !== undefined) {
    if (record.quickNotes === null) {
      result.quickNotes = null;
    } else {
      const valid = validateQuickNotes(record.quickNotes);
      if (valid) {
        result.quickNotes = valid;
      } else {
        // Preserve raw cloud value untouched so unrelated writes never replace a rejected collection.
        result.quickNotes = record.quickNotes;
        rejected.set('quickNotes', 'Quick notes exceed the sync limit.');
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(record, 'memory') && record.memory !== undefined) {
    const memory = sanitizeMemoryText(record.memory);
    if (memory !== undefined) {
      result.memory = memory;
    } else {
      resultRecord.memory = record.memory;
      rejected.set('memory', 'Personal memory exceeds the sync size limit.');
    }
  }
  if (Object.prototype.hasOwnProperty.call(record, 'skills') && record.skills !== undefined) {
    if (!record.skills || typeof record.skills !== 'object' || Array.isArray(record.skills)) {
      resultRecord.skills = record.skills;
      rejected.set('skills', 'Could not read all personal skills for sync.');
    } else {
      const rawEntries = Object.entries(record.skills as Record<string, unknown>);
      const cleanSkills: Record<string, string> = {};
      let invalidEntry = false;
      for (const [id, value] of rawEntries) {
        if (
          !SKILL_NAME.test(id)
          || typeof value !== 'string'
          || !value.trim()
          || value.includes('\0')
          || !parseSkill(value, id, 'user')
        ) {
          invalidEntry = true;
          break;
        }
        cleanSkills[id] = value;
      }
      if (invalidEntry) {
        resultRecord.skills = record.skills;
        rejected.set('skills', 'Could not read all personal skills for sync.');
      } else {
        const checked = validateMergedSkills(cleanSkills);
        if (!checked.ok) {
          result.skills = cleanSkills;
          rejected.set('skills', checked.error);
        } else {
          result.skills = checked.value;
        }
      }
    }
  }
  return { payload: result, rejected };
}

export function sanitizeCloudPayload(raw: unknown): CloudSettingsSyncPayload {
  return inspectCloudPayload(raw).payload;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

function isSafeRegularPath(file: string, root: string): boolean {
  const boundary = path.resolve(root);
  const target = path.resolve(file);
  if (!target.startsWith(boundary + path.sep)) return false;
  let cursor = boundary;
  for (const part of ['', ...path.relative(boundary, target).split(path.sep)]) {
    if (part) cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}

export class SettingsSyncService {
  private readonly filePath: string;
  private readonly getRelayUrl: () => string;
  private readonly getDeviceLabel: () => string;
  private readonly getCloudUserId?: () => string | null;
  private readonly getStore: () => Store | null;
  private readonly getMemory: () => Memory | null;
  private readonly getSkillLibrary: () => SkillLibrary | null;
  private readonly onServerPreferencesChanged?: () => void;
  private readonly isSignOutLocked?: () => boolean;
  private readonly assertSyncAccountAllowed?: (accountId: string, opts?: { expectedUserId?: string; strictActiveSync?: boolean }) => void;
  private readonly fetcher: typeof fetch;
  private queue: Promise<unknown> = Promise.resolve();
  private fileCache: StoredSyncFile | null = null;
  private syncGeneration = 0;
  private activeFailedSkillRemovals = new Map<string, { contentHash: string; kind: 'remove' | 'overwrite' | 'ambiguous' }>();
  private activeDeferredProtectedSkillRemovals = new Map<string, { contentHash: string; kind: 'remove' | 'overwrite' | 'ambiguous' }>();
  private activeExcludedSkillRemovals = new Set<string>();
  private activeDeletedOverwriteSkillIds = new Set<string>();
  private activePreserveRemoteSkillIds = new Set<string>();
  private activePreserveLocalSkillIds = new Set<string>();
  private activeFailedSkillBaselineIds = new Set<string>();
  private activePendingMemoryCommit: PendingMemoryCommit | null = null;

  constructor(options: SettingsSyncServiceOptions) {
    this.filePath = path.join(options.dataDir, 'connect', 'settings-sync.json');
    this.getRelayUrl = options.getRelayUrl;
    this.getDeviceLabel = options.getDeviceLabel;
    this.getCloudUserId = options.getCloudUserId;
    this.getStore = options.getStore;
    this.getMemory = options.getMemory;
    this.getSkillLibrary = options.getSkillLibrary;
    this.onServerPreferencesChanged = options.onServerPreferencesChanged;
    this.isSignOutLocked = options.isSignOutLocked;
    this.assertSyncAccountAllowed = options.assertSyncAccountAllowed;
    this.fetcher = options.fetcher ?? fetch;
  }

  private resolveAccountId(clerkToken: string): string {
    const jwtSub = decodeJwtSubUnverified(clerkToken);
    if (jwtSub) return jwtSub;
    const fromSession = this.getCloudUserId?.()?.trim();
    if (fromSession) return fromSession;
    return `tok:${createHash('sha256').update(clerkToken).digest('hex').slice(0, 24)}`;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private loadFile(): StoredSyncFile {
    if (this.fileCache) {
      return {
        ...this.fileCache,
        scopes: { ...this.fileCache.scopes },
        lastSyncedSkillIds: [...this.fileCache.lastSyncedSkillIds],
        pendingScopeInit: [...this.fileCache.pendingScopeInit],
        pendingReconcileScopes: [...this.fileCache.pendingReconcileScopes],
        pendingReplaceLocalScopes: [...this.fileCache.pendingReplaceLocalScopes],
        pendingSkillRemovals: this.fileCache.pendingSkillRemovals.map(entry => ({ ...entry })),
        pendingDeletedSkills: [...this.fileCache.pendingDeletedSkills],
        pendingMemoryCommit: this.fileCache.pendingMemoryCommit
          ? {
              ...this.fileCache.pendingMemoryCommit,
              ...(this.fileCache.pendingMemoryCommit.reconciled
                ? {
                    reconciled: {
                      ...this.fileCache.pendingMemoryCommit.reconciled,
                      ...(this.fileCache.pendingMemoryCommit.reconciled.dismissedRemote
                        ? { dismissedRemote: [...this.fileCache.pendingMemoryCommit.reconciled.dismissedRemote] }
                        : {}),
                    },
                  }
                : {}),
            }
          : null,
      };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoredSyncFile>;
      const defaults = defaultStoredSync();
      const loaded: StoredSyncFile = {
        enabled: Boolean(raw.enabled),
        accountId: typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null,
        clearGeneration: typeof raw.clearGeneration === 'number' && Number.isInteger(raw.clearGeneration) && raw.clearGeneration >= 0
          ? raw.clearGeneration
          : 0,
        scopes: {
          preferences: raw.scopes?.preferences ?? defaults.scopes.preferences,
          shortcuts: raw.scopes?.shortcuts ?? defaults.scopes.shortcuts,
          quickNotes: raw.scopes?.quickNotes ?? defaults.scopes.quickNotes,
          memory: raw.scopes?.memory ?? defaults.scopes.memory,
          skills: raw.scopes?.skills ?? defaults.scopes.skills,
          statistics: raw.scopes?.statistics ?? defaults.scopes.statistics,
        },
        version: typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version >= 0 ? raw.version : 0,
        lastSyncedAt: typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : null,
        lastSyncedByDevice: typeof raw.lastSyncedByDevice === 'string' ? raw.lastSyncedByDevice : null,
        lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
        lastSyncedSkillIds: Array.isArray(raw.lastSyncedSkillIds)
          ? raw.lastSyncedSkillIds.filter((id): id is string => typeof id === 'string' && SKILL_NAME.test(id))
          : [],
        lastSyncedPayload: raw.lastSyncedPayload && typeof raw.lastSyncedPayload === 'object'
          ? sanitizeCloudPayload(raw.lastSyncedPayload)
          : null,
        pendingScopeInit: Array.isArray(raw.pendingScopeInit)
          ? raw.pendingScopeInit.filter((k): k is SnapshotScopeKey => SNAPSHOT_SCOPE_KEYS.includes(k as SnapshotScopeKey))
          : [],
        pendingReconcileScopes: Array.isArray(raw.pendingReconcileScopes)
          ? raw.pendingReconcileScopes.filter((k): k is SnapshotScopeKey => SNAPSHOT_SCOPE_KEYS.includes(k as SnapshotScopeKey))
          : [],
        pendingReplaceLocalScopes: Array.isArray(raw.pendingReplaceLocalScopes)
          ? raw.pendingReplaceLocalScopes.filter((k): k is SnapshotScopeKey => SNAPSHOT_SCOPE_KEYS.includes(k as SnapshotScopeKey))
          : [],
        pendingSkillRemovals: Array.isArray(raw.pendingSkillRemovals)
          ? raw.pendingSkillRemovals
            .map((entry): PendingSkillRemoval | null => {
              if (entry && typeof entry === 'object') {
                const rec = entry as { id?: unknown; contentHash?: unknown; kind?: unknown };
                if (
                  typeof rec.id === 'string'
                  && SKILL_NAME.test(rec.id)
                  && typeof rec.contentHash === 'string'
                  && /^[0-9a-f]{64}$/.test(rec.contentHash)
                ) {
                  // Migrate ambiguous legacy entries conservatively: retain explicit `'ambiguous'`
                  // state so they authorize NEITHER unlinking NOR deleting a recreated cloud skill.
                  const kind: PendingSkillRemoval['kind'] =
                    rec.kind === 'remove'
                      ? 'remove'
                      : rec.kind === 'overwrite'
                        ? 'overwrite'
                        : 'ambiguous';
                  return { id: rec.id, contentHash: rec.contentHash, kind };
                }
              }
              return null;
            })
            .filter((entry): entry is PendingSkillRemoval => entry !== null)
          : [],
        pendingDeletedSkills: Array.isArray(raw.pendingDeletedSkills)
          ? raw.pendingDeletedSkills.filter((id): id is string => typeof id === 'string' && SKILL_NAME.test(id))
          : [],
        pendingMemoryCommit: (() => {
          const rec = raw.pendingMemoryCommit as {
            targetText?: unknown;
            localHash?: unknown;
            provenance?: unknown;
            cloudAccepted?: unknown;
            baselineText?: unknown;
            remoteContribution?: unknown;
            positionalBaseText?: unknown;
            positionalRemoteText?: unknown;
            replacedSharedBaseline?: unknown;
            reconciled?: unknown;
            clearGeneration?: unknown;
            accountId?: unknown;
          } | null | undefined;
          if (
            !rec
            || typeof rec !== 'object'
            || typeof rec.targetText !== 'string'
            || typeof rec.localHash !== 'string'
            || !/^[0-9a-f]{64}$/.test(rec.localHash)
            || sanitizeMemoryText(rec.targetText) === undefined
          ) {
            return null;
          }
          // Treat legacy records missing explicit provenance/cloudAccepted as `'ambiguous'`
          // so recovery never advances the baseline to an unverified target and loses local text.
          const provenance: PendingMemoryCommit['provenance'] =
            rec.provenance === 'cloud-accepted' || rec.provenance === 'local-merge' || rec.provenance === 'ambiguous'
              ? rec.provenance
              : rec.cloudAccepted === true
                ? 'cloud-accepted'
                : rec.cloudAccepted === false
                  ? 'local-merge'
                  : 'ambiguous';
          const reconciledRaw = rec.reconciled as Partial<RecoveredMemoryReconcile> | undefined;
          const reconciledDismissed = Array.isArray(reconciledRaw?.dismissedRemote)
            ? reconciledRaw.dismissedRemote.filter(
                (entry): entry is string => typeof entry === 'string' && Boolean(entry.trim()) && sanitizeMemoryText(entry) !== undefined,
              )
            : [];
          const reconciled: RecoveredMemoryReconcile | undefined =
            reconciledRaw
            && typeof reconciledRaw === 'object'
            && typeof reconciledRaw.anchorMemory === 'string'
            && sanitizeMemoryText(reconciledRaw.anchorMemory) !== undefined
            && (reconciledRaw.sharedBase === undefined
              || (typeof reconciledRaw.sharedBase === 'string' && sanitizeMemoryText(reconciledRaw.sharedBase) !== undefined))
            && typeof reconciledRaw.installedRemote === 'string'
            && sanitizeMemoryText(reconciledRaw.installedRemote) !== undefined
            && typeof reconciledRaw.localBeforeReconcile === 'string'
            && sanitizeMemoryText(reconciledRaw.localBeforeReconcile) !== undefined
            && typeof reconciledRaw.reconciledText === 'string'
            && sanitizeMemoryText(reconciledRaw.reconciledText) !== undefined
            && (reconciledRaw.acceptedLocal === undefined
              || (typeof reconciledRaw.acceptedLocal === 'string' && sanitizeMemoryText(reconciledRaw.acceptedLocal) !== undefined))
            && (reconciledRaw.positionalBase === undefined
              || (typeof reconciledRaw.positionalBase === 'string' && sanitizeMemoryText(reconciledRaw.positionalBase) !== undefined))
            && (reconciledRaw.positionalTarget === undefined
              || (typeof reconciledRaw.positionalTarget === 'string' && sanitizeMemoryText(reconciledRaw.positionalTarget) !== undefined))
            && (reconciledRaw.positionalOrigRemote === undefined
              || (typeof reconciledRaw.positionalOrigRemote === 'string' && sanitizeMemoryText(reconciledRaw.positionalOrigRemote) !== undefined))
              ? {
                  anchorMemory: reconciledRaw.anchorMemory,
                  ...(reconciledRaw.sharedBase !== undefined ? { sharedBase: reconciledRaw.sharedBase } : {}),
                  ...(reconciledRaw.positionalBase !== undefined ? { positionalBase: reconciledRaw.positionalBase } : {}),
                  ...(reconciledRaw.positionalTarget !== undefined ? { positionalTarget: reconciledRaw.positionalTarget } : {}),
                  ...(reconciledRaw.positionalOrigRemote !== undefined ? { positionalOrigRemote: reconciledRaw.positionalOrigRemote } : {}),
                  installedRemote: reconciledRaw.installedRemote,
                  ...(reconciledDismissed.length > 0 ? { dismissedRemote: reconciledDismissed } : {}),
                  ...(reconciledRaw.acceptedLocal !== undefined ? { acceptedLocal: reconciledRaw.acceptedLocal } : {}),
                  localBeforeReconcile: reconciledRaw.localBeforeReconcile,
                  reconciledText: reconciledRaw.reconciledText,
                }
              : undefined;
          return {
            targetText: rec.targetText,
            localHash: rec.localHash,
            provenance,
            ...(typeof rec.baselineText === 'string' ? { baselineText: rec.baselineText } : {}),
            ...(typeof rec.remoteContribution === 'string' ? { remoteContribution: rec.remoteContribution } : {}),
            ...(typeof rec.positionalBaseText === 'string' && sanitizeMemoryText(rec.positionalBaseText) !== undefined
              ? { positionalBaseText: rec.positionalBaseText }
              : {}),
            ...(typeof rec.positionalRemoteText === 'string' && sanitizeMemoryText(rec.positionalRemoteText) !== undefined
              ? { positionalRemoteText: rec.positionalRemoteText }
              : {}),
            ...(rec.replacedSharedBaseline === true ? { replacedSharedBaseline: true } : {}),
            ...(reconciled ? { reconciled } : {}),
            ...(typeof rec.clearGeneration === 'number' && Number.isInteger(rec.clearGeneration) && rec.clearGeneration >= 0
              ? { clearGeneration: rec.clearGeneration }
              : {}),
            ...(typeof rec.accountId === 'string' && rec.accountId.trim() ? { accountId: rec.accountId.trim() } : {}),
          };
        })(),
        disabledMemoryBaseline: typeof raw.disabledMemoryBaseline === 'string' && sanitizeMemoryText(raw.disabledMemoryBaseline) !== undefined
          ? raw.disabledMemoryBaseline
          : null,
        activityLastSeq: typeof raw.activityLastSeq === 'number' && Number.isInteger(raw.activityLastSeq) && raw.activityLastSeq >= 0
          ? raw.activityLastSeq
          : 0,
      };
      this.fileCache = loaded;
      return {
        ...loaded,
        scopes: { ...loaded.scopes },
        lastSyncedSkillIds: [...loaded.lastSyncedSkillIds],
        pendingScopeInit: [...loaded.pendingScopeInit],
        pendingReconcileScopes: [...loaded.pendingReconcileScopes],
        pendingReplaceLocalScopes: [...loaded.pendingReplaceLocalScopes],
        pendingSkillRemovals: loaded.pendingSkillRemovals.map(entry => ({ ...entry })),
        pendingDeletedSkills: [...loaded.pendingDeletedSkills],
        pendingMemoryCommit: loaded.pendingMemoryCommit ? { ...loaded.pendingMemoryCommit } : null,
      };
    } catch {
      const defaults = defaultStoredSync();
      this.fileCache = defaults;
      return {
        ...defaults,
        scopes: { ...defaults.scopes },
        lastSyncedSkillIds: [],
        pendingScopeInit: [],
        pendingReconcileScopes: [],
        pendingReplaceLocalScopes: [],
        pendingSkillRemovals: [],
        pendingDeletedSkills: [],
        pendingMemoryCommit: null,
      };
    }
  }

  private saveFile(next: StoredSyncFile, preserveLatestConfig = false, forceEnable = false): ConnectSettingsSyncState {
    const latest = preserveLatestConfig && this.fileCache ? this.fileCache : null;
    const merged: StoredSyncFile = latest
      ? { ...next, enabled: forceEnable ? true : latest.enabled, scopes: { ...latest.scopes } }
      : { ...next, ...(forceEnable ? { enabled: true } : {}) };
    atomicWriteJson(this.filePath, merged);
    this.fileCache = {
      ...merged,
      scopes: { ...merged.scopes },
      lastSyncedSkillIds: [...merged.lastSyncedSkillIds],
      pendingScopeInit: [...merged.pendingScopeInit],
      pendingReconcileScopes: [...merged.pendingReconcileScopes],
      pendingReplaceLocalScopes: [...merged.pendingReplaceLocalScopes],
      pendingSkillRemovals: merged.pendingSkillRemovals.map(entry => ({ ...entry })),
      pendingDeletedSkills: [...merged.pendingDeletedSkills],
      pendingMemoryCommit: merged.pendingMemoryCommit ? { ...merged.pendingMemoryCommit } : null,
    };
    return this.toPublicState(merged);
  }

  private toPublicState(file: StoredSyncFile): ConnectSettingsSyncState {
    return {
      enabled: file.enabled,
      scopes: { ...file.scopes },
      version: file.version,
      lastSyncedAt: file.lastSyncedAt,
      lastSyncedByDevice: file.lastSyncedByDevice,
      lastError: file.lastError,
    };
  }

  status(): ConnectSettingsSyncState {
    return this.toPublicState(this.loadFile());
  }

  accountId(): string | null {
    return this.loadFile().accountId;
  }

  updateConfig(input: {
    enabled?: boolean;
    scopes?: Partial<ConnectSettingsSyncScopes>;
  }): ConnectSettingsSyncState {
    const current = this.loadFile();
    const nextScopes: ConnectSettingsSyncScopes = {
      preferences: input.scopes?.preferences ?? current.scopes.preferences,
      shortcuts: input.scopes?.shortcuts ?? current.scopes.shortcuts,
      quickNotes: input.scopes?.quickNotes ?? current.scopes.quickNotes,
      memory: input.scopes?.memory ?? current.scopes.memory,
      skills: input.scopes?.skills ?? current.scopes.skills,
      statistics: input.scopes?.statistics ?? current.scopes.statistics,
    };
    const anyScopeChanged =
      current.scopes.preferences !== nextScopes.preferences ||
      current.scopes.shortcuts !== nextScopes.shortcuts ||
      current.scopes.quickNotes !== nextScopes.quickNotes ||
      current.scopes.memory !== nextScopes.memory ||
      current.scopes.skills !== nextScopes.skills ||
      current.scopes.statistics !== nextScopes.statistics;
    const reenabledScopes: SnapshotScopeKey[] = [];
    for (const key of SNAPSHOT_SCOPE_KEYS) {
      if (!current.scopes[key] && nextScopes[key]) reenabledScopes.push(key);
    }
    if (reenabledScopes.length > 0 || anyScopeChanged || input.enabled === false) {
      // Cancel any in-flight sync so disabling sync or toggling a scope cannot overwrite
      // local or cloud data with a stale run.
      this.syncGeneration += 1;
    }
    let nextBaseline = current.lastSyncedPayload ? { ...current.lastSyncedPayload } : null;
    const pendingInitSet = new Set<SnapshotScopeKey>(
      current.pendingScopeInit.filter(key => nextScopes[key]),
    );
    const pendingReconcileSet = new Set<SnapshotScopeKey>(
      current.pendingReconcileScopes.filter(key => nextScopes[key]),
    );
    const pendingReplaceLocalSet = new Set<SnapshotScopeKey>(
      current.pendingReplaceLocalScopes.filter(key => nextScopes[key]),
    );
    let nextDisabledMemoryBaseline = current.disabledMemoryBaseline ?? null;
    if (current.scopes.memory && !nextScopes.memory) {
      const priorSyncedMem = current.lastSyncedPayload?.memory;
      if (typeof priorSyncedMem === 'string' && priorSyncedMem !== '') {
        nextDisabledMemoryBaseline = priorSyncedMem;
      }
    }
    for (const key of reenabledScopes) {
      pendingInitSet.add(key);
      pendingReconcileSet.delete(key);
      pendingReplaceLocalSet.delete(key);
      if (nextBaseline) delete (nextBaseline as unknown as Record<string, unknown>)[key];
    }
    const next: StoredSyncFile = {
      ...current,
      enabled: input.enabled ?? current.enabled,
      scopes: nextScopes,
      lastSyncedPayload: nextBaseline,
      pendingScopeInit: [...pendingInitSet],
      pendingReconcileScopes: [...pendingReconcileSet],
      pendingReplaceLocalScopes: [...pendingReplaceLocalSet],
      pendingSkillRemovals: nextScopes.skills ? current.pendingSkillRemovals : [],
      pendingDeletedSkills: nextScopes.skills ? current.pendingDeletedSkills : [],
      pendingMemoryCommit: nextScopes.memory ? current.pendingMemoryCommit : null,
      disabledMemoryBaseline: nextDisabledMemoryBaseline,
      ...(!current.scopes.skills && nextScopes.skills ? { lastSyncedSkillIds: [] } : {}),
      lastError: input.enabled === false ? null : current.lastError,
    };
    return this.saveFile(next);
  }

  invalidateInFlight(): void {
    this.syncGeneration += 1;
  }

  resetSyncCursor(): ConnectSettingsSyncState {
    this.syncGeneration += 1;
    const current = this.loadFile();
    this.getStore()?.clearImportedActivity();
    return this.saveFile({
      ...current,
      enabled: false,
      accountId: null,
      clearGeneration: 0,
      version: 0,
      lastSyncedAt: null,
      lastSyncedByDevice: null,
      lastError: null,
      lastSyncedSkillIds: [],
      lastSyncedPayload: null,
      pendingScopeInit: [],
      pendingReconcileScopes: [],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [],
      pendingDeletedSkills: [],
      pendingMemoryCommit: null,
      disabledMemoryBaseline: null,
      activityLastSeq: 0,
    });
  }

  private readLocalServerPreferences(): Record<string, unknown> {
    const store = this.getStore();
    if (!store) return {};
    const out: Record<string, unknown> = {};
    for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
      const value = store.preference(key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }

  private applyLocalServerPreferences(prefs: Record<string, unknown>): boolean {
    const store = this.getStore();
    if (!store) return false;
    let changed = false;
    for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
      const hasIncoming = Object.prototype.hasOwnProperty.call(prefs, key);
      const next = hasIncoming ? prefs[key] : undefined;
      const current = store.preference(key);
      if (canonicalStringify(current) !== canonicalStringify(next)) {
        store.savePreference(key, next);
        changed = true;
      }
    }
    if (changed) this.onServerPreferencesChanged?.();
    return changed;
  }

  private readLocalQuickNotes(): unknown {
    const store = this.getStore();
    if (!store) return undefined;
    return store.preference('quick-notes');
  }

  private applyLocalQuickNotes(value: unknown): boolean {
    const store = this.getStore();
    if (!store) return false;
    const normalized = value === null ? undefined : value;
    const current = store.preference('quick-notes');
    if (canonicalStringify(current) === canonicalStringify(normalized)) return false;
    store.savePreference('quick-notes', normalized);
    return true;
  }

  private personalMemoryPath(): string | null {
    const memory = this.getMemory();
    if (!memory) return null;
    return path.join(memory.roots.user, memory.roots.file || 'memory.md');
  }

  private readLocalMemory(): LocalReadResult<string> {
    const file = this.personalMemoryPath();
    if (!file) return { ok: true, value: '' };
    try {
      const text = fs.readFileSync(file, 'utf8');
      const sanitized = sanitizeMemoryText(text);
      if (sanitized === undefined) {
        return { ok: false, error: 'Personal memory exceeds the sync size limit.' };
      }
      return { ok: true, value: sanitized };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { ok: true, value: '' };
      }
      return { ok: false, error: 'Could not read personal memory for sync.' };
    }
  }

  private applyLocalMemory(text: string, expectedLocalText?: string): 'written' | 'unchanged' | 'intervening' {
    const file = this.personalMemoryPath();
    if (!file) return 'unchanged';
    const current = this.readLocalMemory();
    if (!current.ok) {
      throw new Error(current.error);
    }
    if (expectedLocalText !== undefined && current.value !== expectedLocalText) {
      return 'intervening';
    }
    if (current.value === text) return 'unchanged';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let target = file;
    try { target = fs.realpathSync(file); } catch { /* New personal memory file. */ }
    const temporary = path.join(path.dirname(target), `.memory-sync-${randomUUID()}.tmp`);
    let mode = 0o600;
    try { mode = fs.statSync(target).mode & 0o777; } catch { /* New file. */ }
    try {
      fs.writeFileSync(temporary, text, { flag: 'wx', mode });
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return 'written';
  }

  private tryApplyLocalMemory(
    text: string,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    originalLocalText?: string,
    options?: {
      provenance?: 'cloud-accepted' | 'local-merge';
      baselineText?: string;
      remoteContribution?: string;
      positionalBaseText?: string;
      positionalRemoteText?: string;
      reconciled?: RecoveredMemoryReconcile;
      accountId?: string;
    },
  ): 'written' | 'unchanged' | 'intervening' | 'failed' {
    try {
      const outcome = this.applyLocalMemory(text, originalLocalText);
      this.activePendingMemoryCommit = null;
      return outcome;
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : 'Could not read personal memory for sync.';
      warnings?.push(msg);
      skippedScopes?.add('memory');
      if (originalLocalText !== undefined) {
        this.activePendingMemoryCommit = {
          targetText: text,
          localHash: skillContentHash(originalLocalText),
          provenance: options?.provenance ?? 'cloud-accepted',
          ...(options?.baselineText !== undefined ? { baselineText: options.baselineText } : {}),
          ...(options?.remoteContribution !== undefined ? { remoteContribution: options.remoteContribution } : {}),
          ...(options?.positionalBaseText !== undefined ? { positionalBaseText: options.positionalBaseText } : {}),
          ...(options?.positionalRemoteText !== undefined ? { positionalRemoteText: options.positionalRemoteText } : {}),
          ...(options?.reconciled ? { reconciled: { ...options.reconciled } } : {}),
          ...(options?.accountId ? { accountId: options.accountId } : {}),
        };
      }
      return 'failed';
    }
  }

  private readLocalUserSkills(opts?: { includeExcluded?: boolean }): LocalReadResult<Record<string, string>> {
    const library = this.getSkillLibrary();
    if (!library) return { ok: true, value: {} };
    const root = library.roots.user;
    const enumerated = enumerateUserSkillFilesStrict(root);
    if (!enumerated.ok) return enumerated;
    const out: Record<string, string> = {};
    const seenIds = new Set<string>();
    let count = 0;
    let totalBytes = 0;
    for (const { id, file } of enumerated.value) {
      if (!SKILL_NAME.test(id)) {
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      if (seenIds.has(id)) {
        // Duplicate normalized skill IDs (e.g. a.md and a/SKILL.md) are ambiguous; refuse
        // to overwrite or flatten either copy until the ambiguity is resolved locally.
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      seenIds.add(id);
      if (!opts?.includeExcluded && this.activeExcludedSkillRemovals.has(id)) {
        // Skill is pending local deletion after a previous non-ENOENT unlink failure; never
        // include it in reads or uploads so it cannot resurrect in cloud while waiting to delete.
        continue;
      }
      if (!isSafeRegularPath(file, root)) {
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      let content: string;
      try {
        content = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      if (!content.trim() || content.includes('\0') || !parseSkill(content, id, 'user')) {
        // Never silently omit an invalid existing file, which could erase its cloud copy.
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      if (count >= MAX_SKILL_COUNT) {
        return { ok: false, error: 'Personal skills exceed the sync count limit.' };
      }
      const bytes = Buffer.byteLength(content, 'utf8');
      if (totalBytes + bytes > MAX_SKILLS_TOTAL_BYTES) {
        return { ok: false, error: 'Personal skills exceed the sync size limit.' };
      }
      out[id] = content;
      count += 1;
      totalBytes += bytes;
    }
    return { ok: true, value: out };
  }

  private retryPendingSkillRemovals(
    pending: readonly PendingSkillRemoval[],
    remoteSkillsObj: Record<string, string>,
    warnings?: string[],
  ): {
    changed: boolean;
    remaining: PendingSkillRemoval[];
    deferredProtected: PendingSkillRemoval[];
    excludedIds: string[];
    deletedOverwriteIds: string[];
    preserveRemoteIds: string[];
    preserveLocalIds: string[];
  } {
    const library = this.getSkillLibrary();
    if (!library || pending.length === 0) {
      return {
        changed: false,
        remaining: [],
        deferredProtected: [],
        excludedIds: [],
        deletedOverwriteIds: [],
        preserveRemoteIds: [],
        preserveLocalIds: [],
      };
    }
    const root = library.roots.user;
    const enumerated = enumerateUserSkillFilesStrict(root);
    if (!enumerated.ok) {
      // Directory enumeration failed (e.g. unreadable directory): never discard pending
      // removals — retain all entries and exclude them until the directory is readable again.
      warnings?.push(enumerated.error);
      return {
        changed: false,
        remaining: pending.map(entry => ({ ...entry })),
        deferredProtected: [],
        excludedIds: pending.map(entry => entry.id),
        deletedOverwriteIds: [],
        preserveRemoteIds: [],
        preserveLocalIds: [],
      };
    }
    let changed = false;
    let unlinkFailed = false;
    const remaining: PendingSkillRemoval[] = [];
    const deferredProtected: PendingSkillRemoval[] = [];
    const excludedIds: string[] = [];
    const deletedOverwriteIds: string[] = [];
    const preserveRemoteIds: string[] = [];
    const preserveLocalIds: string[] = [];
    for (const entry of pending) {
      if (!SKILL_NAME.test(entry.id)) continue;
      const existingMatches = enumerated.value.filter(item => item.id === entry.id);
      const recreatedInRemote = Object.prototype.hasOwnProperty.call(remoteSkillsObj, entry.id);
      if (existingMatches.length === 0) {
        if (entry.kind === 'overwrite') {
          // User explicitly deleted a skill whose previous overwrite failed: preserve that
          // deletion during reconciliation instead of reinstalling the cloud copy.
          deletedOverwriteIds.push(entry.id);
        } else if (entry.kind === 'ambiguous' && recreatedInRemote) {
          // Ambiguous legacy record with missing local file and present cloud skill: never allow
          // a populated previous baseline to turn absence into a cloud deletion.
          preserveRemoteIds.push(entry.id);
          deferredProtected.push({ ...entry });
        }
        continue;
      }
      let keepEntry = false;
      let excludeId = false;
      for (const match of existingMatches) {
        if (!isSafeRegularPath(match.file, root)) {
          keepEntry = true;
          excludeId = true;
          continue;
        }
        let currentContent: string;
        try {
          currentContent = fs.readFileSync(match.file, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
          // Unreadable file: retain pending removal and keep it excluded until verified.
          keepEntry = true;
          excludeId = true;
          unlinkFailed = true;
          continue;
        }
        if (skillContentHash(currentContent) !== entry.contentHash) {
          // User edited or recreated this skill with new content: never delete it, and let
          // normal reconciliation sync the updated local file.
          continue;
        }
        if (recreatedInRemote) {
          // Peer has this skill ID in cloud while local disk still holds the obsolete
          // failed-to-delete or failed-to-overwrite copy: keep it excluded so the merge adopts
          // the peer's content and overwrites disk (clearing the pending entry once written).
          keepEntry = true;
          excludeId = true;
          continue;
        }
        if (entry.kind !== 'remove') {
          // Only explicit `'remove'` provenance may ever unlink a local file; failed overwrites
          // and ambiguous legacy records must ALSO be protected from three-way `removedByRemote`.
          preserveLocalIds.push(entry.id);
          deferredProtected.push({ ...entry });
          continue;
        }
        try {
          fs.unlinkSync(match.file);
          changed = true;
          if (match.folder) {
            try {
              if (fs.readdirSync(match.folder).length === 0) fs.rmdirSync(match.folder);
            } catch { /* Non-empty or already removed directory. */ }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            keepEntry = true;
            excludeId = true;
            unlinkFailed = true;
          }
        }
      }
      if (keepEntry) remaining.push({ ...entry });
      if (excludeId) excludedIds.push(entry.id);
    }
    if (unlinkFailed) {
      warnings?.push('Could not update all personal skills for sync.');
    }
    return {
      changed,
      remaining,
      deferredProtected,
      excludedIds,
      deletedOverwriteIds,
      preserveRemoteIds,
      preserveLocalIds,
    };
  }

  private applyLocalUserSkills(
    incoming: Record<string, string>,
    previouslySyncedIds: string[],
    allowRemoval: boolean,
    replaceAll = false,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    outcome?: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean },
    preflightLocalSkills?: Readonly<Record<string, string>>,
  ): boolean {
    const library = this.getSkillLibrary();
    if (!library) return false;
    const root = library.roots.user;
    const enumerated = enumerateUserSkillFilesStrict(root);
    if (!enumerated.ok) {
      if (outcome) outcome.enumerationFailed = true;
      warnings?.push(enumerated.error);
      skippedScopes?.add('skills');
      return false;
    }
    let changed = false;
    let writeFailed = false;
    const failedIds: string[] = [];

    for (const [id, content] of Object.entries(incoming)) {
      if (!SKILL_NAME.test(id)) continue;
      if (!parseSkill(content, id, 'user')) continue;
      const existingMatches = enumerated.value.filter(entry => entry.id === id);
      const target = existingMatches[0]?.file || path.join(root, id, 'SKILL.md');
      if (!isSafeRegularPath(target, root)) {
        // Blocked or unusable destination (e.g. ENOTDIR when an extensionless file shares the
        // skill ID, or symlink): treat as a failed installation so the baseline never advances
        // over an uninstalled skill and subsequent pushes never delete the cloud copy.
        writeFailed = true;
        this.activeFailedSkillBaselineIds.add(id);
        if (preflightLocalSkills && Object.prototype.hasOwnProperty.call(preflightLocalSkills, id)) {
          this.activeFailedSkillRemovals.set(id, {
            contentHash: skillContentHash(preflightLocalSkills[id]!),
            kind: 'overwrite',
          });
          this.activeExcludedSkillRemovals.add(id);
        }
        continue;
      }
      let existingContent: string | null = null;
      let existingReadError = false;
      try {
        existingContent = fs.readFileSync(target, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          existingReadError = true;
        }
      }
      if (existingReadError) {
        // Never treat an unreadable existing file as absent (could overwrite user edits).
        // If we have a verified preflight copy, record an overwrite fingerprint so recovery
        // installs cloud content when unchanged while preserving any later user edit.
        writeFailed = true;
        this.activeFailedSkillBaselineIds.add(id);
        if (preflightLocalSkills && Object.prototype.hasOwnProperty.call(preflightLocalSkills, id)) {
          this.activeFailedSkillRemovals.set(id, {
            contentHash: skillContentHash(preflightLocalSkills[id]!),
            kind: 'overwrite',
          });
          this.activeExcludedSkillRemovals.add(id);
        }
        continue;
      }
      // If `id` was an excluded pending-removal/overwrite target, revalidate its fingerprint
      // right before overwriting disk so an intervening local edit is preserved.
      const pendingEntry = this.activeFailedSkillRemovals.get(id);
      if (pendingEntry) {
        if (existingContent === null) {
          if (pendingEntry.kind === 'overwrite') {
            // User explicitly deleted a pending-overwrite skill while sync was in flight: preserve
            // the deletion instead of recreating the file, and flag an intervening edit.
            this.activeFailedSkillRemovals.delete(id);
            this.activeExcludedSkillRemovals.delete(id);
            if (outcome) outcome.preservedIntervening = true;
            continue;
          }
        } else if (skillContentHash(existingContent) !== pendingEntry.contentHash) {
          this.activeFailedSkillRemovals.delete(id);
          this.activeExcludedSkillRemovals.delete(id);
          if (outcome) outcome.preservedIntervening = true;
          continue;
        }
      } else if (preflightLocalSkills !== undefined) {
        // Verify final disk content still matches the preflight snapshot (including expected
        // absence) so a user edit or newly created skill between preflight and commit is never
        // overwritten.
        const preflightContent = Object.prototype.hasOwnProperty.call(preflightLocalSkills, id)
          ? preflightLocalSkills[id]!
          : null;
        if (existingContent !== preflightContent) {
          if (outcome) outcome.preservedIntervening = true;
          continue;
        }
      }
      if (existingContent === content) {
        // Content already matches cloud (e.g. peer recreated skill with identical text).
        this.activeFailedSkillRemovals.delete(id);
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const temporary = path.join(path.dirname(target), `.skill-sync-${randomUUID()}.tmp`);
        let mode = 0o600;
        try { mode = fs.statSync(target).mode & 0o777; } catch { /* New file. */ }
        try {
          fs.writeFileSync(temporary, content, { flag: 'wx', mode });
          fs.renameSync(temporary, target);
        } finally {
          fs.rmSync(temporary, { force: true });
        }
        changed = true;
        // Overwriting an obsolete failed-to-delete skill with peer's recreated content clears its
        // pending removal entry so subsequent syncs treat it as a normal synced skill.
        this.activeFailedSkillRemovals.delete(id);
      } catch {
        writeFailed = true;
        this.activeFailedSkillBaselineIds.add(id);
        if (existingContent !== null) {
          // Record the unchanged local file's overwrite fingerprint independently of `replaceAll`
          // so retry installs the accepted cloud copy when unchanged while preserving user edits.
          this.activeFailedSkillRemovals.set(id, {
            contentHash: skillContentHash(existingContent),
            kind: 'overwrite',
          });
          this.activeExcludedSkillRemovals.add(id);
        }
      }
    }

    if (allowRemoval || replaceAll) {
      const incomingSet = new Set(Object.keys(incoming));
      const removalIds = replaceAll
        ? [...new Set(enumerated.value.map(entry => entry.id).filter(id => SKILL_NAME.test(id)))]
        : previouslySyncedIds;
      for (const oldId of removalIds) {
        if (incomingSet.has(oldId)) continue;
        const existingMatches = enumerated.value.filter(entry => entry.id === oldId);
        let failedContentHash: string | null = null;
        for (const match of existingMatches) {
          if (!isSafeRegularPath(match.file, root)) {
            writeFailed = true;
            this.activeFailedSkillBaselineIds.add(oldId);
            continue;
          }
          if (preflightLocalSkills !== undefined && !Object.prototype.hasOwnProperty.call(preflightLocalSkills, oldId)) {
            // Skill appeared on disk after preflight enumeration: preserve it instead of deleting!
            if (outcome) outcome.preservedIntervening = true;
            continue;
          }
          let contentHash: string | null = null;
          try {
            contentHash = skillContentHash(fs.readFileSync(match.file, 'utf8'));
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
            // Non-ENOENT read error (e.g. EACCES): NEVER fall through to unlinkSync on an
            // unreadable file. Record verified preflight fingerprint if available so recovery
            // removes the obsolete file instead of resurrecting it in cloud.
            writeFailed = true;
            this.activeFailedSkillBaselineIds.add(oldId);
            if (preflightLocalSkills && Object.prototype.hasOwnProperty.call(preflightLocalSkills, oldId)) {
              this.activeFailedSkillRemovals.set(oldId, {
                contentHash: skillContentHash(preflightLocalSkills[oldId]!),
                kind: 'remove',
              });
              this.activeExcludedSkillRemovals.add(oldId);
            }
            continue;
          }
          const expectedContent = preflightLocalSkills?.[oldId];
          if (expectedContent !== undefined && contentHash !== skillContentHash(expectedContent)) {
            if (outcome) outcome.preservedIntervening = true;
            continue;
          }
          try {
            fs.unlinkSync(match.file);
            changed = true;
            if (match.folder) {
              try {
                if (fs.readdirSync(match.folder).length === 0) fs.rmdirSync(match.folder);
              } catch { /* Non-empty or already removed directory. */ }
            }
          } catch (error) {
            // Ignore only ENOENT (already removed). Record the exact skill ID + content hash
            // in pendingSkillRemovals so future retries delete ONLY an unchanged obsolete file
            // and never touch newly edited or recreated local skills.
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              failedContentHash = contentHash ?? failedContentHash;
              if (!failedIds.includes(oldId)) failedIds.push(oldId);
            }
          }
        }
        if (failedContentHash) {
          this.activeFailedSkillRemovals.set(oldId, {
            contentHash: failedContentHash,
            kind: 'remove',
          });
          this.activeExcludedSkillRemovals.add(oldId);
        }
      }
    }

    if (writeFailed) {
      if (outcome) outcome.writeFailed = true;
      warnings?.push('Could not update all personal skills for sync.');
      skippedScopes?.add('skills');
    }

    if (failedIds.length > 0 && !writeFailed) {
      warnings?.push('Could not update all personal skills for sync.');
    }

    return changed;
  }

  private async fetchCloudSnapshot(clerkToken: string): Promise<RelaySettingsSyncSnapshot> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${response.status}).`), { statusCode: 502 });
    }
    const data = await response.json() as Partial<RelaySettingsSyncSnapshot>;
    return {
      version: typeof data.version === 'number' ? data.version : 0,
      clearGeneration: typeof data.clearGeneration === 'number' && Number.isInteger(data.clearGeneration) && data.clearGeneration >= 0 ? data.clearGeneration : 0,
      payload: data.payload && typeof data.payload === 'object' ? data.payload as Record<string, unknown> : null,
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
      updatedByDevice: typeof data.updatedByDevice === 'string' ? data.updatedByDevice : null,
    };
  }

  private async pushCloudSnapshot(
    clerkToken: string,
    body: {
      expectedVersion: number;
      updatedByDevice: string;
      payload: CloudSettingsSyncPayload;
    },
  ): Promise<
    | { ok: true; version: number; clearGeneration: number; updatedAt: string; updatedByDevice: string | null }
    | { ok: false; conflict: RelaySettingsSyncSnapshot }
  > {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 409) {
      const data = await response.json().catch(() => ({})) as Partial<RelaySettingsSyncSnapshot>;
      return {
        ok: false,
        conflict: {
          version: typeof data.version === 'number' ? data.version : 0,
          clearGeneration: typeof data.clearGeneration === 'number' && Number.isInteger(data.clearGeneration) && data.clearGeneration >= 0
            ? data.clearGeneration
            : 0,
          payload: data.payload && typeof data.payload === 'object' ? data.payload as Record<string, unknown> : null,
          updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
          updatedByDevice: typeof data.updatedByDevice === 'string' ? data.updatedByDevice : null,
        },
      };
    }
    if (response.status === 413) {
      throw Object.assign(new Error('Synced settings exceed the cloud size limit (512 KB).'), { statusCode: 413 });
    }
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${response.status}).`), { statusCode: 502 });
    }
    const data = await response.json() as { version: number; clearGeneration?: number; updatedAt: string; updatedByDevice: string | null };
    return {
      ok: true,
      version: data.version,
      clearGeneration: typeof data.clearGeneration === 'number' && Number.isInteger(data.clearGeneration) && data.clearGeneration >= 0 ? data.clearGeneration : 0,
      updatedAt: data.updatedAt,
      updatedByDevice: data.updatedByDevice ?? null,
    };
  }

  private buildPayloadForPush(
    baseRemote: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    preserveRemoteIfLocalEmpty: boolean,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
  ): CloudSettingsSyncPayload {
    const next: CloudSettingsSyncPayload = { ...baseRemote, schemaVersion: 1 };

    if (scopes.preferences && !excludedScopes?.has('preferences')) {
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : undefined;
      const localServer = this.readLocalServerPreferences();
      next.preferences = {
        client: localClient ?? baseRemote.preferences?.client ?? {},
        server: localServer,
      };
    }
    if (scopes.shortcuts && !excludedScopes?.has('shortcuts')) {
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : undefined;
      next.shortcuts = {
        client: localClient ?? baseRemote.shortcuts?.client ?? {},
      };
    }
    if (scopes.quickNotes && !excludedScopes?.has('quickNotes')) {
      if (
        preserveRemoteIfLocalEmpty
        && baseRemote.quickNotes !== undefined
        && baseRemote.quickNotes !== null
        && !validateQuickNotes(baseRemote.quickNotes)
      ) {
        warnings?.push('Quick notes exceed the sync limit.');
        skippedScopes?.add('quickNotes');
      } else {
        const localQuickNotes = this.readLocalQuickNotes();
        if (localQuickNotes !== undefined) {
          const valid = validateQuickNotes(localQuickNotes);
          if (!valid) {
            warnings?.push('Quick notes exceed the sync limit.');
            skippedScopes?.add('quickNotes');
          } else {
            next.quickNotes = valid;
          }
        } else if (!preserveRemoteIfLocalEmpty && Object.prototype.hasOwnProperty.call(baseRemote, 'quickNotes')) {
          next.quickNotes = null;
        }
      }
    }
    if (scopes.memory && !excludedScopes?.has('memory')) {
      const localMemoryRes = this.readLocalMemory();
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
        skippedScopes?.add('memory');
      } else if (localMemoryRes.value || !preserveRemoteIfLocalEmpty || !baseRemote.memory) {
        next.memory = localMemoryRes.value;
      }
    }
    if (scopes.skills && !excludedScopes?.has('skills')) {
      const remoteSkillsValidMap =
        preserveRemoteIfLocalEmpty
        && baseRemote.skills
        && typeof baseRemote.skills === 'object'
        && !Array.isArray(baseRemote.skills)
          ? baseRemote.skills
          : null;
      const remoteSkillsCheck = preserveRemoteIfLocalEmpty && baseRemote.skills !== undefined
        ? (remoteSkillsValidMap ? validateMergedSkills(remoteSkillsValidMap) : { ok: false as const, error: 'Could not read all personal skills for sync.' })
        : null;
      if (remoteSkillsCheck && !remoteSkillsCheck.ok) {
        warnings?.push(remoteSkillsCheck.error);
        skippedScopes?.add('skills');
      } else {
        const localSkillsRes = this.readLocalUserSkills();
        if (!localSkillsRes.ok) {
          warnings?.push(localSkillsRes.error);
          skippedScopes?.add('skills');
        } else {
          const candidateSkills: Record<string, string> = preserveRemoteIfLocalEmpty && remoteSkillsValidMap
            ? { ...remoteSkillsValidMap, ...localSkillsRes.value }
            : { ...localSkillsRes.value };
          if (baseRemote.skills && typeof baseRemote.skills === 'object' && !Array.isArray(baseRemote.skills)) {
            for (const id of this.activeExcludedSkillRemovals) {
              if (Object.prototype.hasOwnProperty.call(baseRemote.skills, id)) {
                candidateSkills[id] = baseRemote.skills[id]!;
              }
            }
          }
          const checkedSkills = validateMergedSkills(candidateSkills);
          if (!checkedSkills.ok) {
            warnings?.push(checkedSkills.error);
            skippedScopes?.add('skills');
          } else {
            next.skills = checkedSkills.value;
          }
        }
      }
    }

    return next;
  }

  private resolveActivityProjectName(event: ActivityEventRow, projectNames?: ReadonlyMap<string, string>): string | null {
    if (event.projectId) {
      const fromMap = projectNames?.get(event.projectId);
      if (fromMap) return fromMap;
      if (!projectNames) {
        const found = this.getStore()?.projects().find(p => p.id === event.projectId)?.name;
        if (found) return found;
      }
    }
    return typeof event.data?.projectName === 'string' && event.data.projectName.trim()
      ? event.data.projectName.trim()
      : null;
  }

  private activityEventFingerprint(
    event: ActivityEventRow,
    projectNames?: ReadonlyMap<string, string>,
    source: 'local' | 'remote' = 'local',
  ): string {
    const projectName = source === 'remote'
      ? (typeof event.data?.projectName === 'string' && event.data.projectName.trim()
        ? event.data.projectName.trim()
        : null)
      : this.resolveActivityProjectName(event, projectNames);
    return canonicalStringify({
      at: Math.round(event.at),
      kind: event.kind,
      projectId: event.projectId ?? null,
      taskId: event.taskId ?? null,
      agent: event.agent ?? null,
      model: event.model ?? null,
      undoneAt: event.undoneAt === null ? null : Math.round(event.undoneAt),
      data: sanitizeActivityDataForSync(event.kind, event.data, projectName),
    });
  }

  private async pullCloudActivityPage(
    clerkToken: string,
    afterSeq: number,
    limit: number,
  ): Promise<RelayActivityPullResponse | null> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(
      `${relayUrl}/v1/client/activity-sync?afterSeq=${encodeURIComponent(String(afterSeq))}&limit=${encodeURIComponent(String(limit))}`,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${clerkToken}`,
          accept: 'application/json',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(25_000),
      },
    );
    if (response.status === 404) return null;
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Activity sync failed (${response.status}).`), { statusCode: 502 });
    }
    const raw = await response.json().catch(() => ({})) as Partial<RelayActivityPullResponse>;
    return {
      events: Array.isArray(raw.events) ? raw.events : [],
      nextSeq: typeof raw.nextSeq === 'number' && Number.isFinite(raw.nextSeq) ? raw.nextSeq : afterSeq,
      hasMore: Boolean(raw.hasMore),
      totalCount: typeof raw.totalCount === 'number' && Number.isFinite(raw.totalCount) ? raw.totalCount : 0,
    };
  }

  private async pushCloudActivityBatch(
    clerkToken: string,
    events: Array<{
      key: string;
      at: number;
      kind: string;
      projectId: string | null;
      projectName: string | null;
      taskId: string | null;
      agent: string | null;
      model: string | null;
      undoneAt: number | null;
      data: Record<string, unknown>;
    }>,
    expectedClearGeneration?: number,
  ): Promise<{ accepted: number; latestSeq: number; conflict?: false } | { conflict: true } | null> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/activity-sync`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        deviceLabel: this.getDeviceLabel(),
        ...(expectedClearGeneration !== undefined ? { expectedClearGeneration } : {}),
        events,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 404) return null;
    if (response.status === 409) return { conflict: true };
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Activity sync failed (${response.status}).`), { statusCode: 502 });
    }
    const raw = await response.json().catch(() => ({})) as { accepted?: number; latestSeq?: number };
    return {
      accepted: typeof raw.accepted === 'number' ? raw.accepted : events.length,
      latestSeq: typeof raw.latestSeq === 'number' ? raw.latestSeq : 0,
    };
  }

  private async syncActivityIncremental(
    clerkToken: string,
    file: StoredSyncFile,
    accountId: string,
    pushLocal: boolean,
    isStale: () => boolean,
    expectedClearGeneration?: number,
  ): Promise<{ activityLastSeq: number; importedCount: number; pushedCount: number; cloudCleared: boolean }> {
    const store = this.getStore();
    if (!file.scopes.statistics || !store || isStale()) {
      return { activityLastSeq: file.activityLastSeq, importedCount: 0, pushedCount: 0, cloudCleared: false };
    }
    const projectNames = new Map<string, string>(
      store.projects().map(project => [project.id, project.name]),
    );
    const fp = (event: ActivityEventRow, source: 'local' | 'remote' = 'local') =>
      this.activityEventFingerprint(event, projectNames, source);

    // 1. Pull all new/updated events incrementally in pages of ACTIVITY_SYNC_BATCH_SIZE.
    let cursor = file.activityLastSeq;
    let importedCount = 0;
    const MAX_ACTIVITY_PAGES = 200;
    const isCancelled = () => isStale() || Boolean(this.isSignOutLocked?.());
    for (let pageIndex = 0; pageIndex < MAX_ACTIVITY_PAGES; pageIndex += 1) {
      if (isCancelled()) return { activityLastSeq: cursor, importedCount, pushedCount: 0, cloudCleared: false };
      const page = await this.pullCloudActivityPage(clerkToken, cursor, ACTIVITY_SYNC_BATCH_SIZE);
      if (!page || isCancelled()) {
        return { activityLastSeq: cursor, importedCount, pushedCount: 0, cloudCleared: false };
      }
      if (page.events.length > 0) {
        const rows: ActivityEventRow[] = [];
        for (const wire of page.events) {
          if (!VALID_ACTIVITY_KINDS.has(wire.kind as ActivityEventKind)) continue;
          if (typeof wire.key !== 'string' || !wire.key.trim()) continue;
          if (typeof wire.at !== 'number' || !Number.isFinite(wire.at)) continue;
          if (wire.undoneAt !== null && wire.undoneAt !== undefined && (typeof wire.undoneAt !== 'number' || !Number.isFinite(wire.undoneAt))) continue;
          const data: Record<string, unknown> =
            wire.data && typeof wire.data === 'object' && !Array.isArray(wire.data)
              ? { ...wire.data }
              : {};
          if (wire.projectName && typeof data.projectName !== 'string') {
            data.projectName = wire.projectName;
          }
          rows.push({
            key: wire.key,
            at: wire.at,
            kind: wire.kind as ActivityEventKind,
            projectId: typeof wire.projectId === 'string' ? wire.projectId : null,
            taskId: typeof wire.taskId === 'string' ? wire.taskId : null,
            agent: typeof wire.agent === 'string' ? wire.agent : null,
            model: typeof wire.model === 'string' ? wire.model : null,
            undoneAt: wire.undoneAt === null || wire.undoneAt === undefined ? null : wire.undoneAt,
            data,
          });
        }
        importedCount += store.importSyncedActivityEvents(rows, fp, accountId);
      }
      if (page.nextSeq <= cursor) break;
      cursor = page.nextSeq;
      if (!page.hasMore || page.events.length === 0) break;
    }

    // 2. Push locally unsynced events in batches of ACTIVITY_SYNC_BATCH_SIZE (zero total cap!).
    // Note: never jump `cursor` to `res.latestSeq` here — another device may have written events
    // between our last pull and this push; leaving `cursor` at the last pulled `nextSeq` ensures
    // those concurrent events are picked up on the next pull while our own events deduplicate cleanly.
    let pushedCount = 0;
    if (pushLocal && !isCancelled()) {
      const unsynced = store.unsyncedActivityEvents(fp, accountId);
      for (let i = 0; i < unsynced.length; i += ACTIVITY_SYNC_BATCH_SIZE) {
        if (isCancelled()) break;
        const slice = unsynced.slice(i, i + ACTIVITY_SYNC_BATCH_SIZE);
        const batch = slice.map(({ event }) => {
          const projectName =
            (event.projectId ? projectNames.get(event.projectId) : undefined) ??
            (typeof event.data?.projectName === 'string' ? event.data.projectName : null);
          return {
            key: event.key,
            at: event.at,
            kind: event.kind,
            projectId: event.projectId ?? null,
            projectName: projectName ?? null,
            taskId: event.taskId ?? null,
            agent: event.agent ?? null,
            model: event.model ?? null,
            undoneAt: event.undoneAt ?? null,
            data: sanitizeActivityDataForSync(event.kind, event.data, projectName ?? null),
          };
        });
        const res = await this.pushCloudActivityBatch(clerkToken, batch, expectedClearGeneration);
        if (!res || isCancelled()) break;
        if (res.conflict) {
          return { activityLastSeq: cursor, importedCount, pushedCount, cloudCleared: true };
        }
        // Revalidate against fresh project metadata so a rename/removal during the upload
        // never acknowledges stale project names as synced.
        const latestProjectNames = new Map<string, string>(
          store.projects().map(project => [project.id, project.name]),
        );
        const latestFp = (event: ActivityEventRow) => this.activityEventFingerprint(event, latestProjectNames, 'local');
        store.markActivitySynced(slice.map(({ event, fingerprint }) => ({ key: event.key, fingerprint })), latestFp, accountId);
        pushedCount += res.accepted;
      }
    }

    return { activityLastSeq: cursor, importedCount, pushedCount, cloudCleared: false };
  }

  private async deleteCloudSnapshot(clerkToken: string): Promise<void> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${response.status}).`), { statusCode: 502 });
    }
  }

  async previewCloud(clerkToken: string, options?: { expectedUserId?: string }): Promise<CloudSyncPreview> {
    if (!clerkToken) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    const accountId = this.resolveAccountId(clerkToken);
    this.assertSyncAccountAllowed?.(accountId, {
      expectedUserId: options?.expectedUserId,
      strictActiveSync: true,
    });
    const remote = await this.fetchCloudSnapshot(clerkToken);
    this.assertSyncAccountAllowed?.(accountId, {
      expectedUserId: options?.expectedUserId,
      strictActiveSync: true,
    });
    let hasCloudData = remote.version > 0 && Boolean(remote.payload);
    if (!hasCloudData) {
      const activityPeek = await this.pullCloudActivityPage(clerkToken, 0, 1).catch(() => null);
      if (activityPeek && activityPeek.totalCount > 0) {
        hasCloudData = true;
      }
    }
    return {
      hasCloudData,
      version: remote.version,
      clearGeneration: remote.clearGeneration ?? 0,
      updatedAt: remote.updatedAt,
      updatedByDevice: remote.updatedByDevice,
    };
  }

  async clearCloud(clerkToken: string, options?: { expectedUserId?: string }): Promise<ConnectSettingsSyncState> {
    const generation = this.syncGeneration;
    return this.serial(async () => {
      if (this.syncGeneration !== generation) {
        throw Object.assign(
          new Error('Sync settings changed while clearing cloud data. Try again.'),
          { statusCode: 409 },
        );
      }
      if (!clerkToken) {
        throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
      }
      const accountId = this.resolveAccountId(clerkToken);
      this.assertSyncAccountAllowed?.(accountId, {
        expectedUserId: options?.expectedUserId,
        strictActiveSync: true,
      });
      // Single atomic Relay DELETE clears settings tombstone, advances clearGeneration,
      // and deletes synced activity events in one Postgres transaction.
      await this.deleteCloudSnapshot(clerkToken);
      this.assertSyncAccountAllowed?.(accountId, {
        expectedUserId: options?.expectedUserId,
        strictActiveSync: true,
      });
      return this.resetSyncCursor();
    });
  }

  private captureLocalDiskSnapshot(): LocalDiskSnapshot {
    return {
      serverPrefs: this.readLocalServerPreferences(),
      quickNotes: this.readLocalQuickNotes(),
      memory: this.readLocalMemory(),
      skills: this.readLocalUserSkills(),
    };
  }

  /**
   * Commits an accepted merged cloud payload to local disk ONLY for scopes/entries that were not
   * concurrently edited locally while the upload was in flight. Any intervening local edit is
   * preserved untouched on disk and flagged so a follow-up sync reconciles it cleanly.
   */
  private commitAcceptedMergeToDisk(
    accepted: CloudSettingsSyncPayload,
    prePutLocal: LocalDiskSnapshot,
    scopes: ConnectSettingsSyncScopes,
    skippedScopes: Set<SnapshotScopeKey>,
    removedSkillIds: readonly string[],
    warnings?: string[],
    partialWriteScopes?: Set<SnapshotScopeKey>,
    initialMergeRemoteMemory?: string,
    recoveredMemoryReconcile?: RecoveredMemoryReconcile,
    positionalBaseText?: string,
    positionalRemoteText?: string,
  ): { serverChanged: boolean; hasInterveningLocalEdits: boolean } {
    let serverChanged = false;
    let hasInterveningLocalEdits = false;

    if (scopes.preferences && !skippedScopes.has('preferences') && accepted.preferences) {
      const store = this.getStore();
      const currentServer = this.readLocalServerPreferences();
      let prefChanged = false;
      for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
        const prev = Object.prototype.hasOwnProperty.call(prePutLocal.serverPrefs, key)
          ? prePutLocal.serverPrefs[key]
          : undefined;
        const curr = Object.prototype.hasOwnProperty.call(currentServer, key)
          ? currentServer[key]
          : undefined;
        if (canonicalStringify(curr) !== canonicalStringify(prev)) {
          hasInterveningLocalEdits = true;
          continue;
        }
        const nextVal = Object.prototype.hasOwnProperty.call(accepted.preferences.server, key)
          ? accepted.preferences.server[key]
          : undefined;
        if (store && canonicalStringify(curr) !== canonicalStringify(nextVal)) {
          store.savePreference(key, nextVal);
          prefChanged = true;
        }
      }
      if (prefChanged) {
        serverChanged = true;
        this.onServerPreferencesChanged?.();
      }
    }

    if (scopes.quickNotes && !skippedScopes.has('quickNotes') && Object.prototype.hasOwnProperty.call(accepted, 'quickNotes')) {
      const currentNotes = this.readLocalQuickNotes();
      if (canonicalStringify(currentNotes) !== canonicalStringify(prePutLocal.quickNotes)) {
        // Merge intervening local quick-note edits per ID against the pre-PUT snapshot so
        // unrelated peer additions in `accepted.quickNotes` are applied locally instead of being
        // dropped and deleted on the follow-up push.
        const mergedIntervening = mergeThreeWayQuickNotes(
          prePutLocal.quickNotes ?? null,
          currentNotes ?? null,
          accepted.quickNotes ?? null,
          true,
        );
        if (mergedIntervening.ok) {
          if (this.applyLocalQuickNotes(mergedIntervening.value)) serverChanged = true;
          hasInterveningLocalEdits = true;
        } else {
          warnings?.push(mergedIntervening.error);
          skippedScopes.add('quickNotes');
        }
      } else if (this.applyLocalQuickNotes(accepted.quickNotes)) {
        serverChanged = true;
      }
    }

    if (scopes.memory && !skippedScopes.has('memory') && typeof accepted.memory === 'string') {
      const acceptedReconciledMeta = recoveredMemoryReconcile
        ? {
            ...recoveredMemoryReconcile,
            ...(recoveredMemoryReconcile.acceptedLocal !== undefined
              ? { acceptedLocal: recoveredMemoryReconcile.acceptedLocal }
              : recoveredMemoryReconcile.localBeforeReconcile
                ? { acceptedLocal: recoveredMemoryReconcile.localBeforeReconcile }
                : {}),
          }
        : undefined;
      const hasPositionalMeta = positionalBaseText !== undefined && positionalRemoteText !== undefined;
      const positionalFields = hasPositionalMeta
        ? { positionalBaseText, positionalRemoteText }
        : {};
      const hadIndependentRemoteContribution = Boolean(
        prePutLocal.memory.ok
        && (
          (hasPositionalMeta && hasUnseenPositionalPeerUnits(prePutLocal.memory.value, positionalBaseText!, positionalRemoteText!))
          || (
            initialMergeRemoteMemory
            && prePutLocal.memory.value !== initialMergeRemoteMemory
            && (
              !containsMemoryBlock(prePutLocal.memory.value, initialMergeRemoteMemory)
              || hasUnseenUnitOccurrences(prePutLocal.memory.value, accepted.memory)
            )
          )
        ),
      );
      const removedPeerCounts = new Map<string, number>();
      if (recoveredMemoryReconcile?.installedRemote) {
        const tentativePeerCounts = computeTentativePeerCounts(recoveredMemoryReconcile);
        const acceptedCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(accepted.memory)));
        for (const [key, peerCount] of tentativePeerCounts) {
          const acceptedCount = acceptedCounts.get(key) ?? 0;
          const missing = Math.max(0, peerCount - acceptedCount);
          if (missing > 0) removedPeerCounts.set(key, missing);
        }
      }
      const textContainsRemovedPeer = (text: string): boolean => {
        if (removedPeerCounts.size === 0) return false;
        const textCounts = countUnitKeys(tokenizeMemoryDocument(splitMemoryLines(text)));
        for (const key of removedPeerCounts.keys()) {
          if ((textCounts.get(key) ?? 0) > 0) return true;
        }
        return false;
      };
      const currentMemory = this.readLocalMemory();
      if (!currentMemory.ok) {
        warnings?.push(currentMemory.error);
        skippedScopes.add('memory');
        if (prePutLocal.memory.ok) {
          this.activePendingMemoryCommit = {
            targetText: accepted.memory,
            localHash: skillContentHash(prePutLocal.memory.value),
            provenance: 'cloud-accepted',
            ...(hadIndependentRemoteContribution && initialMergeRemoteMemory
              ? { remoteContribution: initialMergeRemoteMemory }
              : {}),
            ...positionalFields,
            ...(acceptedReconciledMeta ? { reconciled: { ...acceptedReconciledMeta } } : {}),
          };
          partialWriteScopes?.add('memory');
        }
      } else if (!prePutLocal.memory.ok) {
        warnings?.push(prePutLocal.memory.error);
        skippedScopes.add('memory');
      } else if (currentMemory.value !== prePutLocal.memory.value) {
        // If a recovery retry removed or replaced previously installed tentative peer units
        // while the user edited disk during Attempt 2, strip ONLY the removed peer unit
        // occurrences so surviving peer rules (e.g. `P2`) and user edits to them (`P2_EDIT`)
        // stay intact while peer-deleted units (`P1`) are never resurrected.
        const removedTentativePeer = textContainsRemovedPeer(currentMemory.value);
        const cleanedCurrent = removedTentativePeer
          ? stripUnitOccurrencesFromText(currentMemory.value, removedPeerCounts)
          : currentMemory.value;
        const effectiveRemoteToApply = initialMergeRemoteMemory || '';
        const orderedInterveningMerge =
          !removedTentativePeer && cleanedCurrent !== ''
            ? (
                (prePutLocal.memory.value !== '' && accepted.memory !== prePutLocal.memory.value
                  ? mergeConcurrentMemoryAdditions(prePutLocal.memory.value, cleanedCurrent, accepted.memory)
                  : null)
                ?? (hasPositionalMeta
                  ? mergeConcurrentMemoryAdditions(positionalBaseText!, cleanedCurrent, positionalRemoteText!)
                  : null)
              )
            : null;
        const orderedAddsNewRemote = Boolean(
          orderedInterveningMerge && orderedInterveningMerge.combined !== currentMemory.value,
        );
        const needsRemoteReapply = Boolean(
          hadIndependentRemoteContribution
          && effectiveRemoteToApply
          && (cleanedCurrent !== '' || removedTentativePeer)
          && cleanedCurrent !== effectiveRemoteToApply
          && (
            hasPositionalMeta
              ? hasUnseenPositionalPeerUnits(cleanedCurrent, positionalBaseText!, positionalRemoteText!)
              : !containsMemoryBlock(cleanedCurrent, effectiveRemoteToApply)
          ),
        );
        if (removedTentativePeer || needsRemoteReapply || orderedAddsNewRemote) {
          const remerged = orderedAddsNewRemote && orderedInterveningMerge
            ? orderedInterveningMerge.combined
            : needsRemoteReapply && effectiveRemoteToApply
              ? combineRemoteAndLocalMemory(effectiveRemoteToApply, cleanedCurrent).combined
              : cleanedCurrent;
          if (Buffer.byteLength(remerged, 'utf8') > MAX_MEMORY_BYTES) {
            warnings?.push('Personal memory exceeds the sync size limit.');
            this.activePendingMemoryCommit = {
              targetText: accepted.memory,
              localHash: skillContentHash(prePutLocal.memory.value),
              provenance: 'cloud-accepted',
              ...(effectiveRemoteToApply ? { remoteContribution: effectiveRemoteToApply } : {}),
              ...positionalFields,
              ...(removedTentativePeer && acceptedReconciledMeta ? { reconciled: { ...acceptedReconciledMeta } } : {}),
            };
            skippedScopes.add('memory');
            partialWriteScopes?.add('memory');
            hasInterveningLocalEdits = true;
          } else {
            const memOutcome = remerged === currentMemory.value
              ? 'unchanged'
              : this.tryApplyLocalMemory(remerged, warnings, skippedScopes, currentMemory.value, {
                  provenance: 'local-merge',
                  baselineText: accepted.memory,
                  ...((needsRemoteReapply || orderedAddsNewRemote) && effectiveRemoteToApply ? { remoteContribution: effectiveRemoteToApply } : {}),
                  ...positionalFields,
                  ...(removedTentativePeer && acceptedReconciledMeta ? { reconciled: { ...acceptedReconciledMeta } } : {}),
                });
            if (memOutcome === 'written') {
              serverChanged = true;
              hasInterveningLocalEdits = true;
            } else if (memOutcome === 'intervening') {
              hasInterveningLocalEdits = true;
              const afterMem = this.readLocalMemory();
              const stillNeedsRemote = Boolean(
                (needsRemoteReapply || orderedAddsNewRemote)
                && (
                  !afterMem.ok
                  || (
                    afterMem.value !== ''
                    && (
                      hasPositionalMeta
                        ? hasUnseenPositionalPeerUnits(afterMem.value, positionalBaseText!, positionalRemoteText!)
                        : Boolean(effectiveRemoteToApply && afterMem.value !== effectiveRemoteToApply && !containsMemoryBlock(afterMem.value, effectiveRemoteToApply))
                    )
                  )
                ),
              );
              const stillHasRemovedPeer = Boolean(
                removedTentativePeer && (!afterMem.ok || textContainsRemovedPeer(afterMem.value)),
              );
              if (stillNeedsRemote || stillHasRemovedPeer) {
                this.activePendingMemoryCommit = {
                  targetText: accepted.memory,
                  localHash: skillContentHash(prePutLocal.memory.value),
                  provenance: 'cloud-accepted',
                  ...(effectiveRemoteToApply ? { remoteContribution: effectiveRemoteToApply } : {}),
                  ...positionalFields,
                  ...(removedTentativePeer && acceptedReconciledMeta ? { reconciled: { ...acceptedReconciledMeta } } : {}),
                };
                skippedScopes.add('memory');
                partialWriteScopes?.add('memory');
              }
            } else {
              this.activePendingMemoryCommit = {
                targetText: accepted.memory,
                localHash: skillContentHash(prePutLocal.memory.value),
                provenance: 'cloud-accepted',
                ...(effectiveRemoteToApply ? { remoteContribution: effectiveRemoteToApply } : {}),
                ...positionalFields,
                ...(removedTentativePeer && acceptedReconciledMeta ? { reconciled: { ...acceptedReconciledMeta } } : {}),
              };
              skippedScopes.add('memory');
              partialWriteScopes?.add('memory');
              hasInterveningLocalEdits = true;
            }
          }
        } else {
          hasInterveningLocalEdits = true;
        }
      } else {
        const memOutcome = this.tryApplyLocalMemory(accepted.memory, warnings, skippedScopes, prePutLocal.memory.value, {
          provenance: 'cloud-accepted',
          ...(hadIndependentRemoteContribution && initialMergeRemoteMemory
            ? { remoteContribution: initialMergeRemoteMemory }
            : {}),
          ...positionalFields,
          ...(acceptedReconciledMeta ? { reconciled: { ...acceptedReconciledMeta } } : {}),
        });
        if (memOutcome === 'written') {
          serverChanged = true;
        } else if (memOutcome === 'intervening') {
          hasInterveningLocalEdits = true;
          const afterMem = this.readLocalMemory();
          const stillNeedsRemote = Boolean(
            hadIndependentRemoteContribution
            && (
              !afterMem.ok
              || (
                afterMem.value !== ''
                && (
                  hasPositionalMeta
                    ? hasUnseenPositionalPeerUnits(afterMem.value, positionalBaseText!, positionalRemoteText!)
                    : Boolean(initialMergeRemoteMemory && afterMem.value !== initialMergeRemoteMemory && !containsMemoryBlock(afterMem.value, initialMergeRemoteMemory))
                )
              )
            ),
          );
          const stillHasRemovedPeer = Boolean(
            removedPeerCounts.size > 0 && (!afterMem.ok || textContainsRemovedPeer(afterMem.value)),
          );
          if (stillNeedsRemote || stillHasRemovedPeer) {
            this.activePendingMemoryCommit = {
              targetText: accepted.memory,
              localHash: skillContentHash(prePutLocal.memory.value),
              provenance: 'cloud-accepted',
              ...(hadIndependentRemoteContribution && initialMergeRemoteMemory ? { remoteContribution: initialMergeRemoteMemory } : {}),
              ...positionalFields,
              ...(stillHasRemovedPeer && acceptedReconciledMeta ? { reconciled: { ...acceptedReconciledMeta } } : {}),
            };
            skippedScopes.add('memory');
            partialWriteScopes?.add('memory');
          }
        } else if (memOutcome === 'failed') {
          partialWriteScopes?.add('memory');
        }
      }
    }

    if (scopes.skills && !skippedScopes.has('skills') && accepted.skills) {
      const currentSkills = this.readLocalUserSkills();
      if (!currentSkills.ok) {
        warnings?.push(currentSkills.error);
        skippedScopes.add('skills');
      } else if (!prePutLocal.skills.ok) {
        warnings?.push(prePutLocal.skills.error);
        skippedScopes.add('skills');
      } else {
        const prevSkills = prePutLocal.skills.value;
        const currSkills = currentSkills.value;
        const safeIncoming: Record<string, string> = {};
        for (const [id, content] of Object.entries(accepted.skills)) {
          if (currSkills[id] !== prevSkills[id]) {
            hasInterveningLocalEdits = true;
            continue;
          }
          safeIncoming[id] = content;
        }
        for (const id of Object.keys(currSkills)) {
          if (!Object.prototype.hasOwnProperty.call(prevSkills, id)) {
            hasInterveningLocalEdits = true;
          }
        }
        const safeRemovals: string[] = [];
        for (const id of removedSkillIds) {
          if (currSkills[id] !== prevSkills[id]) {
            hasInterveningLocalEdits = true;
            continue;
          }
          safeRemovals.push(id);
        }
        const skillOutcome: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean } = {};
        if (this.applyLocalUserSkills(safeIncoming, safeRemovals, safeRemovals.length > 0, false, warnings, skippedScopes, skillOutcome, prevSkills)) {
          serverChanged = true;
        }
        if (skillOutcome.preservedIntervening) {
          hasInterveningLocalEdits = true;
        }
        if (skillOutcome.writeFailed && !skillOutcome.enumerationFailed) {
          partialWriteScopes?.add('skills');
        }
      }
    }

    return { serverChanged, hasInterveningLocalEdits };
  }

  private applyRemotePayload(
    remotePayload: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    previouslySyncedSkillIds: string[],
    allowSkillRemoval: boolean,
    replaceAllSkills = false,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
    partialWriteScopes?: Set<SnapshotScopeKey>,
  ): { appliedClientSettings: Record<string, string | null> | null; serverChanged: boolean; syncedSkillIds: string[]; preservedIntervening: boolean } {
    let serverChanged = false;
    let preservedIntervening = false;
    const appliedClient: Record<string, string | null> = {};
    let hasClientUpdates = false;

    if (scopes.preferences && !excludedScopes?.has('preferences') && remotePayload.preferences) {
      if (this.applyLocalServerPreferences(remotePayload.preferences.server)) serverChanged = true;
      for (const [key, value] of Object.entries(remotePayload.preferences.client)) {
        appliedClient[key] = value;
        hasClientUpdates = true;
      }
    }
    if (scopes.shortcuts && !excludedScopes?.has('shortcuts') && remotePayload.shortcuts) {
      for (const [key, value] of Object.entries(remotePayload.shortcuts.client)) {
        appliedClient[key] = value;
        hasClientUpdates = true;
      }
    }
    if (scopes.quickNotes && !excludedScopes?.has('quickNotes') && Object.prototype.hasOwnProperty.call(remotePayload, 'quickNotes')) {
      if (remotePayload.quickNotes === null) {
        if (this.applyLocalQuickNotes(null)) serverChanged = true;
      } else {
        const validRemote = validateQuickNotes(remotePayload.quickNotes);
        if (!validRemote) {
          warnings?.push('Quick notes exceed the sync limit.');
          skippedScopes?.add('quickNotes');
        } else if (this.applyLocalQuickNotes(validRemote)) {
          serverChanged = true;
        }
      }
    }
    if (scopes.memory && !excludedScopes?.has('memory') && typeof remotePayload.memory === 'string') {
      const localMem = this.readLocalMemory();
      if (!localMem.ok) {
        warnings?.push(localMem.error);
        skippedScopes?.add('memory');
      } else {
        const memOutcome = this.tryApplyLocalMemory(remotePayload.memory, warnings, skippedScopes, localMem.value);
        if (memOutcome === 'written') {
          serverChanged = true;
        } else if (memOutcome === 'intervening') {
          preservedIntervening = true;
        } else if (memOutcome === 'failed') {
          // Local memory was readable and its pre-write fingerprint is stored in pendingMemoryCommit;
          // route retry to reconciliation so unchanged local memory gets replaced while any later
          // user edit is preserved instead of overwritten by full replacement.
          partialWriteScopes?.add('memory');
        }
      }
    }
    let syncedSkillIds = previouslySyncedSkillIds;
    if (scopes.skills && !excludedScopes?.has('skills') && remotePayload.skills) {
      const checkedSkills = validateMergedSkills(remotePayload.skills);
      const localCheck = this.readLocalUserSkills();
      if (!checkedSkills.ok) {
        warnings?.push(checkedSkills.error);
        skippedScopes?.add('skills');
      } else if (!localCheck.ok) {
        warnings?.push(localCheck.error);
        skippedScopes?.add('skills');
      } else {
        const skillOutcome: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean } = {};
        if (this.applyLocalUserSkills(checkedSkills.value, previouslySyncedSkillIds, allowSkillRemoval, replaceAllSkills, warnings, skippedScopes, skillOutcome, localCheck.value)) {
          serverChanged = true;
        }
        if (skillOutcome.preservedIntervening) {
          preservedIntervening = true;
        }
        if (skillOutcome.writeFailed && !skillOutcome.enumerationFailed) {
          // Enumeration and removal pass already ran (individual failed unlinks and overwrites
          // are fingerprinted in pendingSkillRemovals); route retry to reconciliation rather than
          // re-running full-scope replaceAll so newly created/edited local skills survive.
          partialWriteScopes?.add('skills');
        }
        syncedSkillIds = Object.keys(checkedSkills.value).sort();
      }
    }

    return {
      appliedClientSettings: hasClientUpdates ? appliedClient : null,
      serverChanged,
      syncedSkillIds,
      preservedIntervening,
    };
  }

  /**
   * Collects local state FIRST and merges it non-destructively with `remote` for a first-time
   * "Merge" sync (no prior baseline): local-only keys, notes, memory, and skills are preserved
   * alongside cloud data rather than overwritten before collection.
   */
  private mergeInitialPayload(
    remote: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
    commitLocal = true,
    interveningOrigin?: LocalDiskSnapshot,
    partialWriteScopes?: Set<SnapshotScopeKey>,
    sharedMemoryBaseline?: string,
    preAttemptRemoteMemory?: string,
  ): {
    mergedPayload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    serverChanged: boolean;
    syncedSkillIds: string[];
    removedSkillIds: string[];
    preservedIntervening: boolean;
    memoryIndependentRemote?: string;
    memoryReplacedSharedBaseline?: boolean;
    memoryPositionalBase?: string;
    memoryPositionalRemote?: string;
  } {
    const next: CloudSettingsSyncPayload = { ...remote, schemaVersion: 1 };
    const appliedClient: Record<string, string | null> = {};
    let hasClientUpdates = false;
    let serverChanged = false;
    let preservedIntervening = false;
    let memoryPositionalBase: string | undefined;
    let memoryPositionalRemote: string | undefined;

    if (scopes.preferences && !excludedScopes?.has('preferences')) {
      const remoteClient = remote.preferences?.client ?? {};
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : {};
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_PREFERENCE_KEYS) {
        const hasRemoteKey = Object.prototype.hasOwnProperty.call(remoteClient, key);
        const r = remoteClient[key] ?? null;
        const l = localClient[key] ?? null;
        if (r !== null) {
          mergedClient[key] = r;
          if (l !== r) {
            appliedClient[key] = r;
            hasClientUpdates = true;
          }
        } else if (l !== null) {
          mergedClient[key] = l;
        } else if (hasRemoteKey) {
          mergedClient[key] = null;
        }
      }

      const remoteServer = remote.preferences?.server ?? {};
      const localServer = this.readLocalServerPreferences();
      const mergedServer: Record<string, unknown> = {};
      const store = this.getStore();
      let serverPrefChanged = false;
      for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
        const hasR = Object.prototype.hasOwnProperty.call(remoteServer, key) && remoteServer[key] !== undefined;
        const hasL = Object.prototype.hasOwnProperty.call(localServer, key) && localServer[key] !== undefined;
        const origVal = interveningOrigin && Object.prototype.hasOwnProperty.call(interveningOrigin.serverPrefs, key)
          ? interveningOrigin.serverPrefs[key]
          : undefined;
        const localEditedDuringAttempt = Boolean(
          interveningOrigin
          && canonicalStringify(localServer[key]) !== canonicalStringify(origVal),
        );
        if (localEditedDuringAttempt) {
          if (hasL) mergedServer[key] = localServer[key];
        } else if (hasR) {
          mergedServer[key] = remoteServer[key];
          if (commitLocal && store && canonicalStringify(localServer[key]) !== canonicalStringify(remoteServer[key])) {
            store.savePreference(key, remoteServer[key]);
            serverPrefChanged = true;
          }
        } else if (hasL) {
          mergedServer[key] = localServer[key];
        }
      }
      if (serverPrefChanged) {
        serverChanged = true;
        this.onServerPreferencesChanged?.();
      }
      next.preferences = { client: mergedClient, server: mergedServer };
    }

    if (scopes.shortcuts && !excludedScopes?.has('shortcuts')) {
      const remoteClient = remote.shortcuts?.client ?? {};
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : {};
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_SHORTCUT_KEYS) {
        const hasRemoteKey = Object.prototype.hasOwnProperty.call(remoteClient, key);
        const r = remoteClient[key] ?? null;
        const l = localClient[key] ?? null;
        if (r !== null) {
          mergedClient[key] = r;
          if (l !== r) {
            appliedClient[key] = r;
            hasClientUpdates = true;
          }
        } else if (l !== null) {
          mergedClient[key] = l;
        } else if (hasRemoteKey) {
          mergedClient[key] = null;
        }
      }
      next.shortcuts = { client: mergedClient };
    }

    if (scopes.quickNotes && !excludedScopes?.has('quickNotes')) {
      const localQuickNotes = this.readLocalQuickNotes();
      const mergedNotesRes = mergeInitialQuickNotes(
        localQuickNotes,
        remote.quickNotes,
        Boolean(interveningOrigin),
        interveningOrigin?.quickNotes,
      );
      if (!mergedNotesRes.ok) {
        warnings?.push(mergedNotesRes.error);
        skippedScopes?.add('quickNotes');
      } else {
        if (commitLocal && this.applyLocalQuickNotes(mergedNotesRes.value)) serverChanged = true;
        if (mergedNotesRes.value !== null || Object.prototype.hasOwnProperty.call(remote, 'quickNotes')) {
          next.quickNotes = mergedNotesRes.value;
        }
      }
    }

    let memoryIndependentRemote: string | undefined;
    let memoryReplacedSharedBaseline = false;
    if (scopes.memory && !excludedScopes?.has('memory')) {
      const localMemoryRes = this.readLocalMemory();
      const remoteMemory = typeof remote.memory === 'string' ? remote.memory : '';
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
        skippedScopes?.add('memory');
      } else {
        const localMemory = localMemoryRes.value;
        const origMemory = interveningOrigin?.memory.ok ? interveningOrigin.memory.value : undefined;
        const hasInterveningMemoryEdit = Boolean(interveningOrigin && origMemory !== undefined && localMemory !== origMemory);
        if (origMemory !== undefined && origMemory !== '' && localMemory === '') {
          // Explicit intervening local memory deletion during Attempt 1 POST: preserve `''`
          // instead of falling back to `remoteMemory || localMemory` and resurrecting deleted text.
          next.memory = '';
          if (remoteMemory === origMemory || sharedMemoryBaseline === origMemory) {
            memoryReplacedSharedBaseline = true;
          }
        } else if (
          interveningOrigin
          && origMemory !== undefined
          && localMemory === origMemory
          && sharedMemoryBaseline !== undefined
          && origMemory === sharedMemoryBaseline
          && preAttemptRemoteMemory !== undefined
          && preAttemptRemoteMemory !== ''
          && (preAttemptRemoteMemory === sharedMemoryBaseline || containsMemoryBlock(preAttemptRemoteMemory, sharedMemoryBaseline))
          && remoteMemory !== preAttemptRemoteMemory
          && remoteMemory !== sharedMemoryBaseline
        ) {
          // 409 retry: pre-attempt remote contained `sharedMemoryBaseline` (exact match or with
          // boundary-aligned peer additions), local stayed unchanged during Attempt 1, and a peer
          // modified or cleared cloud memory during Attempt 1: adopt the peer's latest memory
          // (including explicit `''` clear) as the accepted payload, while extracting ONLY
          // boundary-aligned peer additions as `memoryIndependentRemote`.
          next.memory = remoteMemory;
          if (remoteMemory) {
            const peerAdditions = sharedMemoryBaseline
              ? extractPeerAdditionsFromBaseline(sharedMemoryBaseline, remoteMemory)
              : remoteMemory;
            if (peerAdditions) {
              memoryIndependentRemote = peerAdditions;
            }
            if (sharedMemoryBaseline !== '' && hasOrderedBaseline(remoteMemory, sharedMemoryBaseline)) {
              memoryPositionalBase = sharedMemoryBaseline;
              memoryPositionalRemote = remoteMemory;
            }
          }
          if (commitLocal) {
            const memOutcome = this.tryApplyLocalMemory(remoteMemory, warnings, skippedScopes, localMemory, {
              provenance: 'cloud-accepted',
              ...(memoryIndependentRemote ? { remoteContribution: memoryIndependentRemote } : {}),
              ...(memoryPositionalBase !== undefined && memoryPositionalRemote !== undefined
                ? { positionalBaseText: memoryPositionalBase, positionalRemoteText: memoryPositionalRemote }
                : {}),
            });
            if (memOutcome === 'written') serverChanged = true;
            else if (memOutcome === 'intervening') {
              preservedIntervening = true;
              if (memoryIndependentRemote) {
                const afterMem = this.readLocalMemory();
                if (!afterMem.ok || (afterMem.value !== '' && afterMem.value !== memoryIndependentRemote && !containsMemoryBlock(afterMem.value, memoryIndependentRemote))) {
                  skippedScopes?.add('memory');
                }
              }
            }
          }
        } else if (
          origMemory !== undefined
          && localMemory !== origMemory
          && (remoteMemory === origMemory || (sharedMemoryBaseline !== undefined && remoteMemory === sharedMemoryBaseline))
        ) {
          // 409 retry: local and remote originally shared the exact same memory, and the user
          // replaced it locally during Attempt 1 while remote still holds the shared baseline:
          // preserve the replacement without prepending the superseded shared value.
          next.memory = localMemory;
          memoryReplacedSharedBaseline = true;
        } else if (
          localMemory && remoteMemory && localMemory !== remoteMemory
          && (() => {
            const lUnits = tokenizeMemoryDocument(splitMemoryLines(localMemory));
            const rUnits = tokenizeMemoryDocument(splitMemoryLines(remoteMemory));
            const lContainsR = containsContiguousUnits(lUnits, rUnits);
            const rContainsL = !lContainsR && containsContiguousUnits(rUnits, lUnits);
            return (
              (lContainsR || rContainsL)
              && !(
                !lContainsR
                && sharedMemoryBaseline !== undefined
                && !hasOrderedBaseline(localMemory, sharedMemoryBaseline)
                && hasOrderedBaseline(remoteMemory, sharedMemoryBaseline)
              )
            );
          })()
        ) {
          // Structural whole-value unit containment (checked BEFORE shared-baseline subtraction
          // so re-enabling or intervening edits like `OLD\n\nMINE` vs `OLD\n\nMINE\n\nPEER` never
          // duplicate `MINE`, while fenced code blocks never match ordinary rules and shortened
          // local edits never resurrect a deleted shared baseline present in remote):
          const localContainsRemote = containsContiguousUnits(
            tokenizeMemoryDocument(splitMemoryLines(localMemory)),
            tokenizeMemoryDocument(splitMemoryLines(remoteMemory)),
          );
          const combined = localContainsRemote ? localMemory : remoteMemory;
          if (Buffer.byteLength(combined, 'utf8') <= MAX_MEMORY_BYTES) {
            if (!localContainsRemote) {
              const rLines = splitMemoryLines(remoteMemory);
              const rUnits = tokenizeMemoryDocument(rLines);
              const lUnits = tokenizeMemoryDocument(splitMemoryLines(localMemory));
              const span = findContiguousUnitSpan(rUnits, lUnits);
              const peerAdditions = span
                ? [
                    trimBlankOuterLines(rLines.slice(0, rUnits[span.start]!.startIdx)).join('\n'),
                    trimBlankOuterLines(rLines.slice(rUnits[span.end]!.endIdx + 1)).join('\n'),
                  ].filter(Boolean).join('\n\n')
                : remoteMemory;
              if (peerAdditions) memoryIndependentRemote = peerAdditions;
            }
            if (commitLocal) {
              const memOutcome = this.tryApplyLocalMemory(combined, warnings, skippedScopes, localMemory, {
                provenance: combined === remoteMemory ? 'cloud-accepted' : 'local-merge',
                ...(combined !== remoteMemory ? { baselineText: remoteMemory } : {}),
                ...(memoryIndependentRemote ? { remoteContribution: memoryIndependentRemote } : {}),
              });
              if (memOutcome === 'written') serverChanged = true;
              else if (memOutcome === 'intervening') {
                preservedIntervening = true;
                if (memoryIndependentRemote) {
                  const afterMem = this.readLocalMemory();
                  if (!afterMem.ok || (afterMem.value !== '' && afterMem.value !== memoryIndependentRemote && !containsMemoryBlock(afterMem.value, memoryIndependentRemote))) {
                    skippedScopes?.add('memory');
                  }
                }
              }
            }
            next.memory = combined;
          } else {
            warnings?.push('Personal memory exceeds the sync size limit.');
            skippedScopes?.add('memory');
          }
        } else if (
          sharedMemoryBaseline !== undefined
          && localMemory !== sharedMemoryBaseline
          && remoteMemory !== sharedMemoryBaseline
          && localMemory !== ''
          && remoteMemory !== ''
          && localMemory !== remoteMemory
          && (hasInterveningMemoryEdit || hasOrderedBaseline(localMemory, sharedMemoryBaseline) || hasOrderedBaseline(remoteMemory, sharedMemoryBaseline))
        ) {
          // Both local and peer modified the original shared baseline: try ordered addition
          // alignment first (e.g. concurrent appends on `# Papilot memory`), then fall back to
          // stripping the superseded shared baseline from peer additions.
          const orderedInitialMerge = mergeConcurrentMemoryAdditions(sharedMemoryBaseline, localMemory, remoteMemory);
          let combined: string;
          let independentRemote: string;
          if (orderedInitialMerge) {
            combined = orderedInitialMerge.combined;
            independentRemote = orderedInitialMerge.independentRemote;
            if (independentRemote) {
              memoryPositionalBase = sharedMemoryBaseline;
              memoryPositionalRemote = remoteMemory;
            }
            memoryReplacedSharedBaseline = true;
          } else {
            const peerText = extractPeerAdditionsFromBaseline(sharedMemoryBaseline, remoteMemory);
            const fallback = combineRemoteAndLocalMemory(peerText, localMemory);
            combined = fallback.combined;
            independentRemote = fallback.independentRemote;
            memoryReplacedSharedBaseline = true;
          }
          if (Buffer.byteLength(combined, 'utf8') <= MAX_MEMORY_BYTES) {
            if (independentRemote) memoryIndependentRemote = independentRemote;
            if (commitLocal) {
              const memOutcome = this.tryApplyLocalMemory(combined, warnings, skippedScopes, localMemory, {
                provenance: combined === remoteMemory ? 'cloud-accepted' : 'local-merge',
                ...(combined !== remoteMemory ? { baselineText: remoteMemory } : {}),
                ...(memoryIndependentRemote ? { remoteContribution: memoryIndependentRemote } : {}),
                ...(memoryPositionalBase !== undefined && memoryPositionalRemote !== undefined
                  ? { positionalBaseText: memoryPositionalBase, positionalRemoteText: memoryPositionalRemote }
                  : {}),
              });
              if (memOutcome === 'written') serverChanged = true;
              else if (memOutcome === 'intervening') {
                preservedIntervening = true;
                if (memoryIndependentRemote) {
                  const afterMem = this.readLocalMemory();
                  const stillMissing = !afterMem.ok || (
                    afterMem.value !== ''
                    && (
                      memoryPositionalBase !== undefined && memoryPositionalRemote !== undefined
                        ? hasUnseenPositionalPeerUnits(afterMem.value, memoryPositionalBase, memoryPositionalRemote)
                        : (afterMem.value !== memoryIndependentRemote && !containsMemoryBlock(afterMem.value, memoryIndependentRemote))
                    )
                  );
                  if (stillMissing) {
                    skippedScopes?.add('memory');
                  }
                }
              }
            }
            next.memory = combined;
          } else {
            warnings?.push('Personal memory exceeds the sync size limit.');
            skippedScopes?.add('memory');
          }
        } else if (localMemory && remoteMemory && localMemory !== remoteMemory) {
          const bothStandardHeader =
            splitMemoryLines(localMemory).find(line => line.trim() !== '')?.trim() === '# Papilot memory'
            && splitMemoryLines(remoteMemory).find(line => line.trim() !== '')?.trim() === '# Papilot memory';
          const standardMerged = bothStandardHeader
            ? mergeConcurrentMemoryAdditions('', localMemory, remoteMemory)
            : null;
          const lUnitsInit = !standardMerged ? tokenizeMemoryDocument(splitMemoryLines(localMemory)) : [];
          const rUnitsInit = !standardMerged ? tokenizeMemoryDocument(splitMemoryLines(remoteMemory)) : [];
          const localContainsRemote = !standardMerged && containsContiguousUnits(lUnitsInit, rUnitsInit);
          const remoteContainsSpan = !standardMerged && !localContainsRemote
            ? findContiguousUnitSpan(rUnitsInit, lUnitsInit)
            : null;
          const remoteContainsLocal = Boolean(remoteContainsSpan);
          const combined = standardMerged
            ? standardMerged.combined
            : localContainsRemote
              ? localMemory
              : remoteContainsLocal
                ? remoteMemory
                : `${remoteMemory.trimEnd()}\n\n${localMemory.replace(/^(?:[ \t]*\r?\n)+/, '')}`;
          if (Buffer.byteLength(combined, 'utf8') <= MAX_MEMORY_BYTES) {
            if (standardMerged) {
              if (standardMerged.independentRemote) {
                memoryIndependentRemote = standardMerged.independentRemote;
                memoryPositionalBase = '';
                memoryPositionalRemote = remoteMemory;
              }
            } else if (remoteContainsSpan) {
              const rLinesInit = splitMemoryLines(remoteMemory);
              const peerAdditions = [
                trimBlankOuterLines(rLinesInit.slice(0, rUnitsInit[remoteContainsSpan.start]!.startIdx)).join('\n'),
                trimBlankOuterLines(rLinesInit.slice(rUnitsInit[remoteContainsSpan.end]!.endIdx + 1)).join('\n'),
              ].filter(Boolean).join('\n\n');
              if (peerAdditions) memoryIndependentRemote = peerAdditions;
            } else if (!localContainsRemote) {
              memoryIndependentRemote = remoteMemory;
            }
            if (commitLocal) {
              const memOutcome = this.tryApplyLocalMemory(combined, warnings, skippedScopes, localMemory, {
                provenance: combined === remoteMemory ? 'cloud-accepted' : 'local-merge',
                ...(combined !== remoteMemory ? { baselineText: remoteMemory } : {}),
                ...(memoryIndependentRemote ? { remoteContribution: memoryIndependentRemote } : {}),
              });
              if (memOutcome === 'written') serverChanged = true;
              else if (memOutcome === 'intervening') {
                preservedIntervening = true;
                if (memoryIndependentRemote) {
                  const afterMem = this.readLocalMemory();
                  if (!afterMem.ok || (afterMem.value !== '' && afterMem.value !== memoryIndependentRemote && !containsMemoryBlock(afterMem.value, memoryIndependentRemote))) {
                    skippedScopes?.add('memory');
                  }
                }
              }
            }
            next.memory = combined;
          } else {
            warnings?.push('Personal memory exceeds the sync size limit.');
            skippedScopes?.add('memory');
          }
        } else {
          const mergedMemory = remoteMemory || localMemory;
          if (sharedMemoryBaseline !== undefined && localMemory !== sharedMemoryBaseline && localMemory !== '') {
            memoryReplacedSharedBaseline = true;
          }
          if (remoteMemory && !localMemory) {
            memoryIndependentRemote = remoteMemory;
          }
          if (commitLocal) {
            const memOutcome = this.tryApplyLocalMemory(mergedMemory, warnings, skippedScopes, localMemory, {
              provenance: mergedMemory === remoteMemory ? 'cloud-accepted' : 'local-merge',
              ...(mergedMemory !== remoteMemory ? { baselineText: remoteMemory } : {}),
              ...(memoryIndependentRemote ? { remoteContribution: memoryIndependentRemote } : {}),
            });
            if (memOutcome === 'written') serverChanged = true;
            else if (memOutcome === 'intervening') {
              preservedIntervening = true;
              if (memoryIndependentRemote) {
                const afterMem = this.readLocalMemory();
                if (!afterMem.ok || (afterMem.value !== '' && afterMem.value !== memoryIndependentRemote && !containsMemoryBlock(afterMem.value, memoryIndependentRemote))) {
                  skippedScopes?.add('memory');
                }
              }
            }
          }
          next.memory = mergedMemory;
        }
      }
    }

    let syncedSkillIds = Object.keys(remote.skills ?? {}).sort();
    if (scopes.skills && !excludedScopes?.has('skills')) {
      const localSkillsRes = this.readLocalUserSkills();
      if (!localSkillsRes.ok) {
        warnings?.push(localSkillsRes.error);
        skippedScopes?.add('skills');
      } else {
        const remoteSkills = remote.skills ?? {};
        const mergedSkills: Record<string, string> = { ...localSkillsRes.value, ...remoteSkills };
        // Preserve any same-key local skill edited, added, or deleted while Attempt 1 PUT was in flight!
        if (interveningOrigin?.skills.ok) {
          const origSkills = interveningOrigin.skills.value;
          const allLocalIds = new Set([...Object.keys(origSkills), ...Object.keys(localSkillsRes.value)]);
          for (const id of allLocalIds) {
            const prev = origSkills[id];
            const curr = localSkillsRes.value[id];
            if (curr !== prev) {
              if (curr !== undefined) {
                mergedSkills[id] = curr;
              } else {
                delete mergedSkills[id];
              }
            }
          }
        }
        const checkedSkills = validateMergedSkills(mergedSkills);
        if (!checkedSkills.ok) {
          warnings?.push(checkedSkills.error);
          skippedScopes?.add('skills');
        } else {
          const skillOutcome: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean } = {};
          if (commitLocal && this.applyLocalUserSkills(checkedSkills.value, [], false, false, warnings, skippedScopes, skillOutcome, localSkillsRes.value)) {
            serverChanged = true;
          }
          if (skillOutcome.preservedIntervening) {
            preservedIntervening = true;
          }
          if (skillOutcome.writeFailed && !skillOutcome.enumerationFailed) {
            partialWriteScopes?.add('skills');
          }
          next.skills = checkedSkills.value;
          syncedSkillIds = Object.keys(checkedSkills.value).sort();
        }
      }
    }

    return {
      mergedPayload: next,
      appliedClientSettings: hasClientUpdates ? appliedClient : null,
      serverChanged,
      syncedSkillIds,
      removedSkillIds: [],
      preservedIntervening,
      memoryIndependentRemote,
      memoryReplacedSharedBaseline,
      memoryPositionalBase,
      memoryPositionalRemote,
    };
  }

  /**
   * Performs a per-key 3-way merge of local state against `base` (last synced snapshot)
   * and `remote` (newer cloud snapshot):
   * - Keys modified locally since `base` win locally and are pushed to cloud.
   * - Keys modified on `remote` while untouched locally are applied locally and preserved in the merged payload.
   */
  private applyAndMergeThreeWay(
    base: CloudSettingsSyncPayload,
    remote: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    allowSkillRemoval: boolean,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    pendingInitScopes?: ReadonlySet<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
    commitLocal = true,
    interveningOrigin?: LocalDiskSnapshot,
    clientUninitialized = false,
    clientBaseline?: Record<string, string | null>,
    pendingReplaceLocalScopes?: ReadonlySet<SnapshotScopeKey>,
    partialWriteScopes?: Set<SnapshotScopeKey>,
    sharedMemoryBaseline?: string,
    preAttemptRemoteMemory?: string,
    recoveredMemoryReconcile?: RecoveredMemoryReconcile,
  ): {
    mergedPayload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    serverChanged: boolean;
    syncedSkillIds: string[];
    removedSkillIds: string[];
    preservedIntervening: boolean;
    memoryIndependentRemote?: string;
    memoryReplacedSharedBaseline?: boolean;
    memoryAcceptedLocal?: string;
    memoryPositionalBase?: string;
    memoryPositionalRemote?: string;
  } {
    const next: CloudSettingsSyncPayload = { ...remote, schemaVersion: 1 };
    const appliedClient: Record<string, string | null> = {};
    let hasClientUpdates = false;
    let serverChanged = false;
    let preservedIntervening = false;
    let memoryIndependentRemote: string | undefined;
    let memoryReplacedSharedBaseline = false;
    let memoryAcceptedLocal: string | undefined;
    let memoryPositionalBase: string | undefined;
    let memoryPositionalRemote: string | undefined;
    const removedSkillIds: string[] = [];

    const replaceLocalScopes = pendingReplaceLocalScopes ?? new Set<SnapshotScopeKey>();
    if (replaceLocalScopes.size > 0) {
      const singleReplaceScopes: ConnectSettingsSyncScopes = {
        preferences: scopes.preferences && replaceLocalScopes.has('preferences') && !excludedScopes?.has('preferences'),
        shortcuts: scopes.shortcuts && replaceLocalScopes.has('shortcuts') && !excludedScopes?.has('shortcuts'),
        quickNotes: scopes.quickNotes && replaceLocalScopes.has('quickNotes') && !excludedScopes?.has('quickNotes'),
        memory: scopes.memory && replaceLocalScopes.has('memory') && !excludedScopes?.has('memory'),
        skills: scopes.skills && replaceLocalScopes.has('skills') && !excludedScopes?.has('skills'),
        statistics: false,
      };
      if (commitLocal) {
        const applied = this.applyRemotePayload(
          remote,
          singleReplaceScopes,
          [],
          true,
          true,
          warnings,
          skippedScopes,
          excludedScopes,
          partialWriteScopes,
        );
        if (applied.serverChanged) serverChanged = true;
        if (applied.preservedIntervening) preservedIntervening = true;
        if (applied.appliedClientSettings) {
          Object.assign(appliedClient, applied.appliedClientSettings);
          hasClientUpdates = true;
        }
      } else {
        // Deferred commit (auto/push): retain full cloud replacement intent once the skipped
        // scope becomes valid/readable, scheduling local-only skills for removal on commit.
        if (singleReplaceScopes.preferences && remote.preferences) {
          for (const [key, value] of Object.entries(remote.preferences.client)) {
            appliedClient[key] = value;
            hasClientUpdates = true;
          }
        }
        if (singleReplaceScopes.shortcuts && remote.shortcuts) {
          for (const [key, value] of Object.entries(remote.shortcuts.client)) {
            appliedClient[key] = value;
            hasClientUpdates = true;
          }
        }
        if (singleReplaceScopes.quickNotes && Object.prototype.hasOwnProperty.call(remote, 'quickNotes')) {
          if (remote.quickNotes !== null && !validateQuickNotes(remote.quickNotes)) {
            warnings?.push('Quick notes exceed the sync limit.');
            skippedScopes?.add('quickNotes');
          } else if (interveningOrigin) {
            const currNotes = this.readLocalQuickNotes();
            if (canonicalStringify(currNotes) !== canonicalStringify(interveningOrigin.quickNotes)) {
              const mergedNotes = mergeThreeWayQuickNotes(
                interveningOrigin.quickNotes ?? null,
                currNotes ?? null,
                remote.quickNotes ?? null,
                true,
              );
              if (mergedNotes.ok) {
                next.quickNotes = mergedNotes.value;
              } else {
                warnings?.push(mergedNotes.error);
                skippedScopes?.add('quickNotes');
              }
            }
          }
        }
        if (singleReplaceScopes.memory && typeof remote.memory === 'string' && interveningOrigin?.memory.ok) {
          const currMem = this.readLocalMemory();
          if (currMem.ok && currMem.value !== interveningOrigin.memory.value) {
            next.memory = currMem.value;
          }
        }
        if (singleReplaceScopes.skills && remote.skills) {
          const checkedSkills = validateMergedSkills(remote.skills);
          const localCheck = this.readLocalUserSkills();
          if (!checkedSkills.ok) {
            warnings?.push(checkedSkills.error);
            skippedScopes?.add('skills');
          } else if (!localCheck.ok) {
            warnings?.push(localCheck.error);
            skippedScopes?.add('skills');
          } else {
            const originSkills = interveningOrigin?.skills.ok ? interveningOrigin.skills.value : null;
            if (originSkills) {
              // On a 409 retry during deferred replacement, compare current local skills against
              // the original pre-POST snapshot (`originSkills`): preserve intervening additions,
              // edits, and deletions, and only schedule unmodified pre-POST local-only skills.
              const mergedSkills: Record<string, string> = { ...checkedSkills.value };
              for (const [id, currContent] of Object.entries(localCheck.value)) {
                if (originSkills[id] !== currContent) {
                  mergedSkills[id] = currContent;
                } else if (!Object.prototype.hasOwnProperty.call(checkedSkills.value, id)) {
                  removedSkillIds.push(id);
                }
              }
              for (const id of Object.keys(originSkills)) {
                if (!Object.prototype.hasOwnProperty.call(localCheck.value, id)) {
                  delete mergedSkills[id];
                }
              }
              const checkedMerged = validateMergedSkills(mergedSkills);
              if (!checkedMerged.ok) {
                warnings?.push(checkedMerged.error);
                skippedScopes?.add('skills');
              } else {
                next.skills = checkedMerged.value;
              }
            } else {
              next.skills = checkedSkills.value;
              for (const id of Object.keys(localCheck.value)) {
                if (!Object.prototype.hasOwnProperty.call(checkedSkills.value, id)) {
                  removedSkillIds.push(id);
                }
              }
            }
          }
        }
      }
    }

    const initScopes = pendingInitScopes ?? new Set<SnapshotScopeKey>();
    if (initScopes.size > 0) {
      const singleInitScopes: ConnectSettingsSyncScopes = {
        preferences: scopes.preferences && initScopes.has('preferences') && !replaceLocalScopes.has('preferences') && !excludedScopes?.has('preferences'),
        shortcuts: scopes.shortcuts && initScopes.has('shortcuts') && !replaceLocalScopes.has('shortcuts') && !excludedScopes?.has('shortcuts'),
        quickNotes: scopes.quickNotes && initScopes.has('quickNotes') && !replaceLocalScopes.has('quickNotes') && !excludedScopes?.has('quickNotes'),
        memory: scopes.memory && initScopes.has('memory') && !replaceLocalScopes.has('memory') && !excludedScopes?.has('memory'),
        skills: scopes.skills && initScopes.has('skills') && !replaceLocalScopes.has('skills') && !excludedScopes?.has('skills'),
        statistics: false,
      };
      const initResult = this.mergeInitialPayload(remote, singleInitScopes, clientSettings, warnings, skippedScopes, excludedScopes, commitLocal, interveningOrigin, partialWriteScopes, sharedMemoryBaseline, preAttemptRemoteMemory);
      if (initResult.serverChanged) serverChanged = true;
      if (initResult.preservedIntervening) preservedIntervening = true;
      if (initResult.appliedClientSettings) {
        Object.assign(appliedClient, initResult.appliedClientSettings);
        hasClientUpdates = true;
      }
      if (singleInitScopes.preferences) next.preferences = initResult.mergedPayload.preferences;
      if (singleInitScopes.shortcuts) next.shortcuts = initResult.mergedPayload.shortcuts;
      if (singleInitScopes.quickNotes) next.quickNotes = initResult.mergedPayload.quickNotes;
      if (singleInitScopes.memory) {
        next.memory = initResult.mergedPayload.memory;
        memoryIndependentRemote = initResult.memoryIndependentRemote;
        memoryReplacedSharedBaseline = Boolean(initResult.memoryReplacedSharedBaseline);
        memoryPositionalBase = initResult.memoryPositionalBase;
        memoryPositionalRemote = initResult.memoryPositionalRemote;
      }
      if (singleInitScopes.skills) next.skills = initResult.mergedPayload.skills;
    }

    const browserBasePrefs = clientBaseline ? sanitizeClientMap(clientBaseline, CLIENT_PREFERENCE_SET) : undefined;
    if (scopes.preferences && !initScopes.has('preferences') && !replaceLocalScopes.has('preferences') && !excludedScopes?.has('preferences')) {
      const baseClient = base.preferences?.client ?? {};
      const hasRemotePrefs = Boolean(remote.preferences);
      const remoteClient = hasRemotePrefs ? (remote.preferences?.client ?? {}) : baseClient;
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : undefined;
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_PREFERENCE_KEYS) {
        const hasRemoteKey = hasRemotePrefs && Object.prototype.hasOwnProperty.call(remoteClient, key);
        const hasBaseKey = Object.prototype.hasOwnProperty.call(baseClient, key);
        const r = hasRemotePrefs ? (remoteClient[key] ?? null) : (baseClient[key] ?? null);
        // Use this browser's own per-origin baseline when supplied so another browser's newer
        // server-cursor advance never causes this browser's unchanged value to overwrite cloud.
        const b = browserBasePrefs ? (browserBasePrefs[key] ?? null) : (baseClient[key] ?? null);
        const hasLocal = localClient !== undefined && Object.prototype.hasOwnProperty.call(localClient, key);
        const l = hasLocal ? (localClient[key] ?? null) : b;
        if (clientUninitialized) {
          // Fresh browser origin: preserve explicit cloud `null` (do NOT fall back to old baseline `b`),
          // adopt cloud/baseline non-null values, and keep local-only values when cloud is absent.
          if (hasRemoteKey) {
            mergedClient[key] = remoteClient[key] ?? null;
            if (l !== (remoteClient[key] ?? null)) {
              appliedClient[key] = remoteClient[key] ?? null;
              hasClientUpdates = true;
            }
          } else if (!hasRemotePrefs && hasBaseKey && baseClient[key] !== null) {
            mergedClient[key] = baseClient[key]!;
            if (l !== baseClient[key]) {
              appliedClient[key] = baseClient[key]!;
              hasClientUpdates = true;
            }
          } else if (l !== null) {
            mergedClient[key] = l;
          }
        } else if (l !== b) {
          mergedClient[key] = l;
        } else if ((hasRemotePrefs || browserBasePrefs) && r !== b) {
          mergedClient[key] = r;
          appliedClient[key] = r;
          hasClientUpdates = true;
        } else if (hasRemoteKey || hasBaseKey || hasLocal) {
          mergedClient[key] = b;
        }
      }

      const baseServer = base.preferences?.server ?? {};
      const remoteServer = hasRemotePrefs ? (remote.preferences?.server ?? {}) : baseServer;
      const localServer = this.readLocalServerPreferences();
      const mergedServer: Record<string, unknown> = {};
      const store = this.getStore();
      let serverPrefChanged = false;
      for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
        const b = Object.prototype.hasOwnProperty.call(baseServer, key) ? baseServer[key] : undefined;
        const r = Object.prototype.hasOwnProperty.call(remoteServer, key) ? remoteServer[key] : undefined;
        const l = Object.prototype.hasOwnProperty.call(localServer, key) ? localServer[key] : undefined;
        if (canonicalStringify(l) !== canonicalStringify(b)) {
          if (l !== undefined) mergedServer[key] = l;
        } else if (hasRemotePrefs && canonicalStringify(r) !== canonicalStringify(b)) {
          if (commitLocal && store) {
            store.savePreference(key, r);
            serverPrefChanged = true;
          }
          if (r !== undefined) mergedServer[key] = r;
        } else if (l !== undefined) {
          mergedServer[key] = l;
        }
      }
      if (serverPrefChanged) {
        serverChanged = true;
        this.onServerPreferencesChanged?.();
      }
      next.preferences = { client: mergedClient, server: mergedServer };
    }

    const browserBaseShortcuts = clientBaseline ? sanitizeClientMap(clientBaseline, CLIENT_SHORTCUT_SET) : undefined;
    if (scopes.shortcuts && !initScopes.has('shortcuts') && !replaceLocalScopes.has('shortcuts') && !excludedScopes?.has('shortcuts')) {
      const baseClient = base.shortcuts?.client ?? {};
      const hasRemoteShortcuts = Boolean(remote.shortcuts);
      const remoteClient = hasRemoteShortcuts ? (remote.shortcuts?.client ?? {}) : baseClient;
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : undefined;
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_SHORTCUT_KEYS) {
        const hasRemoteKey = hasRemoteShortcuts && Object.prototype.hasOwnProperty.call(remoteClient, key);
        const hasBaseKey = Object.prototype.hasOwnProperty.call(baseClient, key);
        const r = hasRemoteShortcuts ? (remoteClient[key] ?? null) : (baseClient[key] ?? null);
        const b = browserBaseShortcuts ? (browserBaseShortcuts[key] ?? null) : (baseClient[key] ?? null);
        const hasLocal = localClient !== undefined && Object.prototype.hasOwnProperty.call(localClient, key);
        const l = hasLocal ? (localClient[key] ?? null) : b;
        if (clientUninitialized) {
          if (hasRemoteKey) {
            mergedClient[key] = remoteClient[key] ?? null;
            if (l !== (remoteClient[key] ?? null)) {
              appliedClient[key] = remoteClient[key] ?? null;
              hasClientUpdates = true;
            }
          } else if (!hasRemoteShortcuts && hasBaseKey && baseClient[key] !== null) {
            mergedClient[key] = baseClient[key]!;
            if (l !== baseClient[key]) {
              appliedClient[key] = baseClient[key]!;
              hasClientUpdates = true;
            }
          } else if (l !== null) {
            mergedClient[key] = l;
          }
        } else if (l !== b) {
          mergedClient[key] = l;
        } else if ((hasRemoteShortcuts || browserBaseShortcuts) && r !== b) {
          mergedClient[key] = r;
          appliedClient[key] = r;
          hasClientUpdates = true;
        } else if (hasRemoteKey || hasBaseKey || hasLocal) {
          mergedClient[key] = b;
        }
      }
      next.shortcuts = { client: mergedClient };
    }

    if (scopes.quickNotes && !initScopes.has('quickNotes') && !replaceLocalScopes.has('quickNotes') && !excludedScopes?.has('quickNotes')) {
      const l = this.readLocalQuickNotes();
      const hasRemote = Object.prototype.hasOwnProperty.call(remote, 'quickNotes');
      const mergedNotes = mergeThreeWayQuickNotes(base.quickNotes, l, remote.quickNotes, hasRemote);
      if (!mergedNotes.ok) {
        warnings?.push(mergedNotes.error);
        skippedScopes?.add('quickNotes');
      } else {
        const currentLocalNorm = l === undefined ? null : l;
        if (commitLocal && canonicalStringify(mergedNotes.value) !== canonicalStringify(currentLocalNorm)) {
          if (this.applyLocalQuickNotes(mergedNotes.value)) serverChanged = true;
        }
        if (mergedNotes.value !== null || hasRemote || Object.prototype.hasOwnProperty.call(base, 'quickNotes')) {
          next.quickNotes = mergedNotes.value;
        }
      }
    }

    if (scopes.memory && !initScopes.has('memory') && !replaceLocalScopes.has('memory') && !excludedScopes?.has('memory')) {
      const b = typeof base.memory === 'string' ? base.memory : '';
      const localMemoryRes = this.readLocalMemory();
      const r = typeof remote.memory === 'string' ? remote.memory : b;
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
        skippedScopes?.add('memory');
      } else {
        const l = localMemoryRes.value;
        if (l !== b) {
          if (
            recoveredMemoryReconcile
            && b === recoveredMemoryReconcile.anchorMemory
            && l !== ''
          ) {
            const { combined, unseenRemote, userLocal } = reconcileRecoveredMemoryConflict(recoveredMemoryReconcile, l, r);
            if (Buffer.byteLength(combined, 'utf8') <= MAX_MEMORY_BYTES) {
              if (unseenRemote) memoryIndependentRemote = unseenRemote;
              memoryAcceptedLocal = userLocal;
              next.memory = combined;
            } else {
              warnings?.push('Personal memory exceeds the sync size limit.');
              skippedScopes?.add('memory');
            }
          } else if (sharedMemoryBaseline !== undefined && b === sharedMemoryBaseline && r !== b && l !== '' && r !== '' && l !== r) {
            // Established/recovered shared-baseline 409 conflict: try ordered addition alignment
            // first when both sides retain the shared baseline (e.g. standard `# Papilot memory`
            // docs), then whole-value containment, then shared-baseline subtraction.
            const orderedRetryMerge = mergeConcurrentMemoryAdditions(b, l, r);
            if (orderedRetryMerge) {
              if (Buffer.byteLength(orderedRetryMerge.combined, 'utf8') <= MAX_MEMORY_BYTES) {
                if (orderedRetryMerge.independentRemote) {
                  memoryIndependentRemote = orderedRetryMerge.independentRemote;
                  memoryPositionalBase = b;
                  memoryPositionalRemote = r;
                }
                next.memory = orderedRetryMerge.combined;
              } else {
                warnings?.push('Personal memory exceeds the sync size limit.');
                skippedScopes?.add('memory');
              }
            } else if (
              containsMemoryBlock(r, l)
              && (sharedMemoryBaseline === '' || hasOrderedBaseline(l, sharedMemoryBaseline) || !hasOrderedBaseline(r, sharedMemoryBaseline))
            ) {
              if (Buffer.byteLength(r, 'utf8') <= MAX_MEMORY_BYTES) {
                const localMatch = findMemoryBlockMatch(r, l);
                const peerAdditions = localMatch
                  ? [localMatch.prefix, localMatch.suffix].filter(Boolean).join('\n\n')
                  : r;
                if (peerAdditions) memoryIndependentRemote = peerAdditions;
                next.memory = r;
              } else {
                warnings?.push('Personal memory exceeds the sync size limit.');
                skippedScopes?.add('memory');
              }
            } else {
              const peerText = sharedMemoryBaseline
                ? extractPeerAdditionsFromBaseline(sharedMemoryBaseline, r)
                : r;
              const { combined, independentRemote } = combineRemoteAndLocalMemory(peerText, l);
              if (Buffer.byteLength(combined, 'utf8') <= MAX_MEMORY_BYTES) {
                if (independentRemote) memoryIndependentRemote = independentRemote;
                memoryReplacedSharedBaseline = true;
                next.memory = combined;
              } else {
                warnings?.push('Personal memory exceeds the sync size limit.');
                skippedScopes?.add('memory');
              }
            }
          } else if (r !== b && l !== '' && r !== '' && l !== r) {
            // Ordinary three-way merge: preserve independent concurrent additions on top of the
            // established baseline `b` (including `Memory.add()` rules on both devices, in both
            // pull-only and auto/push paths), while keeping local-wins for overlapping edits.
            const additionsMerge = mergeConcurrentMemoryAdditions(b, l, r);
            if (additionsMerge) {
              if (Buffer.byteLength(additionsMerge.combined, 'utf8') <= MAX_MEMORY_BYTES) {
                if (additionsMerge.independentRemote) {
                  memoryIndependentRemote = additionsMerge.independentRemote;
                  memoryPositionalBase = b;
                  memoryPositionalRemote = r;
                }
                if (commitLocal && additionsMerge.combined !== l) {
                  const memOutcome = this.tryApplyLocalMemory(additionsMerge.combined, warnings, skippedScopes, l, {
                    provenance: 'local-merge',
                    baselineText: r,
                    ...(additionsMerge.independentRemote ? { remoteContribution: additionsMerge.independentRemote } : {}),
                    ...(additionsMerge.independentRemote ? { positionalBaseText: b, positionalRemoteText: r } : {}),
                  });
                  if (memOutcome === 'written') serverChanged = true;
                  else if (memOutcome === 'intervening') {
                    preservedIntervening = true;
                    if (additionsMerge.independentRemote) {
                      const afterMem = this.readLocalMemory();
                      if (!afterMem.ok || (afterMem.value !== '' && hasUnseenPositionalPeerUnits(afterMem.value, b, r))) {
                        skippedScopes?.add('memory');
                      }
                    }
                  }
                }
                next.memory = additionsMerge.combined;
              } else {
                warnings?.push('Personal memory exceeds the sync size limit.');
                skippedScopes?.add('memory');
              }
            } else {
              if (sharedMemoryBaseline !== undefined && b === sharedMemoryBaseline) {
                memoryReplacedSharedBaseline = true;
              }
              next.memory = l;
            }
          } else {
            if (sharedMemoryBaseline !== undefined && b === sharedMemoryBaseline) {
              memoryReplacedSharedBaseline = true;
            }
            next.memory = l;
          }
        } else if (r !== b) {
          if (r) {
            const peerAdditions = b ? extractPeerAdditionsFromBaseline(b, r) : r;
            if (peerAdditions) memoryIndependentRemote = peerAdditions;
            if (b !== '' && hasOrderedBaseline(r, b)) {
              memoryPositionalBase = b;
              memoryPositionalRemote = r;
            }
          }
          if (commitLocal) {
            const memOutcome = this.tryApplyLocalMemory(r, warnings, skippedScopes, l, {
              ...(memoryIndependentRemote ? { remoteContribution: memoryIndependentRemote } : {}),
              ...(memoryPositionalBase !== undefined && memoryPositionalRemote !== undefined
                ? { positionalBaseText: memoryPositionalBase, positionalRemoteText: memoryPositionalRemote }
                : {}),
            });
            if (memOutcome === 'written') serverChanged = true;
            else if (memOutcome === 'intervening') preservedIntervening = true;
          }
          next.memory = r;
        } else {
          next.memory = l;
        }
      }
    }

    let syncedSkillIds = Object.keys(next.skills ?? remote.skills ?? base.skills ?? {}).sort();
    if (scopes.skills && !initScopes.has('skills') && !replaceLocalScopes.has('skills') && !excludedScopes?.has('skills')) {
      const remoteSkillsCheck = remote.skills ? validateMergedSkills(remote.skills) : null;
      if (remoteSkillsCheck && !remoteSkillsCheck.ok) {
        warnings?.push(remoteSkillsCheck.error);
        skippedScopes?.add('skills');
      } else {
        const baseSkills = base.skills ?? {};
        const localSkillsRes = this.readLocalUserSkills();
        if (!localSkillsRes.ok) {
          warnings?.push(localSkillsRes.error);
          skippedScopes?.add('skills');
        } else {
          const localSkills = localSkillsRes.value;
          const hasRemoteSkills = Boolean(remote.skills);
          const remoteSkills = hasRemoteSkills ? (remote.skills ?? {}) : baseSkills;
          const mergedSkills: Record<string, string> = {};
          const removedByRemote: string[] = [];
          const allIds = new Set([
            ...Object.keys(baseSkills),
            ...Object.keys(localSkills),
            ...Object.keys(remoteSkills),
          ]);
          for (const id of allIds) {
            const b = baseSkills[id];
            const l = localSkills[id];
            const r = remoteSkills[id];
            if (this.activeDeletedOverwriteSkillIds.has(id)) {
              // User explicitly deleted a skill whose previous overwrite failed: preserve that
              // deletion so pull flags pending local changes and push removes it from cloud.
              continue;
            }
            if (this.activePreserveRemoteSkillIds.has(id)) {
              // Ambiguous legacy record with absent local file: never turn absence into a cloud deletion.
              if (r !== undefined) mergedSkills[id] = r;
              else if (l !== undefined) mergedSkills[id] = l;
              continue;
            }
            if (this.activePreserveLocalSkillIds.has(id)) {
              // Overwrite or ambiguous legacy record with absent cloud copy: never unlink local disk.
              if (l !== undefined) mergedSkills[id] = l;
              else if (r !== undefined) mergedSkills[id] = r;
              continue;
            }
            if (this.activeExcludedSkillRemovals.has(id)) {
              // Local disk still holds an unchanged obsolete copy (from a prior failed unlink or
              // failed overwrite): never interpret its exclusion as a local deletion — always
              // adopt the current remote state.
              if (r !== undefined) {
                mergedSkills[id] = r;
              }
              continue;
            }
            if (l !== b) {
              if (l !== undefined) mergedSkills[id] = l;
            } else if (r !== b) {
              if (r !== undefined) {
                mergedSkills[id] = r;
              } else if (allowSkillRemoval) {
                removedByRemote.push(id);
              } else if (l !== undefined) {
                mergedSkills[id] = l;
              }
            } else if (l !== undefined) {
              mergedSkills[id] = l;
            }
          }
          const checkedSkills = validateMergedSkills(mergedSkills);
          if (!checkedSkills.ok) {
            warnings?.push(checkedSkills.error);
            skippedScopes?.add('skills');
          } else {
            removedSkillIds.push(...removedByRemote);
            const skillOutcome: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean } = {};
            if (commitLocal && this.applyLocalUserSkills(checkedSkills.value, removedByRemote, removedByRemote.length > 0, false, warnings, skippedScopes, skillOutcome, localSkills)) {
              serverChanged = true;
            }
            if (skillOutcome.preservedIntervening) {
              preservedIntervening = true;
            }
            if (skillOutcome.writeFailed && !skillOutcome.enumerationFailed) {
              partialWriteScopes?.add('skills');
            }
            next.skills = checkedSkills.value;
            syncedSkillIds = Object.keys(checkedSkills.value).sort();
          }
        }
      }
    }

    return {
      mergedPayload: next,
      appliedClientSettings: hasClientUpdates ? appliedClient : null,
      serverChanged,
      syncedSkillIds,
      removedSkillIds,
      preservedIntervening,
      memoryIndependentRemote,
      memoryReplacedSharedBaseline,
      memoryAcceptedLocal,
      memoryPositionalBase,
      memoryPositionalRemote,
    };
  }

  private reconcileClientSettingsForSameVersion(
    baselinePayload: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    skippedScopes: ReadonlySet<SnapshotScopeKey>,
    rawClientSettings: Record<string, string | null> | undefined,
    clientUninitialized: boolean,
    rawClientBaseline: Record<string, string | null> | undefined,
  ): {
    effectiveClientSettings: Record<string, string | null> | undefined;
    appliedClientSettings: Record<string, string | null> | null;
  } {
    if (!rawClientSettings) {
      return { effectiveClientSettings: undefined, appliedClientSettings: null };
    }
    if (!clientUninitialized && !rawClientBaseline) {
      return { effectiveClientSettings: rawClientSettings, appliedClientSettings: null };
    }
    const hydrated: Record<string, string | null> = {};
    const applied: Record<string, string | null> = {};
    let hasApplied = false;

    const reconcileScope = (
      enabled: boolean,
      keys: readonly string[],
      allowedSet: Set<string>,
      cloudMap: Record<string, string | null> | undefined,
    ) => {
      if (!enabled) return;
      const baseClient = cloudMap ?? {};
      const localClient = sanitizeClientMap(rawClientSettings, allowedSet);
      const browserBase = rawClientBaseline ? sanitizeClientMap(rawClientBaseline, allowedSet) : undefined;
      for (const key of keys) {
        const hasCloud = Object.prototype.hasOwnProperty.call(baseClient, key);
        const c = hasCloud ? (baseClient[key] ?? null) : null;
        const hasLocal = Object.prototype.hasOwnProperty.call(localClient, key);
        const l = hasLocal ? (localClient[key] ?? null) : null;
        if (clientUninitialized) {
          // Fresh browser origin: adopt cloud/baseline value (including explicit cloud `null`),
          // and keep local-only non-null values when cloud doesn't specify the key.
          if (hasCloud) {
            hydrated[key] = c;
            if (l !== c) {
              applied[key] = c;
              hasApplied = true;
            }
          } else if (l !== null) {
            hydrated[key] = l;
          }
        } else if (browserBase) {
          // Known browser profile sharing a backend: compare against this browser's own baseline
          // so another browser's update on the same backend is pulled instead of overwritten.
          const b = browserBase[key] ?? null;
          if (l !== b) {
            hydrated[key] = l;
          } else if (c !== b) {
            if (hasCloud || c !== null) {
              hydrated[key] = c;
            }
            applied[key] = c;
            hasApplied = true;
          } else if (hasCloud || hasLocal) {
            hydrated[key] = b;
          }
        }
      }
    };

    reconcileScope(
      scopes.preferences && !skippedScopes.has('preferences'),
      SYNCED_CLIENT_PREFERENCE_KEYS,
      CLIENT_PREFERENCE_SET,
      baselinePayload.preferences?.client,
    );
    reconcileScope(
      scopes.shortcuts && !skippedScopes.has('shortcuts'),
      SYNCED_CLIENT_SHORTCUT_KEYS,
      CLIENT_SHORTCUT_SET,
      baselinePayload.shortcuts?.client,
    );

    return {
      effectiveClientSettings: hydrated,
      appliedClientSettings: hasApplied ? applied : null,
    };
  }

  async syncNow(input: {
    clerkToken: string;
    expectedUserId?: string;
    expectedClearGeneration?: number;
    mode: 'auto' | 'pull' | 'push';
    strategy?: SyncStrategy;
    activate?: boolean;
    clientSettings?: Record<string, string | null>;
    clientBaseline?: Record<string, string | null>;
    clientUninitialized?: boolean;
  }): Promise<SyncNowResult> {
    const generation = this.syncGeneration;
    const isStale = () => this.syncGeneration !== generation;
    const staleNoop = (): SyncNowResult => ({
      action: 'noop',
      state: this.status(),
      appliedClientSettings: null,
      syncedClientBaseline: null,
      serverChanged: false,
    });
    return this.serial(async () => {
      if (isStale()) return staleNoop();
      if (this.isSignOutLocked?.()) {
        throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
          statusCode: 409,
          bypassStaleCheck: true,
        });
      }
      const rawFile = this.loadFile();
      // Reject all background pulls and pushes while sync is disabled; only an explicit
      // user-initiated `activate: true` call may perform initial sync and enable sync.
      if (!rawFile.enabled && !input.activate) {
        return {
          action: 'noop',
          state: this.toPublicState(rawFile),
          appliedClientSettings: null,
          syncedClientBaseline: null,
          serverChanged: false,
        };
      }
      if (!input.clerkToken) {
        throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
      }
      const activate = input.activate === true;
      const clientUninitialized = input.clientUninitialized === true;
      const accountId = this.resolveAccountId(input.clerkToken);
      // Validate against active OAuth identity, active link owner, active sync owner (always
      // strict in browser mode so a stale tab's background pull can never reset another account's
      // active cursor), and caller's expectedUserId BEFORE changing local state or touching Relay.
      this.assertSyncAccountAllowed?.(accountId, {
        expectedUserId: input.expectedUserId,
        strictActiveSync: true,
      });
      const warnings: string[] = [];
      const skippedScopes = new Set<SnapshotScopeKey>();
      const formatWarnings = () => {
        const unique = [...new Set(warnings.filter(Boolean))];
        return unique.length > 0 ? unique.join(' ') : null;
      };
      // Bind sync consent strictly to the account: if a different account is now signed in
      // and this is not an explicit user activation, disable sync and clear previous account state
      // immediately before reading or uploading anything.
      if (rawFile.accountId && rawFile.accountId !== accountId && !activate) {
        const resetState = this.resetSyncCursor();
        return {
          action: 'noop',
          state: resetState,
          appliedClientSettings: null,
          syncedClientBaseline: null,
          serverChanged: false,
        };
      }
      // Track the most recently committed settings cursor so a subsequent failure never rolls back
      // an already-applied settings baseline, plus any in-flight initial-merge memory target so a
      // lost POST response never causes duplication on retry.
      let persistedSettingsFile: StoredSyncFile | null = null;
      let attemptedMemoryCommit: PendingMemoryCommit | null = null;
      this.activeFailedSkillRemovals = new Map<string, { contentHash: string; kind: 'remove' | 'overwrite' | 'ambiguous' }>();
      this.activeDeferredProtectedSkillRemovals = new Map<string, { contentHash: string; kind: 'remove' | 'overwrite' | 'ambiguous' }>();
      this.activeExcludedSkillRemovals = new Set<string>();
      this.activeDeletedOverwriteSkillIds = new Set<string>();
      this.activePreserveRemoteSkillIds = new Set<string>();
      this.activePreserveLocalSkillIds = new Set<string>();
      this.activeFailedSkillBaselineIds = new Set<string>();
      this.activePendingMemoryCommit = null;
      try {
        const remote = await this.fetchCloudSnapshot(input.clerkToken);
        if (isStale()) return staleNoop();
        if (this.isSignOutLocked?.()) {
          throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
            statusCode: 409,
            bypassStaleCheck: true,
          });
        }
        this.assertSyncAccountAllowed?.(accountId, {
          expectedUserId: input.expectedUserId,
          strictActiveSync: true,
        });
        const strategy: SyncStrategy = input.strategy ?? 'merge';
        const inspectedRemote = inspectCloudPayload(remote.payload);
        const remotePayload = inspectedRemote.payload;
        const remoteClearGen = remote.clearGeneration ?? 0;

        let file = rawFile;
        if (file.accountId && file.accountId !== accountId) {
          this.getStore()?.clearImportedActivity(accountId);
          file = {
            ...file,
            accountId,
            clearGeneration: 0,
            version: 0,
            lastSyncedSkillIds: [],
            lastSyncedPayload: null,
            pendingScopeInit: [],
            pendingReconcileScopes: [],
            pendingReplaceLocalScopes: [],
            pendingSkillRemovals: [],
            pendingDeletedSkills: [],
            pendingMemoryCommit: null,
            activityLastSeq: 0,
          };
        } else {
          this.getStore()?.clearImportedActivity(accountId);
          if (!file.accountId) {
            file = { ...file, accountId };
          }
        }

        // If another device cleared cloud data between preview and confirmation (advancing
        // `clearGeneration`), require renewed user confirmation instead of reversing the clear —
        // without resetting a cursor that another tab already validly synchronized at `remoteClearGen`.
        if (
          typeof input.expectedClearGeneration === 'number'
          && Number.isInteger(input.expectedClearGeneration)
          && remoteClearGen !== input.expectedClearGeneration
        ) {
          const alreadySyncedAtRemoteGen =
            rawFile.enabled
            && rawFile.version > 0
            && rawFile.accountId === accountId
            && rawFile.clearGeneration === remoteClearGen;
          const nextState = alreadySyncedAtRemoteGen ? this.toPublicState(rawFile) : this.resetSyncCursor();
          if (activate) {
            throw Object.assign(
              new Error('Settings changed on another device while syncing. Try again.'),
              { statusCode: 409, bypassStaleCheck: true },
            );
          }
          return {
            action: 'noop',
            state: nextState,
            appliedClientSettings: null,
            syncedClientBaseline: null,
            serverChanged: false,
            hasPendingLocalChanges: false,
          };
        }

        // If another device explicitly cleared cloud data (`remote.payload === null`) OR cleared
        // and recreated cloud data (advancing `clearGeneration`), treat it as a synchronization
        // boundary on synced peers: turn off sync locally and clear cursor/ledger without deleting
        // local files so stale peers never republish pre-clear data or activity.
        const cloudIsCleared = !remote.payload;
        const clearGenMismatch = file.version > 0 && remoteClearGen !== file.clearGeneration;
        if (file.version > 0 && !activate && (cloudIsCleared || clearGenMismatch)) {
          const resetState = this.resetSyncCursor();
          return {
            action: 'noop',
            state: resetState,
            appliedClientSettings: null,
            syncedClientBaseline: null,
            serverChanged: false,
            hasPendingLocalChanges: false,
          };
        }
        if (
          (file.version > 0 || file.activityLastSeq > 0)
          && (cloudIsCleared || clearGenMismatch || (file.version > 0 && remote.version < file.version) || remoteClearGen !== file.clearGeneration)
        ) {
          // Clear obsolete imported activity rows alongside the sync ledger when crossing a
          // clear-generation boundary so reactivation never leaves deleted pre-clear rows behind
          // (locally authored events with source_account_id IS NULL are preserved).
          this.getStore()?.clearImportedActivity();
          const keepCurrentGenCheckpoint = Boolean(
            !cloudIsCleared
            && file.pendingMemoryCommit
            && file.pendingMemoryCommit.clearGeneration === remoteClearGen
            && (!file.pendingMemoryCommit.accountId || file.pendingMemoryCommit.accountId === accountId),
          );
          file = {
            ...file,
            clearGeneration: remoteClearGen,
            version: 0,
            lastSyncedSkillIds: [],
            lastSyncedPayload: null,
            pendingScopeInit: [],
            pendingReconcileScopes: [],
            pendingReplaceLocalScopes: [],
            pendingSkillRemovals: [],
            pendingDeletedSkills: [],
            pendingMemoryCommit: keepCurrentGenCheckpoint ? file.pendingMemoryCommit : null,
            disabledMemoryBaseline: null,
            activityLastSeq: 0,
          };
        }
        // Discard any pending memory checkpoint from a previous clear generation (including
        // zero-version failed initial activations) so reactivation after a cloud clear starts fresh.
        if (
          file.pendingMemoryCommit
          && (
            cloudIsCleared
            || (file.pendingMemoryCommit.clearGeneration !== undefined
              ? file.pendingMemoryCommit.clearGeneration !== remoteClearGen
              : remoteClearGen !== file.clearGeneration)
          )
        ) {
          file = { ...file, pendingMemoryCommit: null };
        }
        const expectedClearGeneration = file.version > 0 && !activate ? file.clearGeneration : remoteClearGen;

        // Track incoming cloud scopes that failed validation before sanitization BEFORE retrying
        // pending skill removals so a rejected cloud skills scope never triggers local unlinks!
        const rejectedRemoteScopes = new Set<SnapshotScopeKey>();
        if (strategy !== 'replace-cloud') {
          for (const [scope, error] of inspectedRemote.rejected) {
            if (file.scopes[scope]) {
              warnings.push(error);
              skippedScopes.add(scope);
              rejectedRemoteScopes.add(scope);
            }
          }
        }

        // Retry ONLY unchanged obsolete skill files whose previous local deletion failed
        // (verified by contentHash + kind). When the remote skills scope is rejected, retain all
        // pending entries untouched without deleting any local files.
        let pendingRemovalChanged = false;
        if (file.scopes.skills && file.pendingSkillRemovals.length > 0 && strategy !== 'replace-cloud') {
          if (rejectedRemoteScopes.has('skills')) {
            for (const entry of file.pendingSkillRemovals) {
              this.activeFailedSkillRemovals.set(entry.id, { contentHash: entry.contentHash, kind: entry.kind });
              this.activeExcludedSkillRemovals.add(entry.id);
            }
          } else {
            const remoteSkillsObj = remotePayload.skills ?? {};
            const retried = this.retryPendingSkillRemovals(file.pendingSkillRemovals, remoteSkillsObj, warnings);
            pendingRemovalChanged = retried.changed;
            for (const entry of retried.remaining) {
              this.activeFailedSkillRemovals.set(entry.id, { contentHash: entry.contentHash, kind: entry.kind });
            }
            for (const entry of retried.deferredProtected) {
              this.activeDeferredProtectedSkillRemovals.set(entry.id, { contentHash: entry.contentHash, kind: entry.kind });
            }
            for (const id of retried.excludedIds) {
              this.activeExcludedSkillRemovals.add(id);
            }
            for (const id of retried.deletedOverwriteIds) {
              this.activeDeletedOverwriteSkillIds.add(id);
            }
            for (const id of retried.preserveRemoteIds) {
              this.activePreserveRemoteSkillIds.add(id);
            }
            for (const id of retried.preserveLocalIds) {
              this.activePreserveLocalSkillIds.add(id);
            }
          }
        }
        // Carry forward persisted deleted-overwrite skill IDs whose reconciliation was previously
        // skipped (e.g. due to an unrelated invalid file), dropping any ID the user subsequently
        // recreated on disk.
        if (file.scopes.skills && file.pendingDeletedSkills.length > 0 && strategy !== 'replace-cloud') {
          const lib = this.getSkillLibrary();
          const enumerated = lib ? enumerateUserSkillFilesStrict(lib.roots.user) : { ok: true as const, value: [] };
          const presentIds = enumerated.ok ? new Set(enumerated.value.map(entry => entry.id)) : null;
          for (const id of file.pendingDeletedSkills) {
            if (!presentIds || !presentIds.has(id)) {
              this.activeDeletedOverwriteSkillIds.add(id);
            }
          }
        }
        const nextPendingSkillRemovals = (): PendingSkillRemoval[] => {
          const merged = new Map(this.activeFailedSkillRemovals);
          if (file.scopes.skills && skippedScopes.has('skills')) {
            for (const [id, entry] of this.activeDeferredProtectedSkillRemovals) {
              if (!merged.has(id)) merged.set(id, entry);
            }
          }
          return [...merged.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([id, entry]) => ({ id, contentHash: entry.contentHash, kind: entry.kind }));
        };
        const nextPendingDeletedSkills = (): string[] =>
          file.scopes.skills && skippedScopes.has('skills')
            ? [...this.activeDeletedOverwriteSkillIds].sort()
            : [];

        const pendingInitSet = new Set<SnapshotScopeKey>(
          file.pendingScopeInit.filter(key => file.scopes[key]),
        );
        const pendingReconcileSet = new Set<SnapshotScopeKey>(
          file.pendingReconcileScopes.filter(key => file.scopes[key]),
        );
        const pendingReplaceLocalSet = new Set<SnapshotScopeKey>(
          file.pendingReplaceLocalScopes.filter(key => file.scopes[key]),
        );
        if (
          (this.activeDeletedOverwriteSkillIds.size > 0
            || this.activePreserveRemoteSkillIds.size > 0
            || this.activePreserveLocalSkillIds.size > 0)
          && file.scopes.skills
        ) {
          pendingReconcileSet.add('skills');
        }
        // Retry a pending memory commit whose local disk write failed:
        // - `'cloud-accepted'` (or matching remote target with intact local fingerprint / `'ambiguous'`):
        //   install `targetText` when local is unchanged and advance baseline to `targetText`
        //   (retaining reconciliation if cloud has moved past it).
        // - `'local-merge'` (or `'ambiguous'` when cloud differs from `targetText`): NEVER install
        //   a stale combined target before reconciliation; preserve explicit local clears, or
        //   route to `pendingInitSet` so `mergeInitialPayload` recomputes against latest cloud +
        //   latest local without losing either peer edits or local text!
        let pendingMemoryIntervening = false;
        let recoveredMemoryIndependentRemote: string | undefined;
        let recoveredSharedMemoryBaseline: string | undefined;
        let recoveredMemoryReconcile: RecoveredMemoryReconcile | undefined;
        if (
          file.scopes.memory
          && file.pendingMemoryCommit
          && (!file.pendingMemoryCommit.accountId || file.pendingMemoryCommit.accountId === accountId)
          && strategy === 'merge'
          && !rejectedRemoteScopes.has('memory')
        ) {
          const hadNoBaseline = !file.lastSyncedPayload;
          const anchorMemoryBaseline = (anchor: string) => {
            if (hadNoBaseline) {
              for (const key of SNAPSHOT_SCOPE_KEYS) {
                if (key !== 'memory' && file.scopes[key]) {
                  pendingInitSet.add(key);
                }
              }
            }
            file = {
              ...file,
              lastSyncedPayload: { ...(file.lastSyncedPayload ?? { schemaVersion: 1 }), memory: anchor },
              pendingMemoryCommit: null,
            };
          };
          const pendingMem = file.pendingMemoryCommit;
          const isSharedBaselineRecovery = Boolean(
            pendingMem.replacedSharedBaseline && pendingMem.baselineText !== undefined,
          );
          const remoteTargetMatch =
            !isSharedBaselineRecovery && typeof remotePayload.memory === 'string'
              ? findMemoryBlockMatch(remotePayload.memory, pendingMem.targetText)
              : null;
          const remoteMatchesTarget =
            !isSharedBaselineRecovery
            && typeof remotePayload.memory === 'string'
            && remotePayload.memory === pendingMem.targetText;
          const remoteIncorporatesTarget = Boolean(remoteTargetMatch);
          const remoteDiffersFromTarget =
            typeof remotePayload.memory === 'string' && remotePayload.memory !== pendingMem.targetText;
          const curMem = this.readLocalMemory();
          const localMatchesPending = curMem.ok && (
            curMem.value === pendingMem.targetText
            || skillContentHash(curMem.value) === pendingMem.localHash
          );
          const effectiveCloudAccepted =
            !isSharedBaselineRecovery
            && (
              pendingMem.provenance === 'cloud-accepted'
              || (remoteMatchesTarget && pendingMem.provenance === 'ambiguous')
              || (remoteIncorporatesTarget && localMatchesPending)
            );
          const extractEffectiveRemoteFromIncorporation = (existingLocal?: string): string => {
            if (!remoteTargetMatch) {
              const fallback = pendingMem.remoteContribution?.trim() || '';
              return fallback && (!existingLocal || !containsMemoryBlock(existingLocal, fallback)) ? fallback : '';
            }
            const parts = [remoteTargetMatch.prefix, pendingMem.remoteContribution?.trim() || '', remoteTargetMatch.suffix].filter(Boolean);
            if (!existingLocal) return parts.join('\n\n');
            return parts.filter(part => !containsMemoryBlock(existingLocal, part)).join('\n\n');
          };
          const reconcileLocalEditWithRemote = (
            effectiveRemoteContribution: string,
            anchorMemory: string,
            sharedBase?: string,
          ) => {
            if (!curMem.ok) return;
            const { combined: desiredText, independentRemote: effectiveInstalledRemote } =
              combineRemoteAndLocalMemory(effectiveRemoteContribution, curMem.value);
            if (Buffer.byteLength(desiredText, 'utf8') > MAX_MEMORY_BYTES) {
              warnings.push('Personal memory exceeds the sync size limit.');
              skippedScopes.add('memory');
              rejectedRemoteScopes.add('memory');
              this.activePendingMemoryCommit = { ...pendingMem };
              return;
            }
            const memOutcome = desiredText === curMem.value
              ? 'unchanged'
              : this.tryApplyLocalMemory(desiredText, warnings, skippedScopes, curMem.value, {
                  provenance: 'local-merge',
                  baselineText: anchorMemory,
                  ...(effectiveInstalledRemote ? { remoteContribution: effectiveInstalledRemote } : {}),
                  ...(pendingMem.accountId ? { accountId: pendingMem.accountId } : {}),
                });
            if (memOutcome === 'written') pendingRemovalChanged = true;
            if (memOutcome === 'failed') {
              skippedScopes.add('memory');
              rejectedRemoteScopes.add('memory');
              // Retain the original acknowledged/shared checkpoint intact until installation succeeds
              // so consecutive write failures + peer appends never resurrect superseded local text.
              this.activePendingMemoryCommit = { ...pendingMem };
            } else if (memOutcome === 'intervening') {
              skippedScopes.add('memory');
              rejectedRemoteScopes.add('memory');
              this.activePendingMemoryCommit = { ...pendingMem };
              pendingMemoryIntervening = true;
            } else {
              recoveredMemoryReconcile = {
                anchorMemory,
                ...(sharedBase !== undefined ? { sharedBase } : {}),
                installedRemote: effectiveInstalledRemote,
                localBeforeReconcile: curMem.value,
                reconciledText: desiredText,
              };
              if (sharedBase !== undefined) {
                recoveredSharedMemoryBaseline = sharedBase;
              }
              attemptedMemoryCommit = {
                targetText: desiredText,
                localHash: skillContentHash(desiredText),
                provenance: 'local-merge',
                baselineText: anchorMemory,
                ...(effectiveInstalledRemote ? { remoteContribution: effectiveInstalledRemote } : {}),
                reconciled: { ...recoveredMemoryReconcile },
                clearGeneration: expectedClearGeneration,
                accountId,
              };
              if (persistedSettingsFile === null) {
                try {
                  this.saveFile({ ...rawFile, pendingMemoryCommit: attemptedMemoryCommit }, true);
                } catch { /* Best-effort persistence; catch block also saves on throw. */ }
              }
              if (input.mode === 'pull') {
                this.activePendingMemoryCommit = { ...attemptedMemoryCommit };
              }
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              anchorMemoryBaseline(anchorMemory);
            }
          };
          const commitPendingInstalled = () => {
            pendingInitSet.delete('memory');
            pendingReplaceLocalSet.delete('memory');
            if (remoteDiffersFromTarget) {
              pendingReconcileSet.add('memory');
            } else {
              pendingReconcileSet.delete('memory');
            }
            anchorMemoryBaseline(pendingMem.targetText);
          };
          const commitPendingUserChanged = () => {
            pendingInitSet.delete('memory');
            pendingReplaceLocalSet.delete('memory');
            pendingReconcileSet.add('memory');
            anchorMemoryBaseline(pendingMem.targetText);
          };
          const tryReplayPositionalPendingMemory = (currentRemote: string): boolean => {
            if (
              !curMem.ok
              || curMem.value === ''
              || currentRemote === ''
              || pendingMem.positionalBaseText === undefined
              || pendingMem.positionalRemoteText === undefined
            ) {
              return false;
            }
            const targetPeerForReplay = (() => {
              if (remoteMatchesTarget) return pendingMem.positionalRemoteText!;
              if (remoteIncorporatesTarget) {
                const incMatch = findMemoryBlockMatch(currentRemote, pendingMem.targetText);
                if (incMatch && (incMatch.prefix || incMatch.suffix)) {
                  return [incMatch.prefix, pendingMem.positionalRemoteText!, incMatch.suffix]
                    .filter(Boolean)
                    .join('\n\n');
                }
                return pendingMem.positionalRemoteText!;
              }
              // Cloud advanced beyond `targetText` (e.g. peer edited `C -> D` or `Z -> Z2`):
              // project our previously accepted local unit positions (`targetText - positionalRemoteText`)
              // onto `currentRemote` via LCS so superseded local additions (`B`) are stripped at their
              // exact occurrence positions without touching earlier baseline occurrences.
              return stripAcceptedLocalUnitsPositional(
                pendingMem.targetText,
                pendingMem.positionalRemoteText!,
                currentRemote,
              );
            })();
            const positionalReplay = targetPeerForReplay
              ? mergeThreeWayMemoryUnits(pendingMem.positionalBaseText, curMem.value, targetPeerForReplay)
              : null;
            if (!positionalReplay) {
              // Zero common surviving baseline anchors across all three documents: still reconcile
              // using the cleaned peer text (never falling through to uncleaned `currentRemote`).
              if (targetPeerForReplay) {
                reconcileLocalEditWithRemote(targetPeerForReplay, currentRemote, pendingMem.positionalBaseText);
                return true;
              }
              return false;
            }
            if (positionalReplay.combined === curMem.value) {
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              if (curMem.value !== currentRemote) {
                pendingReconcileSet.add('memory');
              } else {
                pendingReconcileSet.delete('memory');
              }
              anchorMemoryBaseline(currentRemote);
              return true;
            }
            if (Buffer.byteLength(positionalReplay.combined, 'utf8') > MAX_MEMORY_BYTES) {
              warnings.push('Personal memory exceeds the sync size limit.');
              skippedScopes.add('memory');
              rejectedRemoteScopes.add('memory');
              this.activePendingMemoryCommit = { ...pendingMem };
              return true;
            }
            const nextPosReconcile: RecoveredMemoryReconcile = {
              anchorMemory: currentRemote,
              sharedBase: pendingMem.positionalBaseText,
              positionalBase: pendingMem.positionalBaseText,
              positionalTarget: pendingMem.targetText,
              positionalOrigRemote: pendingMem.positionalRemoteText,
              installedRemote: positionalReplay.independentRemote,
              localBeforeReconcile: curMem.value,
              reconciledText: positionalReplay.combined,
            };
            const memOutcome = this.tryApplyLocalMemory(positionalReplay.combined, warnings, skippedScopes, curMem.value, {
              provenance: 'local-merge',
              baselineText: currentRemote,
              ...(positionalReplay.independentRemote ? { remoteContribution: positionalReplay.independentRemote } : {}),
              positionalBaseText: pendingMem.positionalBaseText,
              positionalRemoteText: targetPeerForReplay,
              reconciled: nextPosReconcile,
              ...(pendingMem.accountId ? { accountId: pendingMem.accountId } : {}),
            });
            if (memOutcome === 'written') pendingRemovalChanged = true;
            if (memOutcome === 'failed') {
              skippedScopes.add('memory');
              rejectedRemoteScopes.add('memory');
              this.activePendingMemoryCommit = { ...pendingMem };
            } else if (memOutcome === 'intervening') {
              skippedScopes.add('memory');
              rejectedRemoteScopes.add('memory');
              this.activePendingMemoryCommit = { ...pendingMem };
              pendingMemoryIntervening = true;
            } else {
              // Persist positional recovery provenance across the ensuing recovery POST and any 409
              // retry so tentative peer units (`C`) are replaced cleanly if a peer changes `C -> D`.
              recoveredMemoryReconcile = nextPosReconcile;
              recoveredSharedMemoryBaseline = pendingMem.positionalBaseText;
              if (positionalReplay.independentRemote) {
                recoveredMemoryIndependentRemote = positionalReplay.independentRemote;
              }
              attemptedMemoryCommit = {
                targetText: positionalReplay.combined,
                localHash: skillContentHash(positionalReplay.combined),
                provenance: 'local-merge',
                baselineText: currentRemote,
                ...(positionalReplay.independentRemote ? { remoteContribution: positionalReplay.independentRemote } : {}),
                positionalBaseText: pendingMem.positionalBaseText,
                positionalRemoteText: targetPeerForReplay,
                reconciled: { ...nextPosReconcile },
                clearGeneration: expectedClearGeneration,
                accountId,
              };
              if (persistedSettingsFile === null) {
                try {
                  this.saveFile({ ...rawFile, pendingMemoryCommit: attemptedMemoryCommit }, true);
                } catch { /* Best-effort persistence; catch block also saves on throw. */ }
              }
              if (input.mode === 'pull' && positionalReplay.combined !== currentRemote) {
                this.activePendingMemoryCommit = { ...attemptedMemoryCommit };
              }
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              if (positionalReplay.combined !== currentRemote) {
                pendingReconcileSet.add('memory');
              } else {
                pendingReconcileSet.delete('memory');
              }
              anchorMemoryBaseline(currentRemote);
            }
            return true;
          };
          if (!curMem.ok) {
            warnings.push(curMem.error);
            skippedScopes.add('memory');
            rejectedRemoteScopes.add('memory');
            this.activePendingMemoryCommit = { ...pendingMem };
          } else if (pendingMem.reconciled) {
            // Prior recovery installed tentative peer text onto disk, then its POST failed or
            // lost its response (or was pull-only). Re-reconcile using persisted provenance so
            // subsequent peer clears, removals, replacements, or disk edits never resurrect
            // removed peer text.
            const currentRemote = typeof remotePayload.memory === 'string' ? remotePayload.memory : '';
            const recOutcome = reconcileRecoveredMemoryConflict(pendingMem.reconciled, curMem.value, currentRemote);
            if (Buffer.byteLength(recOutcome.combined, 'utf8') > MAX_MEMORY_BYTES) {
              warnings.push('Personal memory exceeds the sync size limit.');
              skippedScopes.add('memory');
              rejectedRemoteScopes.add('memory');
              this.activePendingMemoryCommit = { ...pendingMem };
            } else {
              const memOutcome = recOutcome.combined === curMem.value
                ? 'unchanged'
                : this.tryApplyLocalMemory(recOutcome.combined, warnings, skippedScopes, curMem.value, {
                    provenance: 'local-merge',
                    baselineText: currentRemote,
                    ...(recOutcome.unseenRemote ? { remoteContribution: recOutcome.unseenRemote } : {}),
                    ...(pendingMem.accountId ? { accountId: pendingMem.accountId } : {}),
                  });
              if (memOutcome === 'written') pendingRemovalChanged = true;
              if (memOutcome === 'failed') {
                skippedScopes.add('memory');
                rejectedRemoteScopes.add('memory');
                this.activePendingMemoryCommit = { ...pendingMem };
              } else if (memOutcome === 'intervening') {
                skippedScopes.add('memory');
                rejectedRemoteScopes.add('memory');
                this.activePendingMemoryCommit = { ...pendingMem };
                pendingMemoryIntervening = true;
              } else {
                if (recOutcome.nextReconciled) {
                  recoveredMemoryReconcile = recOutcome.nextReconciled;
                  if (recOutcome.nextReconciled.sharedBase !== undefined) {
                    recoveredSharedMemoryBaseline = recOutcome.nextReconciled.sharedBase;
                  }
                  attemptedMemoryCommit = {
                    targetText: recOutcome.combined,
                    localHash: skillContentHash(recOutcome.combined),
                    provenance: 'local-merge',
                    baselineText: currentRemote,
                    ...(recOutcome.nextReconciled.installedRemote ? { remoteContribution: recOutcome.nextReconciled.installedRemote } : {}),
                    reconciled: { ...recOutcome.nextReconciled },
                    clearGeneration: expectedClearGeneration,
                    accountId,
                  };
                  if (persistedSettingsFile === null) {
                    try {
                      this.saveFile({ ...rawFile, pendingMemoryCommit: attemptedMemoryCommit }, true);
                    } catch { /* Best-effort persistence; catch block also saves on throw. */ }
                  }
                  if (input.mode === 'pull' && recOutcome.combined !== currentRemote) {
                    this.activePendingMemoryCommit = { ...attemptedMemoryCommit };
                  }
                }
                pendingInitSet.delete('memory');
                pendingReplaceLocalSet.delete('memory');
                if (recOutcome.combined !== currentRemote) {
                  pendingReconcileSet.add('memory');
                } else {
                  pendingReconcileSet.delete('memory');
                }
                anchorMemoryBaseline(currentRemote);
              }
            }
          } else if (isSharedBaselineRecovery) {
            // Reconcile against the original shared baseline (`sharedBase`) before any substring or
            // initial-merge heuristics so peer clears, replacements, and appends never resurrect
            // deleted/superseded shared text.
            const sharedBase = pendingMem.baselineText!;
            const currentRemote = typeof remotePayload.memory === 'string' ? remotePayload.memory : '';
            if (currentRemote === sharedBase) {
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              anchorMemoryBaseline(sharedBase);
            } else if (
              curMem.value === sharedBase
              && skillContentHash(curMem.value) === pendingMem.localHash
            ) {
              // Local truly stayed unchanged at `sharedBase` (fingerprint matches the checkpoint's
              // localHash) while peer modified or cleared cloud: anchor to `sharedBase` so three-way
              // merge adopts `currentRemote` (including `''`), and carry the peer's boundary-aligned
              // additions through recovery in case the user edits memory while recovery POST runs.
              if (currentRemote) {
                const peerAdditions = extractPeerAdditionsFromBaseline(sharedBase, currentRemote);
                if (peerAdditions) recoveredMemoryIndependentRemote = peerAdditions;
              }
              recoveredSharedMemoryBaseline = sharedBase;
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              anchorMemoryBaseline(sharedBase);
            } else if (curMem.value === '') {
              // Explicit local clear: anchor to `currentRemote` so push clears cloud cleanly.
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              anchorMemoryBaseline(currentRemote);
            } else if (currentRemote === '') {
              // Peer cleared cloud while user replaced/restored `sharedBase` locally: preserve local edit.
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              anchorMemoryBaseline('');
            } else if (tryReplayPositionalPendingMemory(currentRemote)) {
              // Replayed positional peer additions against the original shared baseline without
              // reintroducing superseded local additions from a lost accepted target.
            } else if (
              currentRemote === pendingMem.targetText
              && (!pendingMem.remoteContribution || containsMemoryBlock(curMem.value, pendingMem.remoteContribution))
            ) {
              // Attempt succeeded on cloud with a pure local replacement (or local already contains
              // any peer contribution from that attempt): anchor to `targetText`.
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              anchorMemoryBaseline(pendingMem.targetText);
            } else if (
              !remoteMatchesTarget
              && !remoteIncorporatesTarget
              && curMem.value !== ''
              && currentRemote !== ''
              && mergeConcurrentMemoryAdditions(sharedBase, curMem.value, currentRemote)
            ) {
              // Both local and cloud still retain the original shared baseline as an ordered
              // subsequence: anchor to `sharedBase` so three-way ordered addition merge aligns
              // `# Papilot memory` and rules cleanly without prepending blocks before headers.
              recoveredSharedMemoryBaseline = sharedBase;
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              anchorMemoryBaseline(sharedBase);
            } else {
              // Both local and peer modified `sharedBase` (or the prior attempt carried a peer
              // contribution not yet incorporated on disk): prefer the MORE SPECIFIC (longer)
              // boundary-aligned match between `targetText` and `sharedBase` so a lost combined
              // target (`PEER\n\nOLD\n\nMINE` + `EXTRA`) strips `OLD\n\nMINE` cleanly while a
              // shortened failed target (`keep` inside `keep\ndelete\n\nPEER`) matches `sharedBase`.
              const sharedOrderedMatch = hasOrderedBaseline(currentRemote, sharedBase);
              const targetMatch =
                pendingMem.targetText !== '' && pendingMem.targetText !== sharedBase
                  ? findMemoryBlockMatch(currentRemote, pendingMem.targetText)
                  : null;
              const useTargetMatch = Boolean(
                targetMatch && (!sharedOrderedMatch || pendingMem.targetText.trim().length >= sharedBase.trim().length),
              );
              const effectiveRemote = useTargetMatch
                ? [targetMatch!.prefix, pendingMem.remoteContribution?.trim() || '', targetMatch!.suffix]
                    .filter(Boolean)
                    .filter(part => !containsMemoryBlock(curMem.value, part))
                    .join('\n\n')
                : sharedOrderedMatch
                  ? (() => {
                      const extracted = extractPeerAdditionsFromBaseline(sharedBase, currentRemote);
                      return extracted && !containsMemoryBlock(curMem.value, extracted) ? extracted : '';
                    })()
                  : (!containsMemoryBlock(curMem.value, currentRemote) ? currentRemote : '');
              if (effectiveRemote) {
                reconcileLocalEditWithRemote(effectiveRemote, currentRemote, sharedBase);
              } else {
                pendingInitSet.delete('memory');
                pendingReplaceLocalSet.delete('memory');
                pendingReconcileSet.add('memory');
                anchorMemoryBaseline(currentRemote);
              }
            }
          } else if (!effectiveCloudAccepted) {
            if (curMem.value === '' && pendingMem.localHash !== skillContentHash('')) {
              // User explicitly cleared local memory since the failed pull-only merge.
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              const anchor = typeof remotePayload.memory === 'string' && remotePayload.memory !== ''
                ? remotePayload.memory
                : pendingMem.targetText;
              anchorMemoryBaseline(anchor);
            } else if (
              typeof remotePayload.memory === 'string'
              && tryReplayPositionalPendingMemory(remotePayload.memory)
            ) {
              // Positional checkpoint (lost or failed POST with persisted positional metadata):
              // replay against original baseline FIRST, stripping accepted local unit positions
              // from advanced cloud text before falling through to ordinary merge.
            } else if (
              !remoteMatchesTarget
              && !remoteIncorporatesTarget
              && file.lastSyncedPayload
              && typeof file.lastSyncedPayload.memory === 'string'
              && !pendingInitSet.has('memory')
              && curMem.value !== ''
              && typeof remotePayload.memory === 'string'
              && remotePayload.memory !== ''
              && mergeConcurrentMemoryAdditions(file.lastSyncedPayload.memory, curMem.value, remotePayload.memory)
            ) {
              // Failed ordinary addition merge (whether cloud stayed unchanged or received more
              // additions): route back through three-way ordered addition merge instead of
              // concatenating blocks before `# Papilot memory`.
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              file = { ...file, pendingMemoryCommit: null };
            } else if (
              (pendingMem.remoteContribution
                && pendingMem.baselineText !== undefined
                && remotePayload.memory === pendingMem.baselineText)
              || remoteMatchesTarget
              || remoteIncorporatesTarget
            ) {
              // Recovery after a failed remerged disk write OR a lost initial-merge POST where
              // cloud accepted `targetText` (optionally with peer prefix/suffix) while the user
              // replaced local memory: prefer positional replay when persisted so repeated
              // section-qualified rules survive without flat-containment collisions.
              const anchorMemory = typeof remotePayload.memory === 'string'
                ? remotePayload.memory
                : (pendingMem.baselineText ?? pendingMem.targetText);
              if (!tryReplayPositionalPendingMemory(anchorMemory)) {
                const effectiveRemote = remoteIncorporatesTarget
                  ? extractEffectiveRemoteFromIncorporation(curMem.value)
                  : (pendingMem.remoteContribution?.trim() || '');
                if (effectiveRemote) {
                  reconcileLocalEditWithRemote(effectiveRemote, anchorMemory);
                } else {
                  commitPendingUserChanged();
                }
              }
            } else if (
              curMem.value === pendingMem.targetText
              && pendingMem.baselineText !== undefined
              && remotePayload.memory === pendingMem.baselineText
            ) {
              pendingInitSet.delete('memory');
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.add('memory');
              anchorMemoryBaseline(pendingMem.baselineText ?? '');
            } else if (file.lastSyncedPayload && typeof file.lastSyncedPayload.memory === 'string' && !pendingInitSet.has('memory')) {
              // Preserve the established shared baseline for failed ordinary three-way addition
              // merges: when local still retains the baseline anchors, re-run three-way addition
              // merge directly; when local edited a baseline rule, extract independent peer
              // additions relative to the established baseline so peer additions (`C|D`) survive!
              const establishedBase = file.lastSyncedPayload.memory;
              const currentRemote = typeof remotePayload.memory === 'string' ? remotePayload.memory : '';
              const canMergeAdditions = Boolean(
                curMem.value !== ''
                && currentRemote !== ''
                && curMem.value !== currentRemote
                && mergeConcurrentMemoryAdditions(establishedBase, curMem.value, currentRemote),
              );
              if (!canMergeAdditions && curMem.value !== '' && currentRemote !== '' && pendingMem.remoteContribution) {
                const peerAdditions = extractPeerAdditionsFromBaseline(establishedBase, currentRemote);
                if (peerAdditions) {
                  reconcileLocalEditWithRemote(peerAdditions, currentRemote, establishedBase);
                } else {
                  pendingReplaceLocalSet.delete('memory');
                  pendingReconcileSet.add('memory');
                  file = { ...file, pendingMemoryCommit: null };
                }
              } else {
                pendingReplaceLocalSet.delete('memory');
                pendingReconcileSet.add('memory');
                file = { ...file, pendingMemoryCommit: null };
              }
            } else {
              // Recompute initial merge cleanly against the latest remote text and current local
              // text so neither newer cloud edits nor intervening local edits are lost!
              pendingReplaceLocalSet.delete('memory');
              pendingReconcileSet.delete('memory');
              pendingInitSet.add('memory');
              file = { ...file, pendingMemoryCommit: null };
            }
          } else if (curMem.value === pendingMem.targetText) {
            commitPendingInstalled();
          } else if (skillContentHash(curMem.value) === pendingMem.localHash) {
            try {
              const outcome = this.applyLocalMemory(pendingMem.targetText, curMem.value);
              if (outcome === 'written') pendingRemovalChanged = true;
              if (outcome === 'intervening') {
                if (pendingMem.remoteContribution) {
                  const afterMem = this.readLocalMemory();
                  const currentRemote = typeof remotePayload.memory === 'string' ? remotePayload.memory : pendingMem.targetText;
                  if (afterMem.ok && afterMem.value === '') {
                    pendingInitSet.delete('memory');
                    pendingReplaceLocalSet.delete('memory');
                    pendingReconcileSet.add('memory');
                    anchorMemoryBaseline(currentRemote);
                  } else if (afterMem.ok) {
                    const hasPositionalMissing = Boolean(
                      pendingMem.positionalBaseText !== undefined
                      && pendingMem.positionalRemoteText !== undefined
                      && hasUnseenPositionalPeerUnits(
                        afterMem.value,
                        pendingMem.positionalBaseText,
                        pendingMem.positionalRemoteText,
                      ),
                    );
                    const missingRemote =
                      hasPositionalMissing
                        ? (pendingMem.remoteContribution || currentRemote)
                        : remoteMatchesTarget || remoteIncorporatesTarget
                          ? extractEffectiveRemoteFromIncorporation(afterMem.value)
                          : (currentRemote && !containsMemoryBlock(afterMem.value, currentRemote) ? currentRemote : '');
                    if (!missingRemote) {
                      pendingInitSet.delete('memory');
                      pendingReplaceLocalSet.delete('memory');
                      pendingReconcileSet.add('memory');
                      anchorMemoryBaseline(currentRemote);
                    } else {
                      skippedScopes.add('memory');
                      rejectedRemoteScopes.add('memory');
                      this.activePendingMemoryCommit = { ...pendingMem };
                      pendingMemoryIntervening = true;
                    }
                  } else {
                    skippedScopes.add('memory');
                    rejectedRemoteScopes.add('memory');
                    this.activePendingMemoryCommit = { ...pendingMem };
                    pendingMemoryIntervening = true;
                  }
                } else {
                  commitPendingUserChanged();
                }
              } else {
                commitPendingInstalled();
              }
            } catch (error) {
              const msg = error instanceof Error && error.message ? error.message : 'Could not read personal memory for sync.';
              warnings.push(msg);
              skippedScopes.add('memory');
              rejectedRemoteScopes.add('memory');
              this.activePendingMemoryCommit = { ...pendingMem };
            }
          } else {
            // User modified or explicitly cleared local memory since the failed commit:
            // - Explicit clear (`curMem.value === ''`): preserve deletion.
            // - Acknowledged initial merge with unseen remote contribution:
            //   - If cloud still matches or incorporates `targetText` (append/prepend), strip
            //     only the superseded local portion and reconcile with `curMem.value`.
            //   - If cloud independently changed to a new non-empty value, reconcile against
            //     the current cloud value rather than resurrecting stale `remoteContribution`.
            //   - If cloud was independently cleared to `''`, keep `curMem.value` without
            //     resurrecting stale `remoteContribution`.
            if ((pendingMem.remoteContribution || (pendingMem.positionalBaseText !== undefined && pendingMem.positionalRemoteText !== undefined)) && curMem.value !== '') {
              const currentRemote = typeof remotePayload.memory === 'string' ? remotePayload.memory : pendingMem.targetText;
              if (tryReplayPositionalPendingMemory(currentRemote)) {
                // Reconciled positionally (including no-op when disk already incorporates peer units).
              } else if (remoteMatchesTarget || remoteIncorporatesTarget) {
                const effectiveRemote = extractEffectiveRemoteFromIncorporation(curMem.value);
                if (effectiveRemote) {
                  reconcileLocalEditWithRemote(effectiveRemote, currentRemote);
                } else {
                  pendingInitSet.delete('memory');
                  pendingReplaceLocalSet.delete('memory');
                  pendingReconcileSet.add('memory');
                  anchorMemoryBaseline(currentRemote);
                }
              } else if (currentRemote === '') {
                pendingInitSet.delete('memory');
                pendingReplaceLocalSet.delete('memory');
                pendingReconcileSet.add('memory');
                anchorMemoryBaseline('');
              } else {
                reconcileLocalEditWithRemote(currentRemote, currentRemote);
              }
            } else {
              commitPendingUserChanged();
            }
          }
        } else if (file.scopes.memory && file.pendingMemoryCommit && rejectedRemoteScopes.has('memory')) {
          this.activePendingMemoryCommit = { ...file.pendingMemoryCommit };
        }
        if (file.version === 0 && pendingReconcileSet.size > 0 && file.lastSyncedPayload) {
          // Recovered pending memory reconciliation during a zero-version activation: route all
          // OTHER enabled scopes through initial merge while honoring 3-way merge for the
          // recovered scope(s).
          for (const scope of SNAPSHOT_SCOPE_KEYS) {
            if (file.scopes[scope] && !pendingReconcileSet.has(scope) && !pendingReplaceLocalSet.has(scope)) {
              pendingInitSet.add(scope);
            }
          }
        }
        const partialWriteScopes = new Set<SnapshotScopeKey>();
        const computeNextBaseline = (acceptedPayload: CloudSettingsSyncPayload) =>
          preserveSkippedScopeBaselines(
            acceptedPayload,
            file.lastSyncedPayload,
            skippedScopes,
            partialWriteScopes.has('skills')
              ? {
                  failedIds: this.activeFailedSkillBaselineIds,
                  excludedRemovalIds: this.activeExcludedSkillRemovals,
                }
              : undefined,
          );
        const computeLastSyncedSkillIds = (nextBaseline: CloudSettingsSyncPayload, fallbackIds: string[]) =>
          file.scopes.skills
            ? (
                !skippedScopes.has('skills') || partialWriteScopes.has('skills')
                  ? Object.keys(nextBaseline.skills ?? {}).sort()
                  : fallbackIds
              )
            : fallbackIds;
        const nextPendingMemoryCommit = (): PendingMemoryCommit | null =>
          this.activePendingMemoryCommit
            ? {
                ...this.activePendingMemoryCommit,
                clearGeneration: this.activePendingMemoryCommit.clearGeneration ?? remoteClearGen,
              }
            : null;
        const nextDisabledMemoryBaseline = (): string | null =>
          file.scopes.memory && !nextPendingInit().includes('memory')
            ? null
            : (file.disabledMemoryBaseline ?? null);
        const activeSharedMemoryBaseline =
          file.scopes.memory && pendingInitSet.has('memory') && typeof file.disabledMemoryBaseline === 'string' && file.disabledMemoryBaseline !== ''
            ? file.disabledMemoryBaseline
            : undefined;
        const needsScopeReconcile = pendingInitSet.size > 0 || pendingReconcileSet.size > 0 || pendingReplaceLocalSet.size > 0;
        const isReplaceLocalScope = (key: SnapshotScopeKey) =>
          strategy === 'replace-local' || pendingReplaceLocalSet.has(key);
        const nextPendingReplaceLocal = () =>
          [...skippedScopes].filter(key => file.scopes[key] && isReplaceLocalScope(key) && !partialWriteScopes.has(key));
        const nextPendingInit = () =>
          [...skippedScopes].filter(key => file.scopes[key] && !isReplaceLocalScope(key) && !partialWriteScopes.has(key) && (pendingInitSet.has(key) || !file.lastSyncedPayload));
        const nextPendingReconcile = () =>
          [...skippedScopes].filter(key => file.scopes[key] && (partialWriteScopes.has(key) || (!isReplaceLocalScope(key) && !(pendingInitSet.has(key) || !file.lastSyncedPayload))));
        const recordAttemptedMemoryCommit = (commit: PendingMemoryCommit | null) => {
          attemptedMemoryCommit = commit;
          if (persistedSettingsFile === null) {
            try {
              this.saveFile({ ...rawFile, pendingMemoryCommit: commit ?? rawFile.pendingMemoryCommit }, true);
            } catch { /* Best-effort pre-POST checkpoint; catch block also persists on throw. */ }
          }
        };
        const hasPendingActivity = () => {
          const store = this.getStore();
          if (!file.scopes.statistics || !store) return false;
          const projectNames = new Map<string, string>(store.projects().map(p => [p.id, p.name]));
          return store.unsyncedActivityEvents(ev => this.activityEventFingerprint(ev, projectNames), accountId).length > 0;
        };
        const persistSettings = (nextFile: StoredSyncFile, enable = activate): ConnectSettingsSyncState => {
          if (this.isSignOutLocked?.()) {
            throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
              statusCode: 409,
              bypassStaleCheck: true,
            });
          }
          this.assertSyncAccountAllowed?.(accountId, {
            expectedUserId: input.expectedUserId,
            strictActiveSync: true,
          });
          persistedSettingsFile = nextFile;
          return this.saveFile(nextFile, true, enable);
        };
        const abortOnCloudClear = (): SyncNowResult => {
          const resetState = this.resetSyncCursor();
          if (activate) {
            throw Object.assign(
              new Error('Settings changed on another device while syncing. Try again.'),
              { statusCode: 409, bypassStaleCheck: true },
            );
          }
          return {
            action: 'noop',
            state: resetState,
            appliedClientSettings: null,
            syncedClientBaseline: null,
            serverChanged: false,
            hasPendingLocalChanges: false,
          };
        };
        // Isolate activity sync errors after settings have been committed so the browser STILL
        // receives its accepted `appliedClientSettings` + `syncedClientBaseline` while `state.lastError`
        // surfaces the activity error without rolling back the settings cursor.
        const runActivitySafely = async (
          settingsFile: StoredSyncFile,
          pushLocal: boolean,
          clearGen?: number,
        ): Promise<{
          activity: { importedCount: number; pushedCount: number; activityLastSeq: number; cloudCleared?: boolean };
          activityError: string | null;
        }> => {
          try {
            const activity = await this.syncActivityIncremental(
              input.clerkToken,
              settingsFile,
              accountId,
              pushLocal,
              isStale,
              clearGen,
            );
            return { activity, activityError: null };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            return {
              activity: {
                importedCount: 0,
                pushedCount: 0,
                activityLastSeq: settingsFile.activityLastSeq,
              },
              activityError: msg,
            };
          }
        };

        // REPLACE-LOCAL STRATEGY ("Use cloud"): apply cloud snapshot over local and stop.
        // If the selected cloud snapshot disappeared before confirmation, keep sync disabled
        // rather than enabling with a zero cursor that would republish local data.
        if (strategy === 'replace-local') {
          if (remote.version === 0 || !remote.payload) {
            const resetState = this.resetSyncCursor();
            return {
              action: 'noop',
              state: resetState,
              appliedClientSettings: null,
              syncedClientBaseline: null,
              serverChanged: false,
              hasPendingLocalChanges: false,
            };
          }
          const applied = this.applyRemotePayload(
            remotePayload,
            file.scopes,
            file.lastSyncedSkillIds,
            true,
            true,
            warnings,
            skippedScopes,
            rejectedRemoteScopes,
            partialWriteScopes,
          );
          const nextBaseline = computeNextBaseline(remotePayload);
          const settingsFile: StoredSyncFile = {
            ...file,
            accountId,
            clearGeneration: remoteClearGen,
            version: remote.version,
            lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
            lastSyncedByDevice: remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, applied.syncedSkillIds),
            lastSyncedPayload: nextBaseline,
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            pendingReplaceLocalScopes: nextPendingReplaceLocal(),
            pendingSkillRemovals: nextPendingSkillRemovals(),
            pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingMemoryCommit: nextPendingMemoryCommit(),
            activityLastSeq: file.activityLastSeq,
          };
          let state = persistSettings(settingsFile, activate);
          const { activity, activityError } = await runActivitySafely(settingsFile, false);
          if (isStale()) return staleNoop();
          if (activityError) {
            warnings.push(activityError);
            state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
          } else if (activity.activityLastSeq !== settingsFile.activityLastSeq) {
            state = persistSettings({ ...settingsFile, activityLastSeq: activity.activityLastSeq }, activate);
          }
          return {
            action: 'pulled',
            state,
            appliedClientSettings: applied.appliedClientSettings,
            syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
            serverChanged: applied.serverChanged || pendingRemovalChanged || activity.importedCount > 0,
            ...(applied.preservedIntervening ? { hasPendingLocalChanges: true } : {}),
          };
        }

        // PULL-ONLY MODE (startup / window focus): always preserve unsynced local edits via
        // baseline-aware 3-way merge and detect unsynced local settings/activity even on equal version.
        if (input.mode === 'pull') {
          if (remote.version === 0 || !remote.payload) {
            const settingsFile: StoredSyncFile = {
              ...file,
              accountId,
              clearGeneration: remoteClearGen,
              version: 0,
              lastSyncedSkillIds: [],
              lastSyncedPayload: null,
              pendingScopeInit: [],
              pendingReconcileScopes: [],
              pendingReplaceLocalScopes: [],
              pendingSkillRemovals: nextPendingSkillRemovals(),
              pendingDeletedSkills: nextPendingDeletedSkills(),
              pendingMemoryCommit: nextPendingMemoryCommit(),
              lastError: formatWarnings(),
              activityLastSeq: file.activityLastSeq,
            };
            let state = persistSettings(settingsFile, activate);
            const { activity, activityError } = await runActivitySafely(settingsFile, false);
            if (isStale()) return staleNoop();
            if (activityError) {
              warnings.push(activityError);
              state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
            } else if (activity.activityLastSeq !== settingsFile.activityLastSeq || activity.importedCount > 0) {
              state = persistSettings({
                ...settingsFile,
                activityLastSeq: activity.activityLastSeq,
                ...(activity.importedCount > 0 ? { lastSyncedAt: new Date().toISOString() } : {}),
              }, activate);
            }
            return {
              action: activity.importedCount > 0 ? 'pulled' : 'noop',
              state,
              appliedClientSettings: null,
              syncedClientBaseline: null,
              serverChanged: pendingRemovalChanged || activity.importedCount > 0,
              hasPendingLocalChanges: !activityError && hasPendingActivity(),
            };
          }
          if (remote.version !== file.version || file.version === 0 || needsScopeReconcile) {
            const allowSkillRemoval = file.version > 0 && (remote.version > file.version || pendingReconcileSet.has('skills'));
            const useThreeWayPull =
              (file.version > 0 && Boolean(file.lastSyncedPayload))
              || pendingReplaceLocalSet.size > 0
              || (pendingReconcileSet.size > 0 && Boolean(file.lastSyncedPayload));
            const merged = useThreeWayPull
              ? this.applyAndMergeThreeWay(
                file.lastSyncedPayload ?? { schemaVersion: 1 },
                remotePayload,
                file.scopes,
                input.clientSettings,
                allowSkillRemoval,
                warnings,
                skippedScopes,
                pendingInitSet,
                rejectedRemoteScopes,
                true,
                undefined,
                clientUninitialized,
                input.clientBaseline,
                pendingReplaceLocalSet,
                partialWriteScopes,
                activeSharedMemoryBaseline,
              )
              : this.mergeInitialPayload(remotePayload, file.scopes, input.clientSettings, warnings, skippedScopes, rejectedRemoteScopes, true, undefined, partialWriteScopes, activeSharedMemoryBaseline);
            const nextBaseline = computeNextBaseline(remotePayload);
            const settingsFile: StoredSyncFile = {
              ...file,
              accountId,
              clearGeneration: remoteClearGen,
              version: remote.version,
              lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
              lastSyncedByDevice: remote.updatedByDevice,
              lastError: formatWarnings(),
              lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
              lastSyncedPayload: nextBaseline,
              pendingScopeInit: nextPendingInit(),
              pendingReconcileScopes: nextPendingReconcile(),
              pendingReplaceLocalScopes: nextPendingReplaceLocal(),
              pendingSkillRemovals: nextPendingSkillRemovals(),
              pendingDeletedSkills: nextPendingDeletedSkills(),
              pendingMemoryCommit: nextPendingMemoryCommit(),
              disabledMemoryBaseline: nextDisabledMemoryBaseline(),
              activityLastSeq: file.activityLastSeq,
            };
            let state = persistSettings(settingsFile, activate);
            const { activity, activityError } = await runActivitySafely(settingsFile, false);
            if (isStale()) return staleNoop();
            if (activityError) {
              warnings.push(activityError);
              state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
            } else if (activity.activityLastSeq !== settingsFile.activityLastSeq) {
              state = persistSettings({ ...settingsFile, activityLastSeq: activity.activityLastSeq }, activate);
            }
            const hasPendingLocalChanges =
              merged.preservedIntervening ||
              pendingMemoryIntervening ||
              canonicalStringify(merged.mergedPayload) !== canonicalStringify(remotePayload) ||
              (!activityError && hasPendingActivity());
            return {
              action: 'pulled',
              state,
              appliedClientSettings: merged.appliedClientSettings,
              syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
              serverChanged: merged.serverChanged || pendingRemovalChanged || activity.importedCount > 0,
              hasPendingLocalChanges,
            };
          }
          // Equal-version pull: reconcile this browser's preferences against its own baseline
          // (or hydrate a fresh browser origin), then detect unsynced local edits made offline.
          const baseline = file.lastSyncedPayload ?? remotePayload;
          const reconciled = this.reconcileClientSettingsForSameVersion(
            baseline,
            file.scopes,
            skippedScopes,
            input.clientSettings,
            clientUninitialized,
            input.clientBaseline,
          );
          const localSnapshot = this.buildPayloadForPush(
            baseline,
            file.scopes,
            reconciled.effectiveClientSettings,
            false,
            warnings,
            skippedScopes,
            rejectedRemoteScopes,
          );
          const hasLocalSettingsDrift = canonicalStringify(localSnapshot) !== canonicalStringify(baseline);
          const settingsFile: StoredSyncFile = {
            ...file,
            accountId,
            clearGeneration: remoteClearGen,
            lastError: formatWarnings(),
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            pendingReplaceLocalScopes: nextPendingReplaceLocal(),
            pendingSkillRemovals: nextPendingSkillRemovals(),
            pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingMemoryCommit: nextPendingMemoryCommit(),
            activityLastSeq: file.activityLastSeq,
          };
          let state = persistSettings(settingsFile, activate);
          const { activity, activityError } = await runActivitySafely(settingsFile, false);
          if (isStale()) return staleNoop();
          if (activityError) {
            warnings.push(activityError);
            state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
          } else if (activity.activityLastSeq !== settingsFile.activityLastSeq || activity.importedCount > 0) {
            state = persistSettings({
              ...settingsFile,
              activityLastSeq: activity.activityLastSeq,
              ...(activity.importedCount > 0 ? { lastSyncedAt: new Date().toISOString() } : {}),
            }, activate);
          }
          const hasPendingLocalChanges = hasLocalSettingsDrift || pendingMemoryIntervening || (!activityError && hasPendingActivity());
          return {
            action: reconciled.appliedClientSettings || activity.importedCount > 0 ? 'pulled' : 'noop',
            state,
            appliedClientSettings: reconciled.appliedClientSettings,
            syncedClientBaseline: extractClientBaseline(baseline, file.scopes),
            serverChanged: pendingRemovalChanged || activity.importedCount > 0,
            hasPendingLocalChanges,
          };
        }

        // AUTO / PUSH MODE when cloud differs from our cursor OR a scope was re-enabled / skipped
        // (and strategy !== 'replace-cloud'): compute merge WITHOUT mutating local disk yet, push
        // to cloud, and commit to local disk only after cloud accepts (preserving any intervening edits).
        if (
          (input.mode === 'auto' || input.mode === 'push') &&
          strategy !== 'replace-cloud' &&
          remote.version > 0 &&
          (remote.version !== file.version || needsScopeReconcile) &&
          remote.payload
        ) {
          const isInitialDevice = file.version === 0;
          const allowSkillRemoval = !isInitialDevice && (remote.version > file.version || pendingReconcileSet.has('skills'));
          const prePutLocal = this.captureLocalDiskSnapshot();
          const useThreeWayMerge =
            (!isInitialDevice && Boolean(file.lastSyncedPayload))
            || pendingReplaceLocalSet.size > 0
            || (pendingReconcileSet.size > 0 && Boolean(file.lastSyncedPayload));

          const merged = useThreeWayMerge
            ? this.applyAndMergeThreeWay(
              file.lastSyncedPayload ?? { schemaVersion: 1 },
              remotePayload,
              file.scopes,
              input.clientSettings,
              allowSkillRemoval,
              warnings,
              skippedScopes,
              pendingInitSet,
              rejectedRemoteScopes,
              false,
              undefined,
              clientUninitialized,
              input.clientBaseline,
              pendingReplaceLocalSet,
              undefined,
              activeSharedMemoryBaseline,
            )
            : this.mergeInitialPayload(
              remotePayload,
              file.scopes,
              input.clientSettings,
              warnings,
              skippedScopes,
              rejectedRemoteScopes,
              false,
              undefined,
              undefined,
              activeSharedMemoryBaseline,
            );
          const pushBasePayload = useThreeWayMerge && file.lastSyncedPayload ? file.lastSyncedPayload : null;

          if (canonicalStringify(merged.mergedPayload) !== canonicalStringify(remotePayload)) {
            const pushed = await this.pushWithRetry(
              input.clerkToken,
              remote,
              merged.mergedPayload,
              file.scopes,
              input.clientSettings,
              true,
              !activate,
              expectedClearGeneration,
              pushBasePayload,
              accountId,
              warnings,
              skippedScopes,
              pendingInitSet,
              isStale,
              prePutLocal,
              merged.removedSkillIds,
              clientUninitialized,
              input.clientBaseline,
              pendingReplaceLocalSet,
              input.expectedUserId,
              file.pendingSkillRemovals,
              recordAttemptedMemoryCommit,
              merged.memoryIndependentRemote ?? recoveredMemoryIndependentRemote,
              activeSharedMemoryBaseline ?? recoveredSharedMemoryBaseline,
              recoveredMemoryReconcile,
              merged.memoryPositionalBase,
              merged.memoryPositionalRemote,
            );
            if (!pushed || isStale()) return staleNoop();
            if (this.isSignOutLocked?.()) {
              throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
                statusCode: 409,
                bypassStaleCheck: true,
              });
            }
            this.assertSyncAccountAllowed?.(accountId, {
              expectedUserId: input.expectedUserId,
              strictActiveSync: true,
            });
            if (pushed.abortedOnClear) {
              return abortOnCloudClear();
            }
            const commit = this.commitAcceptedMergeToDisk(
              pushed.payload,
              pushed.prePutLocal,
              file.scopes,
              skippedScopes,
              pushed.removedSkillIds,
              warnings,
              partialWriteScopes,
              pushed.retryUsed
                ? pushed.remoteMemory
                : (pendingInitSet.has('memory') || (isInitialDevice && !pendingReconcileSet.has('memory')) || Boolean(recoveredMemoryIndependentRemote) || Boolean(merged.memoryIndependentRemote)
                  ? (pushed.remoteMemory ?? recoveredMemoryIndependentRemote)
                  : undefined),
              pushed.retryUsed ? (pushed.recoveredMemoryReconcile ?? recoveredMemoryReconcile) : undefined,
              pushed.positionalBaseText,
              pushed.positionalRemoteText,
            );
            // Persist accepted settings baseline BEFORE syncing activity so an activity error
            // never rolls back the settings cursor after local files and cloud have advanced.
            const nextBaseline = computeNextBaseline(pushed.payload);
            const settingsFile: StoredSyncFile = {
              ...file,
              accountId,
              clearGeneration: pushed.clearGeneration,
              version: pushed.version,
              lastSyncedAt: pushed.updatedAt,
              lastSyncedByDevice: pushed.updatedByDevice,
              lastError: formatWarnings(),
              lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
              lastSyncedPayload: nextBaseline,
              pendingScopeInit: nextPendingInit(),
              pendingReconcileScopes: nextPendingReconcile(),
              pendingReplaceLocalScopes: nextPendingReplaceLocal(),
              pendingSkillRemovals: nextPendingSkillRemovals(),
              pendingDeletedSkills: nextPendingDeletedSkills(),
              pendingMemoryCommit: nextPendingMemoryCommit(),
              disabledMemoryBaseline: nextDisabledMemoryBaseline(),
              activityLastSeq: pushed.cloudCleared ? 0 : file.activityLastSeq,
            };
            let state = persistSettings(settingsFile, activate);
            const { activity, activityError } = await runActivitySafely(
              settingsFile,
              true,
              pushed.clearGeneration ?? remoteClearGen,
            );
            if (isStale()) return staleNoop();
            if (activity.cloudCleared) {
              return abortOnCloudClear();
            }
            if (activityError) {
              warnings.push(activityError);
              state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
            } else if (!pushed.cloudCleared && activity.activityLastSeq !== settingsFile.activityLastSeq) {
              state = persistSettings({ ...settingsFile, activityLastSeq: activity.activityLastSeq }, activate);
            }
            // Discard superseded Attempt 1 client patches when a 409 retry computed a new patch from original client settings.
            const finalAppliedClientSettings = pushed.retryUsed
              ? pushed.appliedClientSettings
              : merged.appliedClientSettings;
            return {
              action: 'merged',
              state,
              appliedClientSettings: finalAppliedClientSettings,
              syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
              serverChanged: commit.serverChanged || pendingRemovalChanged || activity.importedCount > 0,
              ...(commit.hasInterveningLocalEdits || pendingMemoryIntervening ? { hasPendingLocalChanges: true } : {}),
            };
          }
          const commit = this.commitAcceptedMergeToDisk(
            merged.mergedPayload,
            prePutLocal,
            file.scopes,
            skippedScopes,
            merged.removedSkillIds,
            warnings,
            partialWriteScopes,
            merged.memoryIndependentRemote ?? recoveredMemoryIndependentRemote,
            undefined,
            merged.memoryPositionalBase,
            merged.memoryPositionalRemote,
          );
          const nextBaseline = computeNextBaseline(remotePayload);
          const settingsFile: StoredSyncFile = {
            ...file,
            accountId,
            clearGeneration: remoteClearGen,
            version: remote.version,
            lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
            lastSyncedByDevice: remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
            lastSyncedPayload: nextBaseline,
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            pendingReplaceLocalScopes: nextPendingReplaceLocal(),
            pendingSkillRemovals: nextPendingSkillRemovals(),
            pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingMemoryCommit: nextPendingMemoryCommit(),
            disabledMemoryBaseline: nextDisabledMemoryBaseline(),
            activityLastSeq: file.activityLastSeq,
          };
          let state = persistSettings(settingsFile, activate);
          const { activity, activityError } = await runActivitySafely(
            settingsFile,
            true,
            expectedClearGeneration,
          );
          if (isStale()) return staleNoop();
          if (activity.cloudCleared) {
            return abortOnCloudClear();
          }
          if (activityError) {
            warnings.push(activityError);
            state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
          } else if (activity.activityLastSeq !== settingsFile.activityLastSeq || activity.pushedCount > 0) {
            state = persistSettings({
              ...settingsFile,
              activityLastSeq: activity.activityLastSeq,
              ...(activity.pushedCount > 0 ? { lastSyncedAt: new Date().toISOString(), lastSyncedByDevice: this.getDeviceLabel() } : {}),
            }, activate);
          }
          return {
            action: activity.pushedCount > 0 ? 'merged' : 'pulled',
            state,
            appliedClientSettings: merged.appliedClientSettings,
            syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
            serverChanged: commit.serverChanged || pendingRemovalChanged || activity.importedCount > 0,
            ...(commit.hasInterveningLocalEdits || pendingMemoryIntervening ? { hasPendingLocalChanges: true } : {}),
          };
        }

        // PUSH MODE (or AUTO when cloud is empty/cleared or at our version)
        const prePutLocal = this.captureLocalDiskSnapshot();
        const reconciled = strategy !== 'replace-cloud' && remote.version > 0 && Boolean(remote.payload)
          ? this.reconcileClientSettingsForSameVersion(
            remotePayload,
            file.scopes,
            skippedScopes,
            input.clientSettings,
            clientUninitialized,
            input.clientBaseline,
          )
          : { effectiveClientSettings: input.clientSettings, appliedClientSettings: null };
        const nextPayload = this.buildPayloadForPush(
          remotePayload,
          file.scopes,
          reconciled.effectiveClientSettings,
          false,
          warnings,
          skippedScopes,
          rejectedRemoteScopes,
        );
        if (remote.version > 0 && remote.payload && canonicalStringify(nextPayload) === canonicalStringify(remotePayload)) {
          const nextBaseline = computeNextBaseline(nextPayload);
          const settingsFile: StoredSyncFile = {
            ...file,
            accountId,
            clearGeneration: remoteClearGen,
            version: remote.version,
            lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
            lastSyncedByDevice: remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
            lastSyncedPayload: nextBaseline,
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            pendingReplaceLocalScopes: nextPendingReplaceLocal(),
            pendingSkillRemovals: nextPendingSkillRemovals(),
            pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingMemoryCommit: nextPendingMemoryCommit(),
            activityLastSeq: file.activityLastSeq,
          };
          let state = persistSettings(settingsFile, activate);
          const { activity, activityError } = await runActivitySafely(
            settingsFile,
            true,
            expectedClearGeneration,
          );
          if (isStale()) return staleNoop();
          if (activity.cloudCleared) {
            return abortOnCloudClear();
          }
          const activityChanged = activity.importedCount > 0 || activity.pushedCount > 0;
          if (activityError) {
            warnings.push(activityError);
            state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
          } else if (activityChanged || activity.activityLastSeq !== settingsFile.activityLastSeq) {
            state = persistSettings({
              ...settingsFile,
              activityLastSeq: activity.activityLastSeq,
              ...(activityChanged ? { lastSyncedAt: new Date().toISOString() } : {}),
              ...(activity.pushedCount > 0 ? { lastSyncedByDevice: this.getDeviceLabel() } : {}),
            }, activate);
          }
          const hadIncoming = activity.importedCount > 0 || Boolean(reconciled.appliedClientSettings);
          return {
            action: hadIncoming && activity.pushedCount > 0
              ? 'merged'
              : activity.pushedCount > 0
              ? 'pushed'
              : hadIncoming
              ? 'pulled'
              : 'noop',
            state,
            appliedClientSettings: reconciled.appliedClientSettings,
            syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
            serverChanged: pendingRemovalChanged || activity.importedCount > 0,
            ...(pendingMemoryIntervening ? { hasPendingLocalChanges: true } : {}),
          };
        }

        // Enforce clear-generation boundary independently of strategy on non-activating pushes.
        const pushed = await this.pushWithRetry(
          input.clerkToken,
          remote,
          nextPayload,
          file.scopes,
          input.clientSettings,
          strategy !== 'replace-cloud',
          !activate,
          expectedClearGeneration,
          strategy !== 'replace-cloud' ? file.lastSyncedPayload : null,
          accountId,
          warnings,
          skippedScopes,
          pendingInitSet,
          isStale,
          prePutLocal,
          [],
          clientUninitialized,
          input.clientBaseline,
          pendingReplaceLocalSet,
          input.expectedUserId,
          file.pendingSkillRemovals,
          recordAttemptedMemoryCommit,
          undefined,
          undefined,
          recoveredMemoryReconcile,
        );
        if (!pushed || isStale()) return staleNoop();
        if (this.isSignOutLocked?.()) {
          throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
            statusCode: 409,
            bypassStaleCheck: true,
          });
        }
        this.assertSyncAccountAllowed?.(accountId, {
          expectedUserId: input.expectedUserId,
          strictActiveSync: true,
        });
        if (pushed.abortedOnClear) {
          return abortOnCloudClear();
        }
        const commit = pushed.retryUsed
          ? this.commitAcceptedMergeToDisk(
            pushed.payload,
            pushed.prePutLocal,
            file.scopes,
            skippedScopes,
            pushed.removedSkillIds,
            warnings,
            partialWriteScopes,
            strategy !== 'replace-cloud'
              ? pushed.remoteMemory
              : undefined,
            pushed.recoveredMemoryReconcile ?? recoveredMemoryReconcile,
            pushed.positionalBaseText,
            pushed.positionalRemoteText,
          )
          : { serverChanged: false, hasInterveningLocalEdits: false };
        const nextBaseline = computeNextBaseline(pushed.payload);
        const settingsFile: StoredSyncFile = {
          ...file,
          accountId,
          clearGeneration: pushed.clearGeneration,
          version: pushed.version,
          lastSyncedAt: pushed.updatedAt,
          lastSyncedByDevice: pushed.updatedByDevice,
          lastError: formatWarnings(),
          lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
          lastSyncedPayload: nextBaseline,
          pendingScopeInit: nextPendingInit(),
          pendingReconcileScopes: nextPendingReconcile(),
          pendingReplaceLocalScopes: nextPendingReplaceLocal(),
          pendingSkillRemovals: nextPendingSkillRemovals(),
          pendingDeletedSkills: nextPendingDeletedSkills(),
          pendingMemoryCommit: nextPendingMemoryCommit(),
          activityLastSeq: pushed.cloudCleared ? 0 : file.activityLastSeq,
        };
        let state = persistSettings(settingsFile, activate);
        const { activity, activityError } = await runActivitySafely(
          settingsFile,
          true,
          pushed.clearGeneration ?? remoteClearGen,
        );
        if (isStale()) return staleNoop();
        if (activity.cloudCleared) {
          return abortOnCloudClear();
        }
        if (activityError) {
          warnings.push(activityError);
          state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
        } else if (!pushed.cloudCleared && activity.activityLastSeq !== settingsFile.activityLastSeq) {
          state = persistSettings({ ...settingsFile, activityLastSeq: activity.activityLastSeq }, activate);
        }
        const finalAppliedClientSettings = pushed.retryUsed
          ? pushed.appliedClientSettings
          : reconciled.appliedClientSettings;
        return {
          action: activity.importedCount > 0 || commit.serverChanged || Boolean(finalAppliedClientSettings) ? 'merged' : 'pushed',
          state,
          appliedClientSettings: finalAppliedClientSettings,
          syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
          serverChanged: activity.importedCount > 0 || commit.serverChanged || pendingRemovalChanged,
          ...(commit.hasInterveningLocalEdits || pendingMemoryIntervening ? { hasPendingLocalChanges: true } : {}),
        };
      } catch (error) {
        if ((error as { bypassStaleCheck?: boolean })?.bypassStaleCheck) throw error;
        if (isStale()) return staleNoop();
        const message = error instanceof Error ? error.message : String(error);
        const baseForError = persistedSettingsFile ?? rawFile;
        this.saveFile({
          ...baseForError,
          ...(persistedSettingsFile === null && attemptedMemoryCommit ? { pendingMemoryCommit: attemptedMemoryCommit } : {}),
          lastError: message,
        }, true);
        throw error;
      } finally {
        this.activeFailedSkillRemovals.clear();
        this.activeDeferredProtectedSkillRemovals.clear();
        this.activeExcludedSkillRemovals.clear();
        this.activeDeletedOverwriteSkillIds.clear();
        this.activePreserveRemoteSkillIds.clear();
        this.activePreserveLocalSkillIds.clear();
        this.activeFailedSkillBaselineIds.clear();
        this.activePendingMemoryCommit = null;
      }
    });
  }

  private async pushWithRetry(
    clerkToken: string,
    remote: RelaySettingsSyncSnapshot,
    payload: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    preserveRemoteIfLocalEmpty: boolean,
    abortOnClear: boolean,
    expectedClearGeneration: number,
    basePayload: CloudSettingsSyncPayload | null,
    accountId: string,
    warnings: string[],
    skippedScopes: Set<SnapshotScopeKey>,
    pendingInitScopes: ReadonlySet<SnapshotScopeKey>,
    isStale: () => boolean,
    prePutLocal: LocalDiskSnapshot,
    removedSkillIds: string[],
    clientUninitialized = false,
    clientBaseline?: Record<string, string | null>,
    pendingReplaceLocalScopes?: ReadonlySet<SnapshotScopeKey>,
    expectedUserId?: string,
    originalPendingSkillRemovals?: readonly PendingSkillRemoval[],
    onAttemptMemoryCommit?: (commit: PendingMemoryCommit | null) => void,
    initialMemoryIndependentRemote?: string,
    initialSharedMemoryBaseline?: string,
    recoveredMemoryReconcile?: RecoveredMemoryReconcile,
    initialPositionalBase?: string,
    initialPositionalRemote?: string,
  ): Promise<{
    version: number;
    clearGeneration: number;
    updatedAt: string;
    updatedByDevice: string | null;
    payload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    cloudCleared: boolean;
    abortedOnClear?: boolean;
    retryUsed: boolean;
    prePutLocal: LocalDiskSnapshot;
    removedSkillIds: string[];
    remoteMemory?: string;
    recoveredMemoryReconcile?: RecoveredMemoryReconcile;
    positionalBaseText?: string;
    positionalRemoteText?: string;
  } | null> {
    const deviceLabel = this.getDeviceLabel();
    const initialRemoteMemory =
      remote.payload && typeof (remote.payload as { memory?: unknown }).memory === 'string'
        ? ((remote.payload as { memory: string }).memory)
        : '';
    const checkpointMemoryAttempt = (
      attemptedPayload: CloudSettingsSyncPayload,
      localSnap: LocalDiskSnapshot,
      remoteMem: string,
      independentRemoteContribution: string | undefined,
      attemptExcludedScopes?: ReadonlySet<SnapshotScopeKey>,
      replacedSharedBaseline = false,
      reconciledMeta?: RecoveredMemoryReconcile,
      positionalBase?: string,
      positionalRemote?: string,
    ) => {
      const isSharedBaseline =
        localSnap.memory.ok
        && remoteMem !== ''
        && attemptedPayload.memory === localSnap.memory.value
        && attemptedPayload.memory === remoteMem;
      if (
        preserveRemoteIfLocalEmpty
        && scopes.memory
        && !skippedScopes.has('memory')
        && !attemptExcludedScopes?.has('memory')
        && (!basePayload || pendingInitScopes.has('memory') || Boolean(independentRemoteContribution) || Boolean(reconciledMeta))
        && typeof attemptedPayload.memory === 'string'
        && localSnap.memory.ok
        && (
          attemptedPayload.memory !== localSnap.memory.value
          || attemptedPayload.memory !== remoteMem
          || isSharedBaseline
          || Boolean(reconciledMeta)
        )
      ) {
        onAttemptMemoryCommit?.({
          targetText: attemptedPayload.memory,
          localHash: skillContentHash(localSnap.memory.value),
          provenance: 'local-merge',
          baselineText: remoteMem,
          ...(independentRemoteContribution ? { remoteContribution: independentRemoteContribution } : {}),
          ...(positionalBase !== undefined && positionalRemote !== undefined
            ? { positionalBaseText: positionalBase, positionalRemoteText: positionalRemote }
            : {}),
          ...(replacedSharedBaseline || isSharedBaseline ? { replacedSharedBaseline: true } : {}),
          ...(reconciledMeta ? { reconciled: { ...reconciledMeta } } : {}),
          clearGeneration: expectedClearGeneration,
          accountId,
        });
      } else {
        onAttemptMemoryCommit?.(null);
      }
    };
    const isInitialMemorySync = !basePayload || pendingInitScopes.has('memory');
    const attempt1IndependentRemote =
      initialMemoryIndependentRemote !== undefined
        ? initialMemoryIndependentRemote
        : (isInitialMemorySync && initialRemoteMemory && prePutLocal.memory.ok && prePutLocal.memory.value !== initialRemoteMemory && !containsMemoryBlock(prePutLocal.memory.value, initialRemoteMemory)
          ? initialRemoteMemory
          : undefined);
    const isRecoveredSharedBaseline = Boolean(
      initialSharedMemoryBaseline
      && basePayload
      && basePayload.memory === initialSharedMemoryBaseline,
    );
    const establishedSharedBase =
      basePayload
      && !pendingInitScopes.has('memory')
      && typeof basePayload.memory === 'string'
      && prePutLocal.memory.ok
      && prePutLocal.memory.value === basePayload.memory
        ? basePayload.memory
        : undefined;
    const isEstablishedSharedAdoption = Boolean(
      establishedSharedBase !== undefined && attempt1IndependentRemote,
    );
    const initialSharedBaselineMatchesRemote = Boolean(
      initialSharedMemoryBaseline
      && (
        isRecoveredSharedBaseline
        || (initialRemoteMemory !== ''
          && (initialRemoteMemory === initialSharedMemoryBaseline || containsMemoryBlock(initialRemoteMemory, initialSharedMemoryBaseline)))
      ),
    );
    const preAttemptDirectShared =
      prePutLocal.memory.ok && prePutLocal.memory.value !== '' && initialRemoteMemory !== ''
        ? (
            prePutLocal.memory.value === initialRemoteMemory || containsMemoryBlock(initialRemoteMemory, prePutLocal.memory.value)
              ? prePutLocal.memory.value
              : containsMemoryBlock(prePutLocal.memory.value, initialRemoteMemory)
                ? initialRemoteMemory
                : undefined
          )
        : undefined;
    const origSharedMemory =
      establishedSharedBase !== undefined
        ? establishedSharedBase
        : preAttemptDirectShared
          && (!initialSharedBaselineMatchesRemote
            || preAttemptDirectShared.trim().length >= (initialSharedMemoryBaseline?.trim().length ?? 0))
          ? preAttemptDirectShared
          : (initialSharedBaselineMatchesRemote ? initialSharedMemoryBaseline : undefined);
    checkpointMemoryAttempt(
      payload,
      prePutLocal,
      isRecoveredSharedBaseline
        ? initialSharedMemoryBaseline!
        : isEstablishedSharedAdoption
          ? establishedSharedBase!
          : initialRemoteMemory,
      attempt1IndependentRemote,
      undefined,
      isRecoveredSharedBaseline || isEstablishedSharedAdoption,
      recoveredMemoryReconcile,
      initialPositionalBase,
      initialPositionalRemote,
    );
    const first = await this.pushCloudSnapshot(clerkToken, {
      expectedVersion: remote.version,
      updatedByDevice: deviceLabel,
      payload,
    });
    if (isStale()) return null;
    if (this.isSignOutLocked?.()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
        statusCode: 409,
        bypassStaleCheck: true,
      });
    }
    this.assertSyncAccountAllowed?.(accountId, {
      expectedUserId,
      strictActiveSync: true,
    });
    if (first.ok) {
      return {
        ...first,
        payload,
        appliedClientSettings: null,
        cloudCleared: false,
        retryUsed: false,
        prePutLocal,
        removedSkillIds,
        remoteMemory: attempt1IndependentRemote,
        ...(initialPositionalBase !== undefined && initialPositionalRemote !== undefined
          ? { positionalBaseText: initialPositionalBase, positionalRemoteText: initialPositionalRemote }
          : {}),
      };
    }

    // One automatic conflict-resolution retry using the latest remote payload as base.
    // Exclude any scopes already skipped before the 409 or rejected in the conflict snapshot.
    const conflictClearGen = first.conflict.clearGeneration ?? 0;
    const cloudCleared =
      first.conflict.version === 0 ||
      !first.conflict.payload ||
      conflictClearGen !== expectedClearGeneration ||
      (remote.version > 0 && first.conflict.version < remote.version);
    if (cloudCleared) {
      this.getStore()?.clearImportedActivity();
    }
    // If another device cleared cloud data (or cleared AND recreated it, advancing clearGeneration)
    // while our write was in flight — including during activation — respect the synchronization
    // boundary and require fresh confirmation instead of silently reversing the clear.
    const postGetCloudCleared =
      conflictClearGen !== expectedClearGeneration ||
      (Boolean(remote.payload) && !first.conflict.payload);
    if (postGetCloudCleared || (abortOnClear && !first.conflict.payload)) {
      return {
        version: first.conflict.version,
        clearGeneration: conflictClearGen,
        updatedAt: '',
        updatedByDevice: null,
        payload,
        appliedClientSettings: null,
        cloudCleared: true,
        abortedOnClear: true,
        retryUsed: true,
        prePutLocal,
        removedSkillIds: [],
      };
    }

    const excludedScopes = new Set<SnapshotScopeKey>(skippedScopes);
    const inspectedConflict = inspectCloudPayload(first.conflict.payload);
    const latestRemotePayload = inspectedConflict.payload;
    if (preserveRemoteIfLocalEmpty) {
      for (const [scope, error] of inspectedConflict.rejected) {
        if (scopes[scope]) {
          warnings.push(error);
          skippedScopes.add(scope);
          excludedScopes.add(scope);
        }
      }
    }

    // Revalidate all pending skill deletion/preservation/exclusion sets against an UNFILTERED
    // validated local skill snapshot BEFORE capturing `preRetryLocal` and computing Attempt 2,
    // so unchanged excluded obsolete copies are never mistaken for absent files.
    const unfilteredRetrySkills = this.readLocalUserSkills({ includeExcluded: true });
    if (this.activeDeletedOverwriteSkillIds.size > 0 && unfilteredRetrySkills.ok) {
      for (const id of [...this.activeDeletedOverwriteSkillIds]) {
        if (Object.prototype.hasOwnProperty.call(unfilteredRetrySkills.value, id)) {
          this.activeDeletedOverwriteSkillIds.delete(id);
        }
      }
    }
    if (originalPendingSkillRemovals && originalPendingSkillRemovals.length > 0 && unfilteredRetrySkills.ok) {
      const latestRemoteSkills = latestRemotePayload.skills ?? {};
      for (const entry of originalPendingSkillRemovals) {
        if (!SKILL_NAME.test(entry.id)) continue;
        const localVal = unfilteredRetrySkills.value[entry.id];
        const remoteHas = Object.prototype.hasOwnProperty.call(latestRemoteSkills, entry.id);
        this.activePreserveRemoteSkillIds.delete(entry.id);
        this.activePreserveLocalSkillIds.delete(entry.id);
        this.activeExcludedSkillRemovals.delete(entry.id);
        if (localVal !== undefined) {
          if (skillContentHash(localVal) !== entry.contentHash) {
            // User recreated or edited this skill locally during Attempt 1: local edit wins.
            this.activeDeletedOverwriteSkillIds.delete(entry.id);
            this.activeFailedSkillRemovals.delete(entry.id);
          } else if (remoteHas || entry.kind === 'remove') {
            this.activeExcludedSkillRemovals.add(entry.id);
            this.activeFailedSkillRemovals.set(entry.id, { contentHash: entry.contentHash, kind: entry.kind });
          } else {
            this.activePreserveLocalSkillIds.add(entry.id);
          }
        } else if (entry.kind === 'ambiguous' && remoteHas) {
          // Local copy is absent and peer has/recreated this skill: never turn absence into deletion.
          this.activePreserveRemoteSkillIds.add(entry.id);
        }
      }
    }
    // Capture a fresh local disk snapshot BEFORE computing Attempt 2 (for Attempt-2-duration diffing),
    // while passing the ORIGINAL pre-Attempt-1 snapshot (`prePutLocal`) as `interveningOrigin` so
    // same-key local edits made during Attempt 1 take precedence over initial-merge remote values.
    const preRetryLocal = this.captureLocalDiskSnapshot();
    let merged: CloudSettingsSyncPayload;
    let appliedClientSettings: Record<string, string | null> | null = null;
    let retryRemovedSkillIds: string[] = [];
    let retryIndependentRemote: string | undefined;
    let retryReplacedSharedBaseline = false;
    let retryAcceptedLocal: string | undefined;
    let retryPositionalBase: string | undefined;
    let retryPositionalRemote: string | undefined;

    if (first.conflict.version === 0 || !first.conflict.payload) {
      merged = this.buildPayloadForPush(latestRemotePayload, scopes, clientSettings, false, warnings, skippedScopes, excludedScopes);
    } else if (preserveRemoteIfLocalEmpty && basePayload) {
      const allowSkillRemoval = first.conflict.version > remote.version;
      const threeWay = this.applyAndMergeThreeWay(
        basePayload,
        latestRemotePayload,
        scopes,
        clientSettings,
        allowSkillRemoval,
        warnings,
        skippedScopes,
        pendingInitScopes,
        excludedScopes,
        false,
        prePutLocal,
        clientUninitialized,
        clientBaseline,
        pendingReplaceLocalScopes,
        undefined,
        origSharedMemory,
        initialRemoteMemory,
        recoveredMemoryReconcile,
      );
      merged = threeWay.mergedPayload;
      appliedClientSettings = threeWay.appliedClientSettings;
      retryRemovedSkillIds = threeWay.removedSkillIds;
      retryIndependentRemote = threeWay.memoryIndependentRemote;
      retryReplacedSharedBaseline = Boolean(threeWay.memoryReplacedSharedBaseline);
      retryAcceptedLocal = threeWay.memoryAcceptedLocal;
      retryPositionalBase = threeWay.memoryPositionalBase;
      retryPositionalRemote = threeWay.memoryPositionalRemote;
    } else if (preserveRemoteIfLocalEmpty) {
      const initial = this.mergeInitialPayload(
        latestRemotePayload,
        scopes,
        clientSettings,
        warnings,
        skippedScopes,
        excludedScopes,
        false,
        prePutLocal,
        undefined,
        origSharedMemory,
        initialRemoteMemory,
      );
      merged = initial.mergedPayload;
      appliedClientSettings = initial.appliedClientSettings;
      retryRemovedSkillIds = initial.removedSkillIds;
      retryIndependentRemote = initial.memoryIndependentRemote;
      retryReplacedSharedBaseline = Boolean(initial.memoryReplacedSharedBaseline);
      retryPositionalBase = initial.memoryPositionalBase;
      retryPositionalRemote = initial.memoryPositionalRemote;
    } else {
      merged = this.buildPayloadForPush(latestRemotePayload, scopes, clientSettings, false, warnings, skippedScopes, excludedScopes);
    }
    if (isStale()) return null;
    if (this.isSignOutLocked?.()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
        statusCode: 409,
        bypassStaleCheck: true,
      });
    }
    this.assertSyncAccountAllowed?.(accountId, {
      expectedUserId,
      strictActiveSync: true,
    });
    const retryRemoteMemory = typeof latestRemotePayload.memory === 'string' ? latestRemotePayload.memory : '';
    const retryHasSharedOrigin = Boolean(
      origSharedMemory !== undefined
      && !recoveredMemoryReconcile
      && (retryReplacedSharedBaseline || (preRetryLocal.memory.ok && preRetryLocal.memory.value === origSharedMemory)),
    );
    const retryReconciledMeta = recoveredMemoryReconcile
      ? {
          ...recoveredMemoryReconcile,
          ...(retryAcceptedLocal !== undefined
            ? { acceptedLocal: retryAcceptedLocal }
            : recoveredMemoryReconcile.localBeforeReconcile
              ? { acceptedLocal: recoveredMemoryReconcile.localBeforeReconcile }
              : {}),
        }
      : undefined;
    checkpointMemoryAttempt(
      merged,
      preRetryLocal,
      retryHasSharedOrigin ? origSharedMemory! : retryRemoteMemory,
      retryIndependentRemote,
      excludedScopes,
      !recoveredMemoryReconcile && (retryReplacedSharedBaseline || retryHasSharedOrigin),
      retryReconciledMeta,
      retryPositionalBase,
      retryPositionalRemote,
    );
    const second = await this.pushCloudSnapshot(clerkToken, {
      expectedVersion: first.conflict.version,
      updatedByDevice: deviceLabel,
      payload: merged,
    });
    if (isStale()) return null;
    if (second.ok) {
      return {
        ...second,
        payload: merged,
        appliedClientSettings,
        cloudCleared,
        retryUsed: true,
        prePutLocal: preRetryLocal,
        removedSkillIds: retryRemovedSkillIds,
        remoteMemory: retryIndependentRemote,
        ...(retryReconciledMeta ? { recoveredMemoryReconcile: retryReconciledMeta } : {}),
        ...(retryPositionalBase !== undefined && retryPositionalRemote !== undefined
          ? { positionalBaseText: retryPositionalBase, positionalRemoteText: retryPositionalRemote }
          : {}),
      };
    }
    throw Object.assign(new Error('Settings changed on another device while syncing. Try again.'), { statusCode: 409 });
  }
}
