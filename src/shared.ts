import type { GroupInstructions, NoteGroup } from './note-groups.ts';
import { shareEmail } from './share-contract.ts';
import { isSkillIcon, type SkillIcon } from './skill-icons.ts';
export type TaskStatus = 'preparing' | 'idle' | 'queued' | 'running' | 'waiting_input' | 'building' | 'reviewing' | 'interrupted' | 'failed' | 'uncertain' | 'deleting';
export interface Project { id: string; name: string; path: string; createdAt: number; /** For a Markdown document, the author's file that Papilot's copy follows. */ origin?: string; /** Automatically seeded bundled desktop demo paper. */ demo?: true }
export interface Attachment { id: string; projectId: string; name: string; size: number; mime: string }
export type BrowserResourceKind = 'figure' | 'element' | 'region' | 'paper' | 'reviews';
export interface BrowserResourceMeta {
  authors?: string[];
  venue?: string;
  publisher?: string;
  year?: string;
  doi?: string;
  arxiv?: string;
  pdfUrl?: string;
  decision?: string;
  reviewCount?: number;
  tagName?: string;
  role?: string;
  selector?: string;
  caption?: string;
  alt?: string;
  imgSrc?: string;
  dimensions?: { width: number; height: number };
}
export interface BrowserResource {
  id: string;
  kind: BrowserResourceKind;
  title: string;
  url: string;
  host: string;
  site?: string;
  favicon?: string;
  tabId?: string;
  /** Captured visual PNG stored in Papilot's project attachments store (native multimodal input + thumbnail). */
  image?: Attachment;
  subtitle?: string;
  badge?: string;
  excerpt?: string;
  /** Structured reference body (element text with LaTeX, BibTeX/abstract, or peer reviews). */
  content?: string;
  meta?: BrowserResourceMeta;
  capturedAt: number;
}
/** Wire representation sent by the client when submitting a message or new task. */
export type BrowserResourceInput = Omit<BrowserResource, 'image'> & { imageAttachmentId?: string };
export type UpdateChannel = 'stable' | 'dev';
export interface UpdateProgress {
  downloaded: number;
  total: number;
}
export type DesktopUpdateMode = 'layer' | 'auto-installer' | 'open-installer';
export interface UpdateStatus {
  // Present when the installation pins its own version (PAPILOT_INSTALL_METHOD).
  packageManager?: 'nix' | 'managed';
  // Present when the update must be downloaded manually (direct platform installer URL when known).
  downloadUrl?: string;
  // Optional release notes URL shown beside manual download links.
  releaseNotesUrl?: string;
  // Live download progress while phase === 'installing'.
  progress?: UpdateProgress;
  // Present while phase === 'installing' when the download can be canceled.
  canCancel?: boolean;
  // How the in-app desktop update applies (small code layer, automatic installer upgrade, or download & open installer).
  updateMode?: DesktopUpdateMode;
  // Filename of the downloaded installer opened for the user (e.g., macOS DMG).
  openedInstaller?: string;
  channel?: UpdateChannel;
  currentVersion: string; latestVersion: string | null;
  phase: 'idle' | 'checking' | 'available' | 'installing' | 'waiting' | 'restarting' | 'updated' | 'failed';
  checkedAt: number | null; error: string | null; canUpdate: boolean;
}
// unsent counts review updates the agent has not received; comments are the
// ones that ask for a revision. files are the manuscript files this task's
// accepted changes touched since its last delivery, relative to the repository
// root. accepted identifies the exact revision even if the file list is unchanged.
export interface ReviewJob { id?: string; phase: string; status: string; error?: string; details?: string[]; createdAt?: number; options?: { completed: number; total: number }; progress?: Partial<Record<'baseline' | 'revised', Omit<BuildProgress, 'startedAt'>>> }
export interface ReviewSummary { ready?: number; state: string; round: number | null; counts: Record<string, number>; unsent?: number; comments?: number; accepted?: string; files?: string[]; next?: string; job?: ReviewJob | null }
export interface PendingBuild { requestId: string; job?: string; runs: string[]; sendBack: boolean; restarts: number }
// previousStatus and previousError are where Check status returns the task
// once the engine confirms the action.
export interface PendingReview { returnNote?: Annotation; returnNotes?: Annotation[]; route: string; body: Record<string, unknown>; previousStatus: TaskStatus; previousError?: string | null }
// A task is saved with its first message queued before its manuscript copy
// exists, and prepared in the background: the review engine checks out the
// copy, and an AI review also compiles its PDF. A failed preparation keeps
// this record for Retry. submitted is saved before the engine is asked, so a
// task it never saw is deleted without it.
export interface TaskPreparation { submitted?: boolean }
export interface TaskCommitReview { token: string; files: string[]; diff: string; patches?: { path: string; diff: string }[] }
export interface TaskReconciliation {
  id: string; round: number; files: string[];
  sourceBase: string; sourceAccepted: string; base: string; ready: boolean;
  intent?: { mode: 'workspace' | 'commit'; message: string };
}
// Adapter-owned IDs; prefer native auto mode when offered, otherwise full access.
export type TaskPermissions = string;
export interface TaskPermissionOption { value: TaskPermissions; label: string; detail: string }
export function defaultTaskPermissions(options?: TaskPermissionOption[]): TaskPermissions {
  if (!options?.length) return 'workspace';
  if (options.some(option => option.value === 'auto')) return 'auto';
  if (options.some(option => option.value === 'full')) return 'full';
  return options[0].value;
}
/** An agent chosen for a helper step, such as resolving conflicts. */
export interface HelperChoice { agent: AgentId; model?: string; effort?: string; serviceTier?: string }
/** A manual relay turn (ChatGPT Pro web): waits for a pasted reply, then hands off to a local agent in the same task. */
export interface ManualTurn {
  runId: string;
  status: 'awaiting_reply' | 'implementing';
  executor?: { agent: AgentId; model: string | null; effort?: string | null };
}
export interface ManualGithubRemote { name: string; repository: string; url: string }
export interface ManualGithubSynced { remote: string; repository: string; branch: string; commit: string; url: string; reusedRemote: boolean }
export interface ManualGithubContext { remotes: ManualGithubRemote[]; synced: ManualGithubSynced | null; syncing: boolean; autoSync: boolean; syncError?: string | null }
export interface ChatgptProSettings { enabled: boolean; executor: HelperChoice | null; autoSyncGithub: boolean }
export type FollowUpBehavior = 'queue' | 'steer';
export interface QueuedRunSummary {
  id: string;
  text: string;
  createdAt: number;
  skill?: MessageMeta['skill'];
  attachments?: Attachment[];
  notesCount?: number;
  sendsFeedback?: boolean;
  editable: boolean;
}
export interface ManuscriptUpdateSource {
  taskId: string;
  title: string;
}
export interface ManuscriptUpdateSummary {
  ahead: boolean;
  base: string;
  tree?: string;
  files: string[];
  added: number;
  removed: number;
  places?: string[];
  sources?: ManuscriptUpdateSource[];
  changes?: FileEdit[];
}
// A silent sync can carry an earlier notification that still needs retry.
export function pendingSyncNotification(pending: Task['pendingManuscriptSync']) {
  return pending?.notifyPending ? pending : pending?.retryNotification;
}

export function pendingNotificationId(pending: Task['pendingManuscriptSync']) {
  const notification = pendingSyncNotification(pending);
  return notification?.revision ?? notification?.id ?? null;
}

export interface TaskSyncTarget {
  pendingNotificationId?: string | null;
  taskId: string;
  title: string;
  status: TaskStatus;
  overlapping: boolean;
  overlappingFiles: string[];
  ahead: boolean;
}
export interface ManuscriptSyncMeta {
  mode: 'context' | 'notify';
  sourceTaskId?: string;
  sourceTitle?: string;
  sources?: ManuscriptUpdateSource[];
  files: string[];
  added: number;
  removed: number;
  places?: string[];
  note?: string;
  pendingContext?: boolean;
}
export interface PendingManuscriptSync {
  id: string;
  /** Overrides the timeline ID when the same sync is revised in place. */
  revision?: string;
  previousItemIds?: string[];
  notifyPending?: boolean;
  note?: string;
  syncedAt: number;
  base: string;
  target: string;
  sourceTaskId?: string;
  sourceTitle?: string;
  sources?: ManuscriptUpdateSource[];
  files: string[];
  added: number;
  removed: number;
  places?: string[];
  diffSummary: string;
}
export interface TaskSyncResult {
  pendingNotificationId?: string | null;
  taskId: string;
  status: 'synced' | 'up_to_date' | 'conflict' | 'stale' | 'error';
  error?: string;
  mode: 'context' | 'notify';
  files: string[];
  conflicts?: string[];
  added?: number;
  removed?: number;
  places?: string[];
  sources?: ManuscriptUpdateSource[];
  worktreeUpdated?: boolean;
  notified?: boolean;
  runId?: string;
  itemId?: string;
}
export interface Task {
  /** Active manual relay turn for ChatGPT Pro (web). */
  manualTurn?: ManualTurn | null;
  /** The local agent that last ran an implementation turn on this manual task's thread. */
  manualExecutor?: { agent: AgentId; model: string | null; effort?: string | null } | null;
  // Papilot 0.13 and earlier switched agents by replaying a task's original
  // request in a new task; forked tasks also link to the task they branched from.
  restart?: { taskId: string; kind?: 'restart' | 'fork'; forkPoint?: { itemId?: string; beforeItemId?: string }; draftAttachments?: Attachment[] };
  // The agent's session has not seen the task's earlier conversation, as
  // after switching agents; its next turn is given it.
  handoff?: boolean;
  permissions?: TaskPermissions;
  mode?: 'edit' | 'review' | 'citations';
  // A citation check: its progress, and whether the paper's PDF shows its findings.
  citationCheck?: { show: boolean; state?: CitationCheckState | null };
  aiReview?: { key: string; notes?: number; revision?: number };
  // Accepted changes remain isolated until the author applies them.
  reconciliation?: TaskReconciliation | null;
  /** The conflict-resolution agent the author chose when applying: it
   *  prepares the merge suggestion if the manuscript changed in overlapping
   *  passages. Absent, the task's own agent does. */
  mergeAgent?: HelperChoice | null;
  /** The agent the task goes back to once the merge suggestion that the
   *  conflict-resolution agent prepared is resolved. */
  mergeReturn?: { agent: AgentId; model: string | null; effort?: string | null; serviceTier?: string; permissions?: TaskPermissions } | null;
  deferred?: boolean;
  /** from: the tree the accepted changes are measured from, so applied edits can be traced back to the task. */
  delivery?: { mode: 'workspace' | 'commit' | 'branch'; accepted: string; from?: string; syncedBase?: string; workspaceAccepted?: string; origins?: { from: string; accepted: string }[]; branch?: string; commit?: string; pending?: boolean } | null;
  id: string; projectId: string; name: string; title: string; instructions: string;
  titleSource?: 'prompt' | 'generated' | 'manual'; titleRevision?: number; titleGeneration?: 'pending' | 'failed' | null;
  /** How full the agent's context window was after its latest reply. */
  context?: ContextUsage | null;
  worktree: string; /** The root document the task compiles, as the review engine recorded it. */ document?: string; threadId: string | null; turnId: string | null; agent?: AgentId; model: string | null; effort?: string | null; serviceTier?: string;
  // The agent's thread was started with Papilot's view_pdf tool.
  viewPdf?: boolean;
  /** The writing memory the agent's conversation last received (memoryDigest), '' or absent for none. */
  memoryDigest?: string;
  /** Preferences Papilot noticed after this task's review, offered beside its save step. */
  memory?: MemorySuggestion[];
  status: TaskStatus; createdAt: number; updatedAt: number; feedbackCursor: number;
  archivedAt?: number | null;
  error: string | null; review: ReviewSummary | null;
  pauseVersion?: number; holdVersion?: number; pendingRunId?: string | null;
  pendingSteer?: { targetAttempt: string; steerRunId: string } | null;
  pendingReview?: PendingReview | null;
  // Persist before submission so reconnects resume the same build and run links.
  pendingBuild?: PendingBuild | null;
  // Present until the task's manuscript copy exists (see TaskPreparation).
  preparation?: TaskPreparation | null;
  /** True when the latest turn failed and can be retried via POST /api/tasks/:id/retry. */
  canRetry?: boolean;
  /** Effective agent for retrying a failed turn. */
  retryAgent?: AgentId;
  /** The run ID that produced the current failed status, or null when another operation failed. */
  failedRunId?: string | null;
  /** Follow-up runs queued behind an active turn, in execution order. */
  queuedRuns?: QueuedRunSummary[];
  /** Additional paths included by the review engine in manuscript snapshots. */
  syncPaths?: string[];
  /** Kept until the engine outcome and the corresponding timeline entry are durable. */
  pendingSyncOperation?: {
    id: string; fromBase: string; mode: 'context' | 'notify'; startedAt: number;
    note?: string; sourceTaskId?: string;
  } | null;
  /** The current sync chip. A newer silent delta can coexist with an earlier notification awaiting retry. */
  pendingManuscriptSync?: (PendingManuscriptSync & {
    /** Unmerged generations when the summary covers more than one silent sync. */
    contextEntries?: PendingManuscriptSync[];
    retryNotification?: PendingManuscriptSync;
  }) | null;
  /** Timestamp of the last manuscript sync into this task's worktree. */
  lastSyncedAt?: number;
}
export function isSyncEligibleTask(task: Task, projectPath: string): boolean {
  return !task.archivedAt
    && task.mode !== 'review'
    && task.mode !== 'citations'
    && !task.preparation
    && task.status !== 'deleting'
    && Boolean(task.worktree)
    && task.worktree !== projectPath;
}

// A task the author is through with, so the saved result can offer archiving:
// every change of its last result is decided, no comment or rejection
// waits to go back to the agent, and what was accepted has left the task
// (applied or committed). An answer without manuscript changes is finished too.
export function taskFinished(task: Task) {
  const review = task.review;
  if (task.status !== 'reviewing' || !review || task.reconciliation || task.pendingReview || task.delivery?.pending || review.counts?.pending || review.state === 'build_failed') return false;
  const unsent = review.unsent ?? ['accepted', 'rejected', 'commented'].reduce((count, kind) => count + (review.counts?.[kind] || 0), 0);
  if ((review.comments ?? unsent) > 0 || (unsent > 0 && !review.counts?.accepted)) return false;
  if (review.round === null) return true;
  return review.state === 'done' && review.files?.length === 0 && task.delivery?.mode !== 'branch';
}
// reviewRound is 0 while awaiting a result, null when no changes were produced,
// or the published round. Older runs omit it. model is the one the turn started
// with; usage records keep it when the task's model changes during the turn.
// startedAt: when Papilot sent the run to its agent; a run cancelled while queued has none.
export interface Run { workflowAudit?: { fingerprint: string; report: string; files: string[] }; id: string; attemptId?: string; privateInputAttempt?: string; turnId?: string; taskId: string; requestKey: string; prompt: string; displayText?: string; meta?: MessageMeta; queueOrder?: number; queuedOnly?: boolean; manualPreparing?: boolean; reviewRequestOnly?: true; model?: string | null; attachments?: Attachment[]; feedbackCursor?: number; feedbackAfter?: number; feedbackBasePrompt?: string; deliveredSyncId?: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted' | 'uncertain'; createdAt: number; startedAt?: number; finishedAt: number | null; reviewRound?: number | null; noteRounds?: Record<number, number>; noteOptionsRequested?: boolean; noteOptions?: PreparedNoteOptions[]; noteLinksRequested?: boolean; noteLinks?: DeclaredNoteLink[] }
/** One part of what fills the context window; ids are named in the web app. */
export interface ContextPart { id: string; tokens: number }
/** breakdown: the parts, when the agent can tell them apart, adding up to the window. */
export interface ContextUsage { tokens: number; window: number; breakdown?: ContextPart[] }
/** What a tool call did, when the agent says so: the chat words, groups and marks it by kind. */
export interface ToolCallInfo { kind: string; target?: string; lines?: string; place?: ToolPlace }
/** Where a read was in the paper: the sections it covered and the PDF pages they print on. */
export interface ToolPlace { sections: { number: string; title: string }[]; more?: number; partial?: boolean; pages?: number[] }
// parent: in Collaboration mode, the delegation whose worker took this step.
export interface TimelineItem { id: string; taskId: string; type: string; text: string; rawText?: string; detail?: string; status?: string; createdAt: number; meta?: MessageMeta; tool?: ToolCallInfo; pages?: PageView[]; changes?: FileEdit[]; parent?: string }
// Writing memory: lasting preferences agents follow in later tasks. personal
// is ~/.papilot/memory.md, paper the checkout-only .papilot/memory.local.md,
// shared the repository's .papilot/memory.md that coauthors receive with Git.
export type MemoryScope = 'personal' | 'paper' | 'shared';
export interface MemoryFile { scope: MemoryScope; rules: string[]; revision: string; path: string }
/** language: the language suggested preferences are written in, a language ID or 'auto'. */
export interface MemoryCatalog { files: MemoryFile[]; shareable: boolean; learning: boolean; language: string }
// A preference Papilot noticed in the author's reviews, with the examples
// it is based on. replaces names a rule the suggestion refines; scope starts
// where that rule is. saved records what Remember did, so Undo reverses
// exactly that: existing when the rule was already there, replaced and its
// scope when one went away.
/** What prompted a suggestion, copied from a task's evidence: the author's words, or a change they rejected (the agent's text and the text they kept). */
export interface MemoryExample { task: string; title?: string; said?: string; rejected?: string; kept?: string }
export interface MemorySuggestion { id: string; text: string; scope: MemoryScope; examples: MemoryExample[]; replaces?: string; status: 'pending' | 'saved' | 'dismissed'; saved?: { scope: MemoryScope; text: string; existing?: true; replaced?: string; replacedScope?: MemoryScope } }
/** A file an agent changed: its diff, and where in the paper the changes are. */
export interface FileEdit { path: string; diff?: string; added: number; removed: number; places?: EditPlace[] }
/** Changes within one part of the paper: its sections (innermost last), the page it starts on, and the lines changed. */
export interface EditPlace { sections: { number: string; title: string }[]; page?: string; lines: string; added: number; removed: number }
/** A page an agent looked at, kept by Papilot so the chat can show it. */
export interface PageView { index: number; label: string | null; file: string }
// A user message can run a skill or carry review feedback; the chat shows
// those as what they are rather than as the prompt the agent receives.
// Papilot itself sends the agent a build its own edits broke.
export interface NoteAnchor { sources: { file: string; lines: [number, number] }[]; round?: number }
export interface ChatPlace { itemId: string; speaker: string; createdAt: number; startOffset?: number; endOffset?: number }
// paper: where a note made in the task's PDF reader was, so its page can be
// shown to the agent; chat: where a note made on a chat message was;
// context: what the agent is told beyond its location.
/** A note as a prompt and the chat show it. `reviewer` names a share-link reviewer whose words it carries. */
export interface NoteSummary { reviewer?: { id?: string; name: string }; group?: NoteGroup; kind?: MarkKind; stamp?: string; where: string; quote: string; comment: string; id?: string; anchor?: NoteAnchor; context?: string[]; paper?: { page: number; rects: [number, number, number, number][]; round?: number; side?: 'before' | 'after'; key?: string; build?: string; noImage?: boolean }; chat?: ChatPlace }
export interface NoteChange { round: number; stop: number; units: string[]; state: 'pending' | 'accepted' | 'rejected' | 'commented' | 'mixed'; match: 'source' | 'quote' | 'agent' }
export interface NoteReturnState { returned: boolean; undoReturnAt?: number }
export interface RemovedNoteReturn { id: string; projectId: string; createdAt: number; originalId: string }
export interface NoteReturnReceipt extends NoteReturnState { key: string; annotation?: Annotation; removed?: RemovedNoteReturn; moved?: boolean }
export interface NoteResult extends Partial<NoteReturnState> { key: string; itemId: string; index: number; note: NoteSummary; round: number | null; state: 'waiting' | 'unmatched' | 'matched'; changes: NoteChange[] }
export interface NoteOptionEdit { unit: string; text: string; before?: number; after?: number }
export interface NoteOptionMeta {
  recommended?: boolean;
  rigor?: 'pass' | 'warn' | 'fail';
  lineDelta?: number;
  consensus?: string[];
  model?: string;
  synthesized?: boolean;
}
export interface NoteOption { id: string; label: string; reason?: string; meta?: NoteOptionMeta; previewError?: string; edits: NoteOptionEdit[] }
export const NOTE_ALTERNATIVE_RANGES = { few: [1, 2], balanced: [2, 3], many: [3, 5] } as const;
export type NoteAlternativeRange = keyof typeof NOTE_ALTERNATIVE_RANGES;
export const noteAlternativeRange = (value: unknown): NoteAlternativeRange => typeof value === 'string' && Object.hasOwn(NOTE_ALTERNATIVE_RANGES, value) ? value as NoteAlternativeRange : 'few';
// The requested range is guidance. Keep useful responses outside it bounded.
export const MAX_NOTE_ALTERNATIVES = 6;
// Prepared by the editing agent or collaboration race in the same turn, before review-unit IDs exist.
export interface PreparedNoteOptions { note: number; current: { label: string; reason: string; meta?: NoteOptionMeta }; options: { label: string; reason: string; meta?: NoteOptionMeta; edits: { file: string; find: string; replace: string }[] }[] }
// Declared by the editing agent (or collaboration worker) in the same turn to link edits to numbered notes.
export interface DeclaredNoteLinkEdit { file: string; text?: string; removed?: string; textSpan?: [number, number]; removedSpan?: [number, number]; oldRange?: [number, number]; baseHash?: string }
export interface DeclaredNoteLink { note: number; edits: DeclaredNoteLinkEdit[] }
export interface NoteOptions { noteReturn?: NoteReturnState & { annotation?: Annotation; moved?: boolean }; before?: Record<string, string>; round: number; key: string; options: NoteOption[]; selected?: string; locked?: string; comparisonKey?: string }
export interface CollaborationDispatchWorker {
  itemId: string;
  agent: CollaborationWorkerAgent;
  model: string;
}
export interface CollaborationDispatchEntry {
  clusterId: string;
  notes: number[];
  file: string;
  laneId: string;
  laneName: string;
  laneIcon?: SkillIcon;
  mode: 'assign' | 'race' | 'answer';
  itemId: string;
  workers: CollaborationDispatchWorker[];
  judge?: CollaborationDispatchWorker;
}
export interface CollaborationDispatchMeta {
  strategy: CollaborationStrategy;
  router: { agent: CollaborationWorkerAgent; model: string };
  entries: CollaborationDispatchEntry[];
  reason?: string;
}
export interface CollaborationRaceResultMeta {
  winnerModel: string;
  winnerItemIds: string[];
  synthesized?: boolean;
}
export type UserMessageIntent = 'steer' | 'promoted_queued_to_steer';
// request: the author's own overall request sent with notes, which the prompt otherwise only embeds.
export interface MessageMeta { attachments?: Attachment[]; browserResources?: BrowserResource[]; skill?: { id: string; name: string; icon?: SkillIcon }; notes?: NoteSummary[]; request?: string; groupInstructions?: GroupInstructions; feedback?: FeedbackSummary; sendsFeedback?: boolean; build?: BuildFailure; author?: Author; advisor?: string; dispatch?: CollaborationDispatchMeta; raceResult?: CollaborationRaceResultMeta; intent?: UserMessageIntent; answered?: AnsweredQuestion[]; manuscriptSync?: ManuscriptSyncMeta }
// Who wrote a message or note. Notes the local owner writes carry no author;
// a reviewer's note from a share link is a 'guest', a note read from a PDF's
// annotations is a 'pdf-import' (older imports have only the id 'pdf-import').
// Messages and notes from older shared workspaces have no kind.
export type AuthorKind = 'owner' | 'guest' | 'pdf-import';
export const AUTHOR_KINDS: readonly AuthorKind[] = ['owner', 'guest', 'pdf-import'];
export const isAuthorKind = (value: unknown): value is AuthorKind => typeof value === 'string' && (AUTHOR_KINDS as readonly string[]).includes(value);
/** color: an optional #rrggbb for the author's avatar; without it the color follows the id. */
/** `email`: the verified address of the account a reviewer signed in with (docs/share-links.md). */
export interface Author { id: string; name: string; kind?: AuthorKind; color?: string; email?: string }
const CONTROL = /[\u0000-\u001f\u007f]/;
const cleanId = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 200 && !CONTROL.test(value) ? value.trim() : '';
// A display name is one line; a longer one is cut rather than lost.
const cleanName = (value: unknown) => typeof value === 'string' ? [...value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, 120).join('').trim() : '';
/** The author as stored, or undefined when it has no usable id or name. Unknown kinds and invalid colors are dropped. */
export function normalizeAuthor(value: unknown): Author | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const id = cleanId(raw.id), name = cleanName(raw.name);
  if (!id || !name) return undefined;
  const kind = isAuthorKind(raw.kind) ? raw.kind : id === 'pdf-import' ? 'pdf-import' : undefined;
  const color = typeof raw.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color.trim()) ? raw.color.trim().toLowerCase() : undefined;
  const email = shareEmail(raw.email);
  return { id, name, ...(kind ? { kind } : {}), ...(color ? { color } : {}), ...(email ? { email } : {}) };
}
/** The shared review comment a note was imported from (docs/share-links.md). */
export interface AnnotationShare { shareId: string; commentId: string; participantId: string }
export function normalizeAnnotationShare(value: unknown): AnnotationShare | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const shareId = cleanId(raw.shareId), commentId = cleanId(raw.commentId), participantId = cleanId(raw.participantId);
  return shareId && commentId && participantId ? { shareId, commentId, participantId } : undefined;
}
// A failed review build as the engine reports it; log is the compiler log's path.
export interface BuildFailure { error: string; details: string[]; log?: string }
export interface FeedbackSummary { round: number | null; accepted: number; rejected: number; undone: number; comments: { where: string; text: string }[]; buildError?: boolean }
export interface Skill { output?: 'annotations'; id: string; name: string; description: string; hint: string; icon?: SkillIcon; source: 'builtin' | 'user' | 'paper' }
// A question an agent asks mid-turn. Agents without an "Other" choice send
// isOther: false; multiSelect lets several options answer one question.
export interface AgentQuestionOption { label: string; description?: string }
export interface AgentQuestion { id: string; header?: string; question: string; options?: AgentQuestionOption[]; literalOptions?: boolean; multiSelect?: boolean; isOther?: boolean; isSecret?: boolean; secret?: boolean }
export const isSecretQuestion = (question: Pick<AgentQuestion, 'isSecret' | 'secret'>) => Boolean(question?.isSecret || question?.secret);
// The answer protocol sends trimmed labels, without descriptions or IDs.
// Keep the first occurrence in display order for each possible answer.
export function questionOptions(question: AgentQuestion) {
  const options = new Map<string, AgentQuestionOption>();
  for (const option of question.options ?? []) {
    const label = typeof option?.label === 'string' ? option.label.trim() : '';
    if (label && !options.has(label)) options.set(label, { ...option, label });
  }
  return [...options.values()];
}
// Drafts and replies use object keys, so IDs must be distinct strings.
export function hasUniqueQuestionIds(questions: readonly AgentQuestion[]): boolean {
  if (!Array.isArray(questions)) return false;
  const seen = new Set<string>();
  for (const question of questions) {
    if (typeof question?.id !== 'string' || seen.has(question.id)) return false;
    seen.add(question.id);
  }
  return true;
}
/** What the author answered, kept in the timeline. A secret answer is recorded as given, never as written. */
export interface AnsweredQuestion { question: string; header?: string; answers: string[]; secret?: true; literalOptions?: boolean }
export interface PendingRequest { id: string; taskId: string; method: string; params: Record<string, any>; createdAt: number }
export type VoiceCloud = 'openai' | 'xai' | 'elevenlabs' | 'openrouter';
export interface VoiceOptions {
  provider: 'local' | VoiceCloud;
  model: string;
  language: string;
  translate: boolean;
  acceleration: 'cpu' | 'auto' | `gpu:${string}`;
  cue?: string;
  filterSilence: boolean;
  fillers: boolean;
  dictionary: string;
  unload: number;
}
export interface VoiceStatus {
  supported: boolean;
  local: boolean;
  configured: VoiceCloud[];
  models: {
    id: string; name: string; size: number; license: string; installed: boolean; linked?: boolean;
    languages: string[]; supportsTranslation: boolean; supportsLanguageDetection: boolean; supportsStreaming: boolean;
    benchmark?: { accuracy: Record<string, { grade: string; errorPercent: number }>; secondsPer30s: { cpu?: number | null; accelerated: number | null } };
  }[];
  tier?: 'cpu' | 'accelerated';
  devices?: { id: string; name: string }[];
  environmentKeys?: VoiceCloud[];
  download?: { id: string; bytes: number; total: number };
  failed?: string;
  loaded?: string;
}

export type AgentId = 'papilot' | 'pi' | 'codex' | 'claude' | 'antigravity' | 'kimi' | 'cursor' | 'copilot' | 'grok' | 'opencode' | 'qwen' | 'glm' | 'zcode' | 'deepseek' | 'qoder' | 'codebuddy' | 'workbuddy' | 'omp' | 'collaboration' | 'chatgpt';
// Every agent Papilot can drive, in menu order. Only the ones found on the host are offered.
export const AGENT_IDS: AgentId[] = ['papilot', 'pi', 'codex', 'claude', 'cursor', 'copilot', 'grok', 'antigravity', 'kimi', 'glm', 'zcode', 'deepseek', 'qwen', 'opencode', 'qoder', 'codebuddy', 'workbuddy', 'omp', 'collaboration', 'chatgpt'];
export const AGENT_NAMES: Record<AgentId, string> = { papilot: 'Papilot Writer', pi: 'Pi', codex: 'Codex', claude: 'Claude', cursor: 'Cursor', copilot: 'Copilot', grok: 'Grok', antigravity: 'Antigravity', kimi: 'Kimi', glm: 'GLM', zcode: 'ZCode', deepseek: 'DeepSeek', qwen: 'Qwen', opencode: 'OpenCode', qoder: 'Qoder', codebuddy: 'CodeBuddy', workbuddy: 'WorkBuddy', omp: 'omp', collaboration: 'Collaboration mode', chatgpt: 'ChatGPT Pro (web)' };
export const usesCodex = (id: AgentId) => id === 'codex';
export const isManualAgent = (id: AgentId | undefined) => id === 'chatgpt';
// Collaboration mode: a fast router assigns annotations to per-task lanes
// (single-model direct execution or 2–4 model parallel racing), with a
// rigorous judge selecting the default proposal and exposing alternatives inline.
export type CollaborationStrategy = 'balanced' | 'fast' | 'thorough';
export const COLLABORATION_STRATEGIES: CollaborationStrategy[] = ['balanced', 'fast', 'thorough'];
export const isCollaborationStrategy = (value: unknown): value is CollaborationStrategy => typeof value === 'string' && COLLABORATION_STRATEGIES.includes(value as CollaborationStrategy);
export type CollaborationRole = 'quick' | 'polish' | 'rigorous';
export const COLLABORATION_ROLES: CollaborationRole[] = ['quick', 'polish', 'rigorous'];
export type BuiltinCollaborationLaneId = 'quick' | 'polish' | 'rigorous' | 'layout';
export const BUILTIN_COLLABORATION_LANES: BuiltinCollaborationLaneId[] = ['quick', 'polish', 'rigorous', 'layout'];
export const MAX_COLLABORATION_LANES = 8;
export type CollaborationSlot = 'router' | CollaborationRole | 'judge';
// A helper may change only its delegated files. omp's own approval rules and path
// syntax can bypass the requests Papilot checks, so it is not offered as one.
export type CollaborationWorkerAgent = Exclude<AgentId, 'collaboration' | 'chatgpt' | 'omp'>;
export const COLLABORATION_WORKERS: CollaborationWorkerAgent[] = AGENT_IDS.filter((id): id is CollaborationWorkerAgent => id !== 'collaboration' && id !== 'chatgpt' && id !== 'omp');
export interface CollaborationRoute { agent: CollaborationWorkerAgent; model: string | null; effort: string | null; serviceTier?: string | null }
export type CollaborationRoutes = Record<CollaborationRole, CollaborationRoute | null>;
export interface CollaborationLane {
  id: string;
  name: string;
  description: string;
  models: CollaborationRoute[];
  icon?: SkillIcon;
  custom?: boolean;
}
export const DEFAULT_COLLABORATION_LANE_DEFS: Record<BuiltinCollaborationLaneId, { name: string; description: string }> = {
  quick: { name: 'Simple edits', description: 'Typos, punctuation, word swaps, and minor mechanical fixes' },
  polish: { name: 'Prose & polish', description: 'Clarity, flow, conciseness, phrasing, and academic tone' },
  rigorous: { name: 'Math & rigorous', description: 'Proofs, lemmas, typing rules, claims, citations, and technical correctness' },
  layout: { name: 'Layout & LaTeX', description: 'Tables, figures, spacing, macros, formatting, and visual layout' },
};
export interface CollaborationResolved {
  router: CollaborationRoute | null;
  judge: CollaborationRoute | null;
  routes: CollaborationRoutes;
  racers: CollaborationRoute[];
  lanes: CollaborationLane[];
}
export interface CollaborationConfig {
  router: CollaborationRoute | null;
  judge: CollaborationRoute | null;
  routes: CollaborationRoutes;
  racers: CollaborationRoute[];
  lanes?: CollaborationLane[];
}
export interface CollaborationSettings extends CollaborationConfig {
  enabled: boolean;
  resolved?: CollaborationResolved;
  readOnlyAgents?: Partial<Record<CollaborationWorkerAgent, boolean>>;
}
export const MAX_COLLABORATION_RACERS = 4;
export const DEFAULT_COLLABORATION_CONFIG: CollaborationConfig = {
  router: null,
  judge: null,
  routes: { quick: null, polish: null, rigorous: null },
  racers: [],
  lanes: [],
};
export function validRoute(value: unknown): value is CollaborationRoute {
  if (!value || typeof value !== 'object') return false;
  const route = value as Record<string, unknown>;
  const optional = (field: unknown) => field === undefined || field === null || (typeof field === 'string' && field.length <= 300 && !field.includes('\0'));
  return typeof route.agent === 'string' && COLLABORATION_WORKERS.includes(route.agent as CollaborationWorkerAgent)
    && optional(route.model) && optional(route.effort) && optional(route.serviceTier);
}
export function normalizeRoute(value: unknown): CollaborationRoute | null {
  if (!validRoute(value)) return null;
  const text = (field: unknown) => typeof field === 'string' && field.trim() ? field.trim() : null;
  const model = text(value.model), effort = text(value.effort), serviceTier = text(value.serviceTier);
  return { agent: value.agent, model, effort, ...(value.agent === 'codex' && serviceTier && serviceTier !== 'default' ? { serviceTier } : {}) };
}
function dedupeRoutes(list: unknown[]): CollaborationRoute[] {
  const seen = new Set<string>();
  const out: CollaborationRoute[] = [];
  for (const entry of list) {
    const normalized = normalizeRoute(entry);
    if (!normalized) continue;
    const key = `${normalized.agent}\0${normalized.model || ''}\0${normalized.effort || ''}\0${normalized.serviceTier || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= MAX_COLLABORATION_RACERS) break;
  }
  return out;
}
// A route update from a client: every role may be null (auto) or a valid route.
export function validRoutes(value: unknown): value is CollaborationRoutes {
  if (!value || typeof value !== 'object') return false;
  return COLLABORATION_ROLES.every(role => {
    const route = (value as Record<string, unknown>)[role];
    return route === null || validRoute(route);
  });
}
export function validRacers(value: unknown): value is CollaborationRoute[] {
  return Array.isArray(value) && value.length <= MAX_COLLABORATION_RACERS && value.every(validRoute);
}
export const MAX_CUSTOM_COLLABORATION_LANES = MAX_COLLABORATION_LANES - BUILTIN_COLLABORATION_LANES.length;
export function validLanes(value: unknown): value is CollaborationLane[] {
  if (!Array.isArray(value) || value.length > MAX_COLLABORATION_LANES) return false;
  const ids = new Set<string>();
  let customCount = 0;
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return false;
    const lane = entry as Record<string, unknown>;
    if (typeof lane.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(lane.id) || ids.has(lane.id)) return false;
    ids.add(lane.id);
    if (!(BUILTIN_COLLABORATION_LANES as string[]).includes(lane.id) && ++customCount > MAX_CUSTOM_COLLABORATION_LANES) return false;
    if (typeof lane.name !== 'string' || !lane.name.trim() || lane.name.length > 60 || lane.name.includes('\0')) return false;
    if (typeof lane.description !== 'string' || lane.description.length > 260 || lane.description.includes('\0')) return false;
    if (lane.icon !== undefined && !isSkillIcon(lane.icon)) return false;
    if (!validRacers(lane.models)) return false;
  }
  return true;
}
export function normalizeLanes(value: unknown): CollaborationLane[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: CollaborationLane[] = [];
  let customCount = 0;
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const lane = entry as Record<string, unknown>;
    const rawId = typeof lane.id === 'string' ? lane.id.trim().toLowerCase() : '';
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(rawId) || seen.has(rawId)) continue;
    const builtin = (BUILTIN_COLLABORATION_LANES as string[]).includes(rawId);
    if (!builtin && customCount >= MAX_CUSTOM_COLLABORATION_LANES) continue;
    seen.add(rawId);
    if (!builtin) customCount++;
    const def = builtin ? DEFAULT_COLLABORATION_LANE_DEFS[rawId as BuiltinCollaborationLaneId] : null;
    const name = typeof lane.name === 'string' && lane.name.trim() ? lane.name.trim().slice(0, 60) : (def?.name || rawId);
    const description = typeof lane.description === 'string' ? lane.description.trim().slice(0, 260) : (def?.description || '');
    const models = Array.isArray(lane.models) ? dedupeRoutes(lane.models) : [];
    const icon = !builtin && isSkillIcon(lane.icon) ? lane.icon : undefined;
    out.push({ id: rawId, name, description, models, ...(icon ? { icon } : {}), ...(!builtin ? { custom: true } : {}) });
    if (out.length >= MAX_COLLABORATION_LANES) break;
  }
  return out;
}
// Saved routes are validated field by field; anything else falls back to auto (null).
export function collaborationRoutes(value: unknown, legacy = false): CollaborationRoutes {
  const saved = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return Object.fromEntries(COLLABORATION_ROLES.map(role => {
    const normalized = normalizeRoute(saved[role]);
    // Legacy v1 stored `{ agent: 'codex', model: null, effort: null }` as its
    // untouched default. Treat that as Auto so v1 users are not locked to Codex.
    if (legacy && normalized && normalized.agent === 'codex' && !normalized.model && !normalized.effort && !normalized.serviceTier) return [role, null];
    return [role, normalized];
  })) as CollaborationRoutes;
}
export function collaborationConfig(value: unknown, legacyRoutes?: unknown): CollaborationConfig {
  if (value && typeof value === 'object') {
    const saved = value as Record<string, unknown>;
    const racers = Array.isArray(saved.racers) ? dedupeRoutes(saved.racers) : [];
    const lanes = normalizeLanes(saved.lanes);
    return {
      router: normalizeRoute(saved.router),
      judge: normalizeRoute(saved.judge),
      routes: collaborationRoutes(saved.routes),
      racers,
      lanes,
    };
  }
  if (legacyRoutes && typeof legacyRoutes === 'object') {
    return { ...DEFAULT_COLLABORATION_CONFIG, routes: collaborationRoutes(legacyRoutes, true), lanes: [] };
  }
  return { ...DEFAULT_COLLABORATION_CONFIG, routes: { ...DEFAULT_COLLABORATION_CONFIG.routes }, racers: [], lanes: [] };
}
// Papilot Writer's providers: subscriptions it signs in to, and API keys
// stored by Papilot or read from the environment.
export interface WriterProvider { id: string; name: string; kind: 'login' | 'key' | 'custom' | 'gateway'; env?: string; configured: boolean; source: 'stored' | 'environment' | null }
export type WriterApiFormat = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai';
/** Validate an HTTPS (or localhost HTTP) gateway URL without credentials, a
 *  query or a fragment. Model discovery may also pin it to an allowed origin. */
export function validateGatewayBaseUrl(rawUrl: unknown, allowedOrigin?: string): string | null {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed || trimmed.length > 2048 || /[?#]/.test(trimmed)) return null;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return null; }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if ((parsed.protocol !== 'https:' && !(loopback && parsed.protocol === 'http:')) || parsed.username || parsed.password) return null;
  if (allowedOrigin && parsed.origin !== allowedOrigin) return null;
  return parsed.href.replace(/\/+$/, '');
}

/** The saved-key identity used by both the settings form and the server. */
export function customApiBaseUrl(rawUrl: unknown, api: WriterApiFormat): string | null {
  const url = validateGatewayBaseUrl(rawUrl);
  if (!url || url.length > 2048) return null;
  // Earlier releases also accepted a full Chat Completions URL.
  return api === 'openai-completions' ? url.replace(/(?:\/+chat\/completions)+$/, '') : url;
}

export const WRITER_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type WriterEffort = typeof WRITER_EFFORTS[number];
export function writerEfforts(api: WriterApiFormat, advertised = false): readonly WriterEffort[] {
  if (api === 'google-generative-ai') return ['minimal', 'low', 'medium', 'high'];
  if (api === 'anthropic-messages') return advertised ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high'];
  return WRITER_EFFORTS;
}
export const CUSTOM_MODEL_DEFAULTS = { contextWindow: 32768, maxTokens: 4096 } as const;
export interface WriterModelSettings {
  contextWindow?: number;
  maxTokens?: number;
  effort?: WriterEffort | 'off';
  efforts?: WriterEffort[];
}
export interface WriterCustomApi extends WriterModelSettings { baseUrl: string; model: string; api?: WriterApiFormat }
export interface WriterListedModel extends WriterModelSettings { id: string }
export interface WriterLogin { id: string; provider: string; name: string; status: 'waiting' | 'done' | 'failed' | 'cancelled'; url: string | null; instructions: string | null; error: string | null; startedAt: number }
export interface WriterAuth { providers: WriterProvider[]; logins: WriterLogin[]; customApi?: WriterCustomApi; gatewayOnly?: boolean }
export const isAgentId = (value: unknown): value is AgentId => AGENT_IDS.includes(value as AgentId);
/** source: where an agent with several model providers gets this model, such as a subscription. */
export interface AgentModel { id: string; name: string; source?: string; isDefault: boolean; efforts: string[]; defaultEffort: string | null; serviceTiers?: string[] }

export function modelServiceTier(model: AgentModel | undefined, tier?: string) {
  return tier && model?.serviceTiers?.includes(tier) ? tier : 'default';
}

// Use a known catalog to resolve saved speeds. Omitted speeds inherit the host default.
export function effectiveServiceTier(model: AgentModel | undefined, tier?: string) {
  return tier && model ? modelServiceTier(model, tier) : tier;
}
// The account's included usage: rolling windows (minutes long, reset time in ms) and credits.
export interface UsageWindow { usedPercent: number; minutes: number | null; resetsAt: number | null; scope?: string; label?: string }
export interface Usage { plan: string | null; windows: UsageWindow[]; credits: { unlimited: boolean; balance: number | null } | null; reached: boolean }
// installed is false when the agent was not found on the host (no CLI, SDK
// credentials or key); such agents are not offered. Older servers omit it.
// hidden: collaboration mode is not enabled, or the author turned the agent
// off in Settings → Agents. hiddenModels: models left out of the pickers.
export interface RuntimeStatus { hidden?: boolean; hiddenModels?: string[]; permissionOptions?: TaskPermissionOption[]; supportsReadOnlyTasks?: false; canRefresh?: boolean; connected: boolean; authenticated: boolean; authenticationUnchecked?: true; account: string | null; error: string | null; models: AgentModel[]; usage?: Usage | null; installed?: boolean }
// A starred agent/model entry shown in the Favorites rail and bound to Cmd/Ctrl+1..9.
export interface FavoriteModel {
  agent: AgentId;
  /** Reserved for future multi-instance providers (defaults to agent). */
  providerId?: string;
  model: string;
}
export const MAX_FAVORITE_MODELS = 32;
export function normalizeFavoriteModels(value: unknown, limit: number | null = MAX_FAVORITE_MODELS): FavoriteModel[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: FavoriteModel[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (!isAgentId(item.agent)) continue;
    if (typeof item.model !== 'string' || !item.model.trim() || item.model.length > 300 || item.model.includes('\0')) continue;
    const providerId = typeof item.providerId === 'string' && item.providerId.trim() && item.providerId.length <= 120 && !item.providerId.includes('\0')
      ? item.providerId.trim() : undefined;
    const key = `${providerId || item.agent}\0${item.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ agent: item.agent, ...(providerId && providerId !== item.agent ? { providerId } : {}), model: item.model });
    if (limit !== null && out.length >= limit) break;
  }
  return out;
}
// A change in Settings → Agents: turn an agent on or off, choose which of its
// models the pickers offer, update starred favorites, or turn every agent on
// and show every model.
export type AgentSettingsChange =
  | { agent: AgentId; enabled?: boolean; hiddenModels?: string[] }
  | { favoriteModels: FavoriteModel[] }
  | { reset: true };
export interface DiagnosticCheck { id: string; ok: boolean; severity: 'error' | 'warn' | 'info'; detail: string; fix: string | null }
// A compact summary of the host tools required to work on papers.
export interface GitInstallProgress {
  phase: 'downloading' | 'extracting' | 'verifying';
  downloaded: number;
  total: number;
}
export interface GitInstallStatus {
  supported: boolean;
  installing: boolean;
  version?: string;
  progress?: GitInstallProgress | null;
}
export interface SystemRequirements {
  platform: string;
  checks: { id: 'git' | 'latexmk' | 'synctex' | 'tex-engine'; ok: boolean; failureReason?: 'timeout' | 'failed' }[];
  gitInstall?: {
    supported: boolean;
    installing?: boolean;
    source?: 'system' | 'managed';
    version?: string;
    activeVersion?: string;
    activePath?: string;
    systemAvailable?: boolean;
    systemVersion?: string;
    systemPath?: string;
    managedInstalled?: boolean;
    progress?: GitInstallProgress | null;
  };
}
export interface LatexInstallation {
  distribution: 'MacTeX' | 'BasicTeX' | 'TeX Live' | 'MiKTeX' | null;
  version: string | null;
  path: string;
}
export interface TypstInstallation {
  version: string | null;
  path: string;
}
/** What compiles papers on this host: latexmk, or the experimental PhiTeX
 *  when installed (its version, else null). */
export interface CompilerChoice {
  compiler: 'latexmk' | 'phitex';
  phitex: string | null;
}
export interface DiagnosticReport {
  version: string; checkedAt: number; platform: string; arch: string; node: string;
  ok: boolean; checks: DiagnosticCheck[];
}
export interface HostUser {
  name?: string;
  email?: string;
  plan?: string;
  usagePercent?: number;
}
export interface HostChrome {
  name?: string;
  homeUrl?: string;
  accountUrl?: string;
  billingUrl?: string;
  logoutUrl?: string;
  user?: HostUser;
}
export interface ConnectTunnelInfo {
  state: 'disabled' | 'missing' | 'starting' | 'connected' | 'error';
  pid: number | null;
  protocol: string | null;
  readyConnections: number;
  tunnelId: string | null;
  tunnelName: string | null;
  error: string | null;
  cloudflared:
    | { available: null; supported?: never }
    | { available: true; executablePath: string; source: 'override' | 'managed' | 'bundled' | 'path'; version: string | null }
    | { available: false; supported: boolean; reason: string };
}

export interface ConnectSettingsSyncScopes {
  preferences: boolean;
  shortcuts: boolean;
  quickNotes: boolean;
  memory: boolean;
  skills: boolean;
  statistics: boolean;
}

export interface ConnectSettingsSyncState {
  enabled: boolean;
  scopes: ConnectSettingsSyncScopes;
  version: number;
  lastSyncedAt: string | null;
  lastSyncedByDevice: string | null;
  lastError: string | null;
}

export interface ConnectState {
  enabled: boolean;
  environmentId: string;
  label: string;
  clerkPublishableKey: string;
  clerkJwtTemplate: string;
  relayUrl: string;
  hostedAppUrl: string;
  linked: boolean;
  linkRevoked: boolean;
  cloudUserId: string | null;
  linkedAt: string | null;
  tunnelUrl: string | null;
  tunnelHostname: string | null;
  activeSessions: number;
  tunnel: ConnectTunnelInfo;
  sync?: ConnectSettingsSyncState;
  syncRevision?: number;
  remote?: boolean;
  activeRemote?: { environmentId: string; label: string } | null;
}

export interface Snapshot { projects: Project[]; manuscriptNoteCounts?: Record<string, number>; tasks: Task[]; pinnedTaskIds?: string[]; requests: PendingRequest[]; runtime: RuntimeStatus; runtimes?: Partial<Record<AgentId, RuntimeStatus>>; favoriteModels?: FavoriteModel[]; allowedAgents?: AgentId[]; singlePaper?: true; host?: HostChrome; connect?: ConnectState; version: string; gitAvailable?: boolean; browserBridge?: boolean; overleaf?: OverleafState; inputHistory?: string[];
  /** The server supports manuscript previews and cross-task sync. */
  supportsTaskSync?: boolean;
  /** Per paper a client has open, a number that changes when its folder did. */
  paperRevisions?: Record<string, number>;
  /** Git metadata for the receiving worktrees of an open paper. */
  taskSyncRevisions?: Record<string, string>;
  /** Moves when a manuscript build starts, shows a pass or ends, or notes change. */
  manuscriptRevision?: number }
// Live synchronization of a paper folder with an Overleaf project. A conflict
// is a passage (or whole file) both sides changed while Papilot was away:
// Overleaf's version stayed, and the author's can be put back.
export interface OverleafConflict { id: string; path: string; kind: 'text' | 'file'; at: number; ours?: string; theirs?: string }
// An Overleaf account, by its id; a name left empty is someone not signed in.
export interface OverleafPerson { id: string; name: string; you?: boolean; file?: string }
// Where someone's cursor is on Overleaf: a file and a 0-based line and column.
export interface OverleafCursor extends OverleafPerson { client: string; file: string; line: number; column: number }
// Text a person wrote on Overleaf, [from, to) in a file's text, and when.
export interface SourceAuthor { from: number; to: number; id: string; name: string; you?: boolean; at: number }
export type OverleafSyncState = 'connecting' | 'syncing' | 'synced' | 'offline' | 'paused' | 'signed-out' | 'no-access';
export interface OverleafSync {
  projectId: string; origin: string; overleafId: string; name: string; url: string;
  state: OverleafSyncState; message?: string; readOnly: boolean;
  // Whether Overleaf records this author's edits as tracked changes.
  tracking: boolean;
  pending: number; syncedAt: number | null;
  /** Who has the project open on Overleaf, by account: the file they are
   *  in, and whether it is this account in a browser. */
  collaborators: OverleafPerson[];
  // Where their cursors are, by connection.
  cursors: OverleafCursor[];
  conflicts: OverleafConflict[];
  skipped: string[];
}
export interface OverleafAccount { origin: string; email: string }
/** A browser on the computer Papilot runs on, already signed in to Overleaf. */
export interface OverleafBrowserSession { id: string; browser: string; profile?: string }
export interface OverleafState { accounts: OverleafAccount[]; syncs: OverleafSync[] }
export interface OverleafProjectSummary { id: string; name: string; updatedAt: number | null; owner: string; access: string }
export interface OverleafComparison { name: string; same: number; overleaf: string[]; local: string[]; different: string[] }
// staged: the index has changes to this file; unstaged: the working tree has more.
// index is the staged status where it differs from status, which is the working tree's when it has changes.
export interface GitFile { path: string; status: string; staged: boolean; unstaged: boolean; matchesHead?: boolean; lines?: [number, number]; from?: string; index?: string; incoming?: string }
// merging is a merge in progress, with the files whose conflict markers remain.
export interface GitStatus { branch: string | null; upstream: string | null; ahead: number; behind: number; files: GitFile[]; head: { hash: string; subject: string; date: number } | null; remote?: boolean; merging?: { head?: string; message: string; conflicts: string[] } | null }
export interface GitDiff { path: string; diff: string; truncated: boolean }
export type GitDiffScope = 'all' | 'staged' | 'unstaged';
export interface GitVersion { hash: string; message: string; author: string; date: number }
export interface GitHistory { versions: GitVersion[]; next: string | null }
export interface GitVersionDetail { version: GitVersion; files: { path: string; status: string; from?: string }[] }
/** Zero-based PDF pages with rectangles relative to the page's top left. */
export interface GitPdfPlace { page: number; rects: [number, number, number, number][] }
export interface GitPdfComparison {
  oldKey: string; currentKey: string; currentTree: string; document: string;
  oldErrors?: number; currentErrors?: number;
  differences: { before: GitPdfPlace[]; after: GitPdfPlace[] }[];
}
export interface GitWorktree {
  path: string; branch: string | null; head: string | null; current: boolean; bare: boolean;
  locked?: string; prunable?: string; status: GitStatus | null; error?: string;
  taskId?: string;
}
// refs are local branches; remote branches and tags are listed apart, as an editor's graph shows them.
export interface GitGraphCommit { hash: string; parents: string[]; subject: string; author: string; date: number; refs: string[]; remotes?: string[]; tags?: string[] }
export interface GitOverview { worktrees: GitWorktree[]; commits: GitGraphCommit[]; truncated: boolean }
// A running compilation, from latexmk's output: its step, the TeX pass, and
// the pages typeset in that pass against the last known page count.
export interface BuildProgress { step: 'tex' | 'bibliography' | 'pdf'; pass: number; pages: number; total: number | null; startedAt: number }
export interface ManuscriptBuild { status: 'building' | 'ready' | 'failed'; key?: string; pages?: [number, number][]; builtAt?: number; failedAt?: number; error?: string; failureId?: string; current: boolean;
  /** In the demo, Git can change the working tree without starting a build. */
  workingTree?: string;
  /** The working tree this build compiles or compiled, failed or not. */
  tree?: string; problems?: BuildProblemCounts; progress?: BuildProgress;
  /** The root document whose PDF `key` is. */
  document?: string }
// What the last finished build reported. Errors can accompany a usable PDF; warnings are
// mistakes in the PDF (?? and missing citations); minor problems are
// typesetting (overfull lines) and package remarks, listed but never counted.
// A local file is one the paper was compiled with although Git ignores it,
// such as a generated figure: no revision holds it, so the PDF shows the
// copy in the author's folder, however old. `unsettled` says that no build
// agreed with the ignored files it read, as when a document writes a file
// only while it is absent.
export type BuildProblemKind = 'error' | 'missing-file' | 'reference' | 'citation' | 'label' | 'glyph' | 'overfull' | 'local-file' | 'unsettled' | 'other';
export interface BuildProblem {
  kind: BuildProblemKind; severity: 'error' | 'warning' | 'minor'; message: string;
  key?: string; file?: string; line?: number; end?: number; amount?: number; count?: number;
  page?: number; rect?: [number, number, number, number];
}
export interface BuildProblemCounts { errors: number; warnings: number; minor: number }
// A label defined twice is listed at each definition but counts as one problem.
export function countProblems(problems: Pick<BuildProblem, 'severity' | 'kind' | 'key'>[]): BuildProblemCounts {
  const counts = { errors: 0, warnings: 0, minor: 0 }, labels = new Set<string>();
  for (const problem of problems) {
    if (problem.kind === 'label' && problem.key) { if (labels.has(problem.key)) continue; labels.add(problem.key); }
    counts[problem.severity === 'error' ? 'errors' : problem.severity === 'warning' ? 'warnings' : 'minor']++;
  }
  return counts;
}
// `key` names the PDF whose pages the locations refer to.
export interface ManuscriptProblems { status: ManuscriptBuild['status']; key?: string; failureId?: string; problems: BuildProblem[]; log: boolean }
export interface BuildRepairResult { kind: 'settings' | 'source' | 'advice'; summary: string }
// A delete mark asks for the marked text to go, or to be replaced by its
// comment; a point marks a place rather than a passage. A stamp is the short
// name of a quick note the author picked; its comment holds the instruction.
export type MarkKind = 'delete' | 'point';
export const isMarkKind = (value: unknown): value is MarkKind => value === 'delete' || value === 'point';
// The magic pen's saved quick notes. A preset that is
// unchanged stores only its id, so its name and instruction follow the
// interface language; anything changed or added stores its own text.
export interface QuickNote { id: string; label?: string; instruction?: string; icon?: string }
export const QUICK_NOTE_LIMIT = 8;
export const PRESET_QUICK_NOTES = ['polish', 'tighten', 'runt', 'connect', 'verify'];

export function validateQuickNotes(value: unknown): QuickNote[] | null {
  if (!Array.isArray(value) || !value.length || value.length > QUICK_NOTE_LIMIT) return null;
  const ids = new Set<string>();
  const out: QuickNote[] = [];
  for (const entry of value) {
    const { id, label, instruction, icon } = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(id) || ids.has(id)) return null;
    ids.add(id);
    const readText = (field: unknown, max?: number): string | undefined | null => {
      if (field === undefined) return undefined;
      const clean = typeof field === 'string' ? field.trim() : '';
      if (!clean || (max !== undefined && clean.length > max)) return null;
      return clean;
    };
    const rawName = readText(label, 40);
    const rawInstruction = readText(instruction);
    if (rawName === null || rawInstruction === null) return null;
    const name = rawName?.replace(/[·\s]+/g, ' ');
    const said = rawInstruction;
    if ((!name || !said) && !PRESET_QUICK_NOTES.includes(id)) return null;
    if (icon !== undefined && (typeof icon !== 'string' || !/^[a-zA-Z]{1,40}$/.test(icon))) return null;
    out.push({ id, ...(name ? { label: name } : {}), ...(said ? { instruction: said } : {}), ...(icon ? { icon } : {}) });
  }
  return out;
}
export interface AnnotationResolution { actor: string; at: number; buildKey: string | null; commit?: string; note?: string }
export interface Annotation { returnAction?: { taskId: string; id: string; key: string; originalId: string; undone?: boolean }; returnDecisions?: string[]; returnReplay?: string; returnReplays?: string[]; agentAnnotation?: { taskId?: string; source?: 'cli'; request: string }; resolution?: AnnotationResolution; context?: string[]; groupInstruction?: string; /** The root document whose PDF it is on; absent on notes from before a paper could compile several. */ document?: string; aiReview?: { taskId: string; agent: AgentId; sourceId?: string; copiedTo?: string }; pdfImport?: { id?: string; subtype?: string; replyTo?: string }; group?: NoteGroup; kind?: MarkKind; stamp?: string; id: string; projectId: string; key: string; page: number; rect: [number, number, number, number]; rects?: [number, number, number, number][]; comment: string; quote: string; source: { file: string; lines: [number, number]; excerpt?: string } | null; createdAt: number; taskId?: string; author?: Author; share?: AnnotationShare; deletedAt?: number; deletedBatch?: string }
// Notes are stored as JSON: their author and share link are checked when read,
// so a malformed one is dropped rather than shown or sent to an agent.
export function normalizeAnnotation(note: Annotation): Annotation {
  const { author: rawAuthor, share: rawShare, ...rest } = note;
  const author = rawAuthor === undefined ? undefined : normalizeAuthor(rawAuthor);
  const share = rawShare === undefined ? undefined : normalizeAnnotationShare(rawShare);
  return rawAuthor === undefined && rawShare === undefined ? note : { ...rest, ...(author ? { author } : {}), ...(share ? { share } : {}) };
}

// A paper's share links as the workspace shows them (docs/share-links.md).
// The links are secrets of the author's own workspace and never leave it.
/** `email`: the verified address of the account the reviewer signed in with. */
export interface PaperShareReviewer { participantId: string; displayName: string; email?: string; commentCount: number }
export interface PaperShare {
  shareId: string; document: string; title: string; status: 'active' | 'revoked' | 'expired';
  /** The version the link shares: the latest whose PDF has been uploaded, and the first while that one is on its way. */
  version: number;
  /** That version's PDF. */
  buildKey: string;
  /** Whether the PDF the paper shows is that version. True also while the paper has no PDF to compare. */
  current: boolean;
  /** The link reviewers open; null until the first PDF has been uploaded. */
  linkUrl: string | null;
  expiresAt: string; createdAt: string;
  /** A version whose upload has not finished: the first, or a newer PDF for the link. Null when every version is uploaded. */
  pendingVersion: number | null;
  /** That upload is running right now. */
  uploading: boolean;
  /** Why it last failed, until it succeeds. */
  uploadError: string | null;
  /** Still pulls comments: active, or ended and not yet pulled one last time. */
  pullable: boolean; lastSyncedAt: number | null;
  /** Why the last pull failed, until one succeeds. */
  lastError: string | null;
  reviewers: PaperShareReviewer[]; commentCount: number;
}
export interface PaperShares { shares: PaperShare[]; available: boolean; development: boolean }
// Review findings stay with their task; only explicit copies belong to the manuscript.
export const isTaskReviewNote = (note: Annotation) => Boolean(note.aiReview && !note.aiReview.sourceId);
export interface NoteSection { id: string; title: string; level: number; notes: string[] }
/** Normalized gutter and full-width bands on a page with two columns. */
export interface PageReadingLayout { gutter: number; spanning: [number, number][] }
// The repository's files, as Git sees them, with recognized root documents,
// other compilable TeX/Typst files, and the one the paper compiles (null when
// none is chosen yet).
/** `local` marks a file Git ignores that the paper is compiled with. */
export interface RepositoryFile { path: string; root?: true; compilable?: true; local?: true }
export interface RepositoryFiles { document: string | null; files: RepositoryFile[]; folders?: string[] }
/** Offsets are zero-based, with columns in UTF-16 units as in the source editor. */
export interface ProjectSearchHit { file: string; line: number; column: number; before: string; match: string; after: string }
export interface ProjectSearchResult { hits: ProjectSearchHit[]; truncated: boolean }
/** A display-only position; the task's original annotation stays unchanged. */
export interface InFlightMark { note: Annotation; taskId: string; title: string; status: TaskStatus; ready?: true }
export interface AnnotationGroupState { id: string; createdAt: number; group: NoteGroup | null; groupInstruction?: string }
export interface AnnotationGroupEdit extends AnnotationGroupState { from: Pick<AnnotationGroupState, 'group' | 'groupInstruction'> }
export interface AnnotationBatch { document: string | null; batch: string; ids: string[] }
export interface AnnotationBatchResult { changed: string[]; restoredIds?: string[]; failed: { id: string; error: string }[]; annotations: Annotation[] }
export interface PdfAnnotationImportResult { imported: Annotation[]; updated: Annotation[]; skippedDuplicates: number; skippedOutOfRange: number; totalFound: number }
/** shareSync: on this computer's own workspace, whether the paper has share links that still pull reviewer comments. */
export interface Manuscript { git: GitStatus; build: ManuscriptBuild; document?: string; annotations: Annotation[]; inFlightMarks?: InFlightMark[]; noteSections?: NoteSection[]; unplacedSectionNotes?: number;
  /** The note sections are still being worked out: read the manuscript again shortly. */
  noteSectionsPending?: true; notePageLayouts?: Record<number, PageReadingLayout>; shareSync?: { pullable: boolean } }
// A source file for manual editing, as it is on disk: `revision` names its
// bytes, so a save refuses when the file changed meanwhile, and `base` is the
// file at the last commit (null when it has none), to show what changed.
// Lines are 0-based, end excluded: `passage` is the paragraph a click on the
// PDF named and `focus` the lines it hit; `drifted` says the passage changed
// after the PDF it was found in was compiled. A task's file is in its
// worktree, `base` is the file before the task, and `round` names the
// review round that shows it, which a save continues; `reviewed` says that
// round shows this very text, but for the rejected changes in `reverted`
// whose text came back; its changes replaced parts of `before`.
export interface SourceFile { file: string; revision: string; text: string; base: string | null; passage: [number, number]; focus: [number, number]; drifted: boolean; round?: number; before?: string | null; reviewed?: boolean; reverted?: string[]; worded?: Record<string, string>; readOnly?: boolean; authors?: SourceAuthor[] }
// Project-scoped completion metadata for the LaTeX/Typst source editor.
export interface SourceCompletionBibEntry { key: string; title?: string; author?: string; year?: string }
export interface SourceCompletionLabel { label: string; file: string; line?: number }
export interface SourceCompletionMacro { name: string; args?: number; file?: string; line?: number }
// Non-figure paths covered by worktree mention listings.
export const MENTION_FILE_EXTENSION = /\.(?:tex|ltx|typ|md|markdown|mdx|rmd|qmd|bib|sty|cls|bst|py|csv|tsv|txt|r|lua|ya?ml|json)/iu;
export const MENTION_FILE = new RegExp(MENTION_FILE_EXTENSION.source + '$', MENTION_FILE_EXTENSION.flags);
export interface SourceCompletionContext {
  files?: string[];
  /** Present with files. Only an explicit false rules out a partial listing. */
  filesTruncated?: boolean;
  headings?: { title: string; number?: string; file: string; line: number }[];
  bibliography: SourceCompletionBibEntry[];
  labels: SourceCompletionLabel[];
  macros: SourceCompletionMacro[];
  figures: string[];
  texFiles: string[];
  baseDir?: string;
}
// A task's saved file, and the review after the save.
export interface TaskSourceSave { source: SourceFile; state: unknown }
// A saved file, the lines that changed, the working tree whose build shows
// it, and when it was written, by the server's clock (as builds' `builtAt`).
export interface SourceSave { source: SourceFile; changed: [number, number]; tree: string; at: number }
// Where saved lines were printed in a PDF: a page (0-based) and a box as fractions of it.
export interface SourcePlace {
  page: number;
  rect: [number, number, number, number];
  /** Left edge followed by the right edge of each printed column, in PDF points. */
  columnEdges?: number[];
  /** Enclosing typeset line for whole-table alignment, in PDF points. */
  tableLine?: [number, number];
  /** Row boundaries, including wrapped cells, in PDF points. */
  rowEdges?: number[];
  /** Natural tabular size inside a legacy \resizebox, in PDF points. */
  tableBaseWidth?: number;
  tableBaseHeight?: number;
  /** Space above a graphic up to the preceding object, in page points. */
  imageClearance?: number;
  /** Disjoint parts of an editable paragraph, in reading order. */
  fragments?: { page: number; rect: [number, number, number, number] }[];
}
/** A 1-based inclusive range in a durable source snapshot. */
export interface SourceAnchor { file: string; revision: string; lines: [number, number]; quote?: string }
// Folders on the computer running Papilot, for choosing a location from a browser.
export interface FolderListing { path: string; parent: string | null; folders: { name: string; path: string }[] }
export interface PaperImport {
  id: string; path: string; name: string; copied: boolean; candidates: string[]; main: string; engine: string;
  phase: 'choose' | 'building' | 'failed' | 'ready' | 'repairing';
  error?: string; summary?: string; versioned?: boolean;
  // While building: when it started, and the compilation's progress.
  startedAt?: number; progress?: BuildProgress;
  // The Overleaf project the paper keeps syncing with once added.
  overleaf?: string;
}
// The paper's bibliography as the References panel reads it: the review
// engine's report of every entry, with online checks and the entries the
// author checked by hand.
export interface ReferenceCitation { file: string; line: number; section: string | null }
export interface ReferenceRecord { source: 'doi' | 'crossref' | 'arxiv' | 'dblp'; title: string; authors: string[]; year: number | null; venue: string | null; doi: string | null; url: string }
export interface ReferenceCheck {
  status: 'verified' | 'mismatch' | 'unverified' | 'failed' | 'skipped';
  record?: ReferenceRecord; via: 'doi' | 'arxiv' | 'title' | null;
  differences: { field: 'title' | 'author' | 'year' | 'doi' | 'arxiv'; bib: string; record: string; minor?: boolean }[];
  reason?: 'doi-not-found' | 'arxiv-not-found' | 'no-match' | 'nothing-to-check'; unavailable: string[]; checked: number;
}
export interface BibliographyEntry { id: string; file: string; key: string; type: string; fields: { name: string; value: string; resolved?: string }[]; lines: [number, number]; cited: ReferenceCitation[]; error?: string }
export interface BibliographyReport {
  bibs: string[]; absent: string[]; entries: BibliographyEntry[];
  missing: (ReferenceCitation & { key: string })[]; duplicates: string[][]; similar: { ids: string[]; by: 'doi' | 'title' }[]; all_cited: boolean;
  checks: Record<string, ReferenceCheck>; pending: number; confirmed: Record<string, number>;
}

export type ActivityRange = '7d' | '30d' | '90d' | 'all';
export const ACTIVITY_RANGES: ActivityRange[] = ['7d', '30d', '90d', 'all'];
export type ActivityTurnRole = 'edit' | 'review' | 'worker' | 'helper';
export type ActivityCostSource = 'reported' | 'estimated' | 'mixed' | 'unknown';

export interface ActivityTokenTotals {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  total: number;
}

export interface ActivityMetrics {
  tokens: ActivityTokenTotals;
  costUsd: number | null;
  reportedCostUsd: number;
  estimatedCostUsd: number;
  pricedTokens: number;
  unpricedTokens: number;
  tasksStarted: number;
  editTasksStarted: number;
  reviewTasksStarted: number;
  turns: number;
  completedTurns: number;
  failedTurns: number;
  interruptedTurns: number;
  turnsByRole: Record<ActivityTurnRole, number>;
  /** Wall time of finished agent turns, from start to finish. */
  agentMs: number;
  accepted: number;
  rejected: number;
  commented: number;
  undone: number;
  tasksApplied: number;
  tasksCommitted: number;
  gitCommits: number;
  annotationsCreated: number;
  authorAnnotations: number;
  agentAnnotations: number;
  aiReviewAnnotations: number;
  annotationsSent: number;
}

export interface ActivityTotals extends ActivityMetrics {
  activeDays: number;
}

export interface ActivityDay extends ActivityMetrics {
  date: string;
  hours: number[];
  turnHours: number[];
  tokenHours: number[];
}

// An active day of the activity calendar, which covers every day whatever the
// selected range. actions counts what the active hours count: agent runs,
// review decisions, your annotations, saved tasks and commits.
export interface ActivityCalendarDay extends Pick<ActivityMetrics, 'costUsd' | 'reportedCostUsd' | 'estimatedCostUsd' | 'turns' | 'accepted' | 'rejected' | 'commented' | 'annotationsCreated'> {
  date: string;
  actions: number;
  tokens: number;
}

export interface ActivityAgentSummary {
  agent: AgentId;
  tasksStarted: number;
  turns: number;
  tokens: ActivityTokenTotals;
  costUsd: number | null;
  reportedCostUsd: number;
  estimatedCostUsd: number;
  unpricedTokens: number;
}

export interface ActivityModelSummary {
  agent: AgentId;
  model: string;
  turns: number;
  tokens: ActivityTokenTotals;
  costUsd: number | null;
  costSource: ActivityCostSource;
}

export interface ActivityProjectSummary {
  id: string;
  name: string;
  removed?: true;
  tasksStarted: number;
  turns: number;
  tokens: number;
  costUsd: number | null;
  accepted: number;
  rejected: number;
  annotationsCreated: number;
}

export interface ActivityReport {
  timezone: string;
  today: string;
  range: ActivityRange;
  generatedAt: number;
  projectId: string | null;
  projects: ActivityProjectSummary[];
  totals: ActivityTotals;
  hours: number[];
  turnHours: number[];
  tokenHours: number[];
  days: ActivityDay[];
  calendar: ActivityCalendarDay[];
  agents: ActivityAgentSummary[];
  models: ActivityModelSummary[];
}
// Where an entry's PDF came from, and why an entry has none yet: Papilot is
// still looking, the work has no open copy (the landing page is where the
// author can get one), no DOI or arXiv identifier says which work it is, a
// source could not be reached, the author took a wrong PDF away, or online
// lookups are off.
export type LibrarySource = 'zotero' | 'arxiv' | 'open-access' | 'author' | 'agent';
export interface LibraryPdf { hash: string; source: LibrarySource; pages: number | null; text: 'pending' | 'ready' | 'none'; url?: string }
export interface LibraryEntry { workId: string; pdf: LibraryPdf | null; find: 'waiting' | 'searching' | 'paywalled' | 'unidentified' | 'unreachable' | 'removed' | 'off' | null; landing: string | null }

// A work can outlive all the papers citing it. Only those papers own keys.
export interface LibraryWorkMetadata {
  type: string; title: string; authors: string[]; year: number | null;
  venue: string | null; doi: string | null; arxiv: string | null; url: string | null;
  /** Resolved BibTeX fields, including TeX spelling, without a citation key. */
  fields: Record<string, string>;
}
export type LibraryWorkSource = { kind: 'bibliography'; projectId?: string } | { kind: 'doi' | 'arxiv' | 'bibtex' | 'pdf' | 'browser' | 'zotero' };
export type LibraryPaper = Pick<Project, 'id' | 'name'>;
/** Printed page numbers are 1-based, like the line numbers in a bibliography report. */
export interface LibraryCitationLocation extends ReferenceCitation { page?: number }
export interface LibraryCitation extends LibraryPaper { keys: string[]; locations?: LibraryCitationLocation[] }
export interface LibraryWork extends LibraryWorkMetadata {
  id: string; source: LibraryWorkSource; tags: string[]; createdAt: number; updatedAt: number;
  pdf: LibraryPdf | null; citedBy: LibraryCitation[]; collectedFor: LibraryPaper[];
  /** Ids of the collections it is filed in directly. */
  collections: string[];
  /** Reading notes on it. */
  notes: number;
  /** When its PDF was last opened in the reader, and when it was moved to the trash. */
  lastRead: number | null; trashedAt: number | null;
  /** With place=duplicates: works sharing a group look like the same work, and stand together. */
  duplicates?: string;
  /** The Zotero items imported into this work, each with its zotero://select link. */
  zotero?: { library: string | null; url: string }[];
}
/** PATCH and DELETE /api/library/works/:workId require ?updatedAt=<last seen>.
 * PATCH a subset. Tags replace the set. Extra BibTeX fields patch individually, null removes one. */
export type LibraryWorkEdit = Partial<Omit<LibraryWorkMetadata, 'fields'>> & { tags?: string[]; fields?: Record<string, string | null> };
/** GET /api/library/works. Keep filters and sort with nextCursor. Pages default to 50 and carry up to 200 works.
 * projectId includes both cited and collected works, or one of them with relation: collected works leave out
 * the ones the paper cites now. Sort defaults to newest first, title defaults to ascending. */
export interface LibraryWorksQuery {
  q?: string;
  /** What q looks in: title, authors and year, or every field and tag (the default). */
  in?: 'title' | 'fields';
  /** Works with this tag, or with all of these. Repeat ?tag= for several. */
  tag?: string | string[];
  projectId?: string; relation?: 'cited' | 'collected'; hasPdf?: boolean;
  /** One collection's own works; nested=1 adds those of the collections inside it. */
  collectionId?: string; nested?: boolean;
  /** recent: opened in the reader, latest first. unfiled: in no collection. Every other list leaves the trash out. */
  place?: LibraryPlace;
  sort?: 'createdAt' | 'updatedAt' | 'title' | 'year' | 'creator' | 'venue' | 'type' | 'lastRead'; order?: 'asc' | 'desc';
  limit?: number; cursor?: string;
}
export interface LibraryWorksPage {
  works: LibraryWork[]; nextCursor: string | null;
  /** Works matching the query across all pages. */
  total: number;
  /** Papers whose bibliography could not be read completely. */
  unavailable: LibraryPaper[];
}
/** DELETE /api/library/works/:workId. A citing paper always refuses it. A paper whose bibliography
 * cannot be read refuses it with WORK_REFERENCES_UNAVAILABLE until the author confirms with ?force=1. */
export interface LibraryWorkDeleted { id: string }
/** GET /api/library/tags, by name. It takes the filters of GET /api/library/works and counts the works they leave. */
export interface LibraryTags {
  /** Up to nine tags have a color and a position from 1 to 9. They mark their works in lists. */
  tags: { name: string; works: number; color?: string; position?: number }[];
}
/** PATCH /api/library/tags changes one tag everywhere. Renaming to a tag that exists merges them. color null clears it.
 * DELETE /api/library/tags with { name } takes the tag off every work. */
export interface LibraryTagEdit { name: string; rename?: string; color?: string | null; position?: number }

export type LibraryPlace = 'recent' | 'unfiled' | 'duplicates' | 'trash';
/** A folder of works the author makes. A work can be in several. GET /api/library/collections lists all, by name.
 * POST { name, parentId?, workIds? } makes one. PATCH …/:id { name?, was?, parentId? } renames or moves it, never into itself.
 * With was, the name the author saw, a rename answers 409 COLLECTION_CHANGED when it has another by now.
 * DELETE …/:id removes it and those inside; its works stay unless ?works=1 moves them to the trash. */
export interface LibraryCollection {
  id: string; name: string; parentId: string | null;
  /** Follows a collection in Zotero until the author changes it here. */
  zotero?: boolean;
}
export interface LibraryCollections { collections: LibraryCollection[] }
/** POST /api/library/works/collections files works in collections and takes them out. */
export interface LibraryFiling { workIds: string[]; add?: string[]; remove?: string[] }
/** POST /api/library/works/trash moves works to the trash or, with restore, back. A cited work is refused.
 * DELETE /api/library/trash { workIds? } deletes those for good, or everything in the trash. */
export interface LibraryTrashing { workIds: string[]; restore?: boolean }
/** POST /api/library/works/merge puts everything the other works have onto keep, and answers with it. */
export interface LibraryMerge {
  keep: string; workIds: string[];
  /** Revisions shown when choosing the works, keyed by id (including keep). */
  updatedAt?: Record<string, number>;
}
// Filing, trashing and tagging answer with LibraryTagAdded: what changed, and what could not, with the reason.
// POST /api/library/works/:workId/read records that its PDF was opened in the reader.
// POST /api/library/export { workIds } or { collectionId, nested? } answers with BibTeX as text/plain.
/** POST /api/library/works/tags adds and/or removes tags atomically. Removal wins on overlap. */
export interface LibraryTagAdd { workIds: string[]; tags?: string[]; remove?: string[] }
export interface LibraryTagAdded { updated: string[]; failed: { id: string; error: string }[] }

// What the author pastes joins the library only once they have seen what was
// found: a lookup stages one candidate per work, POST /api/library/works
// saves it, and staged candidates expire. A PDF is saved as it arrives.
/** POST /api/library/additions: DOIs, arXiv ids or their links, or BibTeX entries, as pasted. */
export interface LibraryLookup { text: string }
export interface LibraryCandidate {
  id: string; source: LibraryWorkSource['kind'];
  /** existing: the library has the work. unidentified: an identifier that was not looked up. failed: the lookup did not finish. */
  status: 'new' | 'existing' | 'unidentified' | 'failed';
  metadata: LibraryWorkMetadata | null;
  existing?: { workId: string; title: string; hasPdf: boolean };
  /** invalid: not an identifier or entry. missing: the source has no such work. unreachable: worth a retry. */
  problem?: { kind: 'invalid' | 'missing' | 'unreachable'; message: string };
}
export interface LibraryCandidates { candidates: LibraryCandidate[] }
/** POST /api/library/works. projectId also collects the work for that paper. */
export interface LibraryWorkAdd { candidateId: string; projectId?: string; tags?: string[] }
export interface LibraryWorkAdded { work: LibraryWork; created: boolean }
/** POST /api/library/works/pdf saves the PDF in its body and finds what it is. ?online=1 allows lookups. The work also goes
 * into collectionId, gets tag, and is collected for projectId. One the library knows takes the file unless it has a PDF. */
export interface LibraryPdfAdded extends LibraryWorkAdded {
  /** False when the work keeps the different PDF it has. */
  attached: boolean;
  /** False when nothing is known but the title printed in the PDF, or the name of the file. */
  identified: boolean;
  problem?: LibraryCandidate['problem'];
}
/** POST /api/library/works/:workId/identify?online=1 looks for the details of a saved work by its identifier, PDF or title. */
export interface LibraryWorkIdentified {
  work: LibraryWork; identified: boolean;
  /** The work found is this other one, already in the library. Nothing changed. */
  same?: string;
  problem?: LibraryCandidate['problem'];
}

/** GET /api/library/works/:workId/bibliography?projectId=…: where this paper can take the entry. */
export interface LibraryWorkTarget {
  projectId: string;
  /** Declared .bib files, relative to the paper. Empty when the paper has none to write to. */
  files: string[];
  /** Set when the paper already has the work, which leaves nothing to add. */
  existing: { key: string; file: string }[];
  /** An unused key across every bibliography file the paper declares. */
  key: string;
  bibtex: string;
}
/** POST /api/library/works/:workId/bibliography appends one entry. It never changes the manuscript text.
 * suggestion names the CitationSuggestion being accepted, by its id and the PDF its quotes come from. Nothing is
 * written and 409 STALE_SUGGESTION answers when the paper's current suggestions no longer hold it for this work. */
export interface LibraryWorkCite { projectId: string; key: string; file: string; suggestion?: Pick<CitationSuggestion, 'id' | 'pdf'> }
export interface LibraryWorkCited { workId: string; projectId: string; key: string; file: string; added: boolean }

// Reading notes belong to the work and show in every paper that has it.
// GET and POST /api/library/works/:workId/notes, PATCH and DELETE …/notes/:noteId,
// POST …/notes/:noteId/restore.
// Pass ?requestId=<uuid> on creation and ?updatedAt=<last seen revision>
// for edits, deletion and restore.
export interface LibraryNoteUndo { id: string; updatedAt: number; expiresAt: number }
export interface LibraryNotes { notes: LibraryNote[]; undo?: LibraryNoteUndo }
/** Page and rect coordinates follow Annotation. The hash pins the position to its PDF. */
export interface LibraryNote extends Pick<Annotation, 'id' | 'page' | 'rect' | 'rects' | 'quote' | 'comment' | 'group' | 'createdAt'> {
  workId: string; pdfHash: string; kind: 'note' | 'region' | 'sticky'; updatedAt: number;
  /** Only for a replacement PDF. Null if unavailable. Original coordinates never change. */
  placement?: Pick<LibraryNote, 'pdfHash' | 'page' | 'rect' | 'rects'> | null;
  /** Imported from Zotero. synced: follows its annotation there. edited: the author changed it here,
   * and later changes in Zotero no longer reach it. */
  zotero?: { state: 'synced' | 'edited'; type: 'highlight' | 'underline' | 'note' | 'image' | 'ink' | 'text'; author?: string };
}
export type LibraryNoteAdd = Omit<LibraryNote, 'id' | 'workId' | 'createdAt' | 'updatedAt' | 'placement' | 'zotero'>;
export interface LibraryNoteEdit { comment?: string; group?: NoteGroup | null }

/** GET /api/library/search?q=…&projectId=…&cursor=…: words or a phrase in the text of the library's PDFs and in
 * its reading notes, best matches first. projectId keeps it to the works that paper cites or has collected. */
export interface LibrarySearchMatch extends Pick<LibraryWorkMetadata, 'title' | 'authors' | 'year'> {
  /** The PDF to open: the work's own now. Null when a stale note's work has none. */
  workId: string; pdfHash: string | null;
  /** Where to open the reader. page is 1-based, as in CitationEvidence. */
  page: number; marks: CitationEvidence['marks'];
  /** The passage around the match, or the note's quote and comment. Line breaks stay as the PDF prints them, so
   * a word divided between two lines can still be found in it. */
  text: string;
  /** Set for a match in a reading note. */
  noteId?: string;
  /** The note was made on a PDF that has been replaced, and its place in the new one is unknown. Its page and
   * marks do not apply: open the work at the note instead. */
  stale?: boolean;
}
export interface LibrarySearchPage {
  matches: LibrarySearchMatch[]; nextCursor: string | null;
  /** PDFs whose text is not searchable yet, while Papilot reads them. */
  indexing: { done: number; total: number } | null;
}

/** GET /api/projects/:id/library/citable?q=…&limit=…: works in the library that this paper does not cite yet, for
 * completing a citation. Choosing one first posts to /api/library/works/:workId/bibliography, then inserts the key. */
export interface LibraryCitable extends Pick<LibraryWorkMetadata, 'title' | 'authors' | 'year' | 'venue'> {
  workId: string; hasPdf: boolean;
  /** The key the entry would get. The answer to the post names the key it got. */
  key: string;
}
export interface LibraryCitables { works: LibraryCitable[]; /** The .bib files that can take an entry, the default first. */ files: string[] }

/** POST /api/projects/:id/citations/evidence → CitationFinding: the author marks a reading note of a cited work as
 * the evidence for a sentence that cites it. Another note for the same sentence joins the evidence; the verdict and
 * note sent last apply to all of it. pdfHash and noteUpdatedAt name what the author saw. 409 STALE_PDF
 * when the work opens another PDF now or the note has no place on it, STALE_NOTE when the note changed.
 * DELETE the same path with ?id=…&key=… takes the author's evidence back, and the citation is unchecked again. */
export interface CitationEvidenceAdd { id: string; key: string; noteId: string; noteUpdatedAt: number; pdfHash: string; verdict: 'supported' | 'partial'; note?: string }
// What a cited work says about a sentence that cites it, as an agent found
// it in the work's PDF: a verdict, a note, and the PDF's own lines as
// evidence, cut out by Papilot from the anchors the agent gave. A finding
// made on another PDF of the work than the library now has is stale.
export type CitationVerdict = 'supported' | 'partial' | 'unsupported' | 'unclear';
export interface CitationEvidence { quote: string; page: number; marks: { page: number; rect: [number, number, number, number] }[];
  /** Evidence the author chose from a note without words of the PDF, with what the note said then. */
  kind?: 'region' | 'sticky'; comment?: string }
// by: the quick model that checked it; an agent's finding has none. author: the author chose the evidence
// themselves, and neither an agent nor the quick check replaces it.
export interface CitationFinding { verdict: CitationVerdict; note: string; evidence: CitationEvidence[]; pdf: string; checkedAt: number; by?: string; task?: string; stale?: boolean; author?: boolean }
// A checked citing sentence where it prints in the paper's PDF: its lines,
// and the findings for the works it cites, with each work's library PDF.
export interface EvidenceMark { id: string; page: number; rects: [number, number, number, number][]; sentence: string; file: string; line: number;
  findings: (CitationFinding & { key: string; entry: string; title: string; hash: string })[];
  // A sentence citing nothing: the library work it could cite.
  suggestion?: CitationSuggestion & { entry: string; title: string } }
// A sentence that cites nothing and a library work the quick model found to
// say what it claims, with that work's lines.
export interface CitationSuggestion { id: string; file: string; line: number; section: string | null; sentence: string; key: string; verdict: 'supported' | 'partial'; note: string; evidence: CitationEvidence[]; pdf: string; checkedAt: number; by?: string; task?: string;
  /** Set when the paper does not cite the work yet: key is then the one its entry would get. */
  workId?: string }
// A paper's quick citation check: how far it got, the model doing it, and why it stopped early.
export interface CitationCheckState { phase?: 'citations' | 'sources'; output?: string; running: boolean; stopping?: boolean; done: number; total: number; failed: number; model: string | null; error: string | null; finishedAt: number | null }
/** A sentence of the paper that cites works, with what was found for each. */
export interface CitingSentence extends ReferenceCitation {
  id: string; keys: string[]; sentence: string; findings: Record<string, CitationFinding>;
  /** Source line of each key, including multiple citations in one sentence. */
  locations?: { key: string; line: number }[];
}
export interface LibraryReport extends BibliographyReport {
  library: { entries: Record<string, LibraryEntry>; pending: number; zoteroCloud?: boolean };
  citations: CitingSentence[];
  // Sentences citing nothing that a library work supports, and how many cite nothing and could be checked:
  // none while no work in the library has a PDF.
  suggestions: CitationSuggestion[]; uncited: number;
}
// The Zotero libraries the Library takes PDFs from. On this host: none, one
// whose database cannot be read, or one with its counts. The account: its
// libraries (the user's own has no name) as last synced, and why the last
// sync did not finish. Whether works take PDFs from Zotero at all is the
// server's setting, for every paper and browser.
// chosen: the data directory the author chose, or null when Papilot finds it.
export type ZoteroLocal = ({ state: 'missing' } | { state: 'unreadable'; dataDir: string } | { state: 'ready'; dataDir: string; items: number; withPdf: number; citationKeys: number }) & { chosen: string | null };
export interface ZoteroAccountStatus { username: string; libraries: { name: string | null; items: number; withPdf: number; citationKeys: number }[]; syncing: boolean; synced: number | null; problem: 'revoked' | 'unreachable' | null }
/** A Zotero library whose items and annotations the Library can import: the author's own (no name) or a group,
 * once, whether it is on this computer, in the account or both. */
export interface ZoteroImportLibrary { id: string; name: string | null; items: number; annotations: number; on: boolean }
/** PUT /api/library/zotero/import with the ids of the libraries to import → ZoteroStatus. While one is on, its
 * later changes in Zotero follow. Turning it off keeps what was imported. Nothing is ever written to Zotero. */
export interface ZoteroImportChoice { libraries: string[] }
export interface ZoteroImportStatus {
  libraries: ZoteroImportLibrary[];
  /** The account has groups its API key cannot read, so they are not listed. */
  hiddenGroups?: boolean;
  running: { done: number; total: number } | null;
  /** The last finished import. waiting: annotations whose PDF Papilot does not have yet. unsupported: annotations it cannot place. */
  last: { at: number; works: number; notes: number; waiting: number; unsupported: number } | null;
  /** busy: Zotero is saving. The previous import stays and the next one tries again. */
  problem: 'busy' | 'unreadable' | 'unreachable' | 'revoked' | 'failed' | null;
}
export interface ZoteroStatus { local: ZoteroLocal; account: ZoteroAccountStatus | null; use: boolean; import?: ZoteroImportStatus }
// OpenAlex API key and daily usage budget, kept on the server for higher
// search limits and OpenAlex Content API cached PDFs.
export interface OpenAlexBudget { dailyBudgetUsd: number; dailyUsedUsd: number; dailyRemainingUsd: number; prepaidRemainingUsd: number; resetsAt: string | null }
export interface OpenAlexStatus { configured: boolean; savedAt: number | null; budget: OpenAlexBudget | null; problem: 'revoked' | 'unreachable' | null }

// Cache settings for the visual editor's AutoRecover drafts. Modeled on
// Word's Save options: how often to write a recovery draft, where drafts are
// kept, whether to keep the last one after closing without saving, and how to
// clear the cached drafts.
export interface CacheSettings {
  enabled: boolean;
  intervalMinutes: number;
  directory: string;
  keepOnClose: boolean;
}
export interface CacheSettingsState extends CacheSettings {
  defaultDirectory: string;
  resolvedDirectory: string;
  draftCount: number;
  draftSize: number;
}
export interface RecoveryDraftFile { file: string; text: string; revision: string }
export interface RecoveryDraft { savedAt: number; document: string; files: RecoveryDraftFile[] }
export interface CacheClearResult { freedBytes: number; removed: number; skipped: number }
