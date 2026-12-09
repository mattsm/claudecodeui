/**
 * Claude SDK Integration
 *
 * This module provides SDK-based integration with Claude using the @anthropic-ai/claude-agent-sdk.
 * It mirrors the interface of claude-cli.js but uses the SDK internally for better performance
 * and maintainability.
 *
 * Key features:
 * - Direct SDK integration without child processes
 * - Session management with abort capability
 * - Options mapping between CLI and SDK formats
 * - WebSocket message streaming
 */

import crypto from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { ElicitationRequest, ElicitationResult, SDKUserMessage, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';

import {
  appendFilesInputTag,
  buildClaudeUserContent,
  normalizeImageDescriptors
} from '@/shared/image-attachments.js';
import {
  CLAUDE_PREDEFINED_MODELS,
  CLAUDE_ULTRACODE_EFFORT
} from '@/modules/providers/list/claude/claude-models.provider.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import {
  createHeldProcess,
  killHeldProcess,
  listHeldProcesses,
  listHeldProcessesForAdoption,
  readHolderSocketPath,
  type HeldProcess,
} from '@/modules/providers/shared/process-holder/process-holder.client.js';
import { askClaudeSideQuestion } from '@/modules/providers/list/claude/claude-side-question.provider.js';
import {
  createNotificationEvent,
  notifyBackgroundWorkCompleted,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled
} from '@/modules/notifications/index.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import {
  getReportedClaudeContextWindow,
  rememberClaudeContextWindow
} from '@/modules/providers/services/provider-token-usage.service.js';
import { createCompleteMessage, createNormalizedMessage, errorMessage } from '@/shared/utils.js';
import type {
  AnyRecord,
  BackgroundTaskSummary,
  HeldChatSession,
  HeldProcessSummary,
  ProviderModelsDefinition,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionRequest,
  SideQuestionSink,
  SideQuestionOutcome,
} from '@/shared/types.js';

// The notifications module is still JavaScript, and its defaults (`dedupeKey = null`)
// infer as the only accepted types; this states the shape callers really pass.
const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;

type ClaudeQuery = ReturnType<NonNullable<ProviderRuntimeContext['createQuery']>>;

/** The run's writer: the WebSocket writer adds a socket swap for reconnects. */
type ClaudeRuntimeWriter = ProviderRuntimeWriter & { updateWebSocket?(rawWs: unknown): void };

type ActiveSession = {
  instance: ClaudeQuery;
  startTime: number;
  status: 'active' | 'aborted';
  writer: ClaudeRuntimeWriter | null;
  releaseInput: ((reason?: InputReleaseReason) => void) | null;
  // Set the moment `releaseInput` actually runs (idle ceiling, or the turn
  // ending with no background work left). A native side question writes
  // into that same stdin, and the SDK drops a write after it has been
  // released rather than erroring, so this flag is the only signal
  // `askSideQuestion` has to fall back to the read-only fork instead.
  inputReleased: boolean;
  // Count of `askSideQuestion` native calls currently in flight against
  // this entry's live query. Carried across the mid-run re-registration
  // below (same process, same question), reset only when superseded.
  pendingNativeSideQuestions: number;
  // Set when a release was requested (turn end, idle ceiling) while the
  // count above was still positive, so the last question to settle knows
  // to pick the deferred release back up.
  releaseDeferred: boolean;
  /**
   * Delivers a user message into the running turn (see steerClaudeSDKSession).
   * Resolves false once the turn has ended and the message can no longer join
   * it; the caller then falls back to an ordinary next turn. With `afterTurn`
   * it is the other way round: the message is taken only once the turn has
   * ended, as a new turn on the same process.
   */
  steerInput: SteerInput | null;
};

/** What a steered message carries: its text, attachments, and the id it is tracked by. */
type SteerRequest = {
  command: string;
  images?: unknown;
  files?: unknown;
  messageId: string;
  /**
   * Set for a message that is a turn of its own on a process held open after
   * its turn ended (see deliverToHeldClaudeSDKSession). Without it the message
   * joins the turn in progress.
   */
  afterTurn?: boolean;
};

type SteerInput = (request: SteerRequest) => Promise<boolean>;

type ToolApprovalDecision = AnyRecord | null;

/** A pending approval's resolver, carrying the lookup fields getPendingApprovalsForSession reads. */
type ToolApprovalResolver = ((decision: ToolApprovalDecision) => void) & AnyRecord;

/**
 * A context-window reading. `used` is what the window holds; `total` is its size.
 */
type TokenBudget = {
  used: number;
  total: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: { input: number; output: number };
};

const activeSessions = new Map<string, ActiveSession>();
// Outstanding background tasks per live session, keyed like activeSessions. An
// entry lives exactly as long as the map entry it shadows: cleared when the
// session is removed, and reset when a newer run takes the key over.
const backgroundWork = createBackgroundWorkTracker();
const pendingToolApprovals = new Map<string, ToolApprovalResolver>();
// Query instances cancelled via abort-session. The abort handler already sent
// the terminal `complete` (aborted: true) to the client, so the run loop must
// not emit a second one when its generator winds down. Keyed by instance, not
// session: an aborted process can still be winding down when the next turn on
// the same session starts.
const abortedInstances = new WeakSet<ClaudeQuery>();
// Query instances interrupted because a newer run took over their session id
// (see addSession). Their run loops must stay silent on wind-down: the map
// entry, the abort flag, and all client-facing events belong to the new run.
const supersededInstances = new WeakSet<ClaudeQuery>();
// Query instances whose run loop has finished, i.e. whose CLI process is gone.
const finishedInstances = new WeakSet<ClaudeQuery>();

// Closing stdin does not end a CLI that still has background shells or agents
// going: it waits for them, up to its background-wait ceiling, and keeps
// running turns of its own (task notifications, messages from other sessions)
// that no client can see or stop. A stopped or superseded process gets this
// long to exit on its own before it is killed.
const ABORTED_PROCESS_GRACE_MS = 5 * 1000;
const SUPERSEDED_PROCESS_GRACE_MS = 30 * 1000;

/**
 * Why a run closed its CLI's stdin, as logged in the `input_released` record.
 * After that the run cannot write to the process any more; a CLI that still
 * has work going keeps running, and a later server only takes it over as a
 * released process.
 */
type InputReleaseReason =
  | 'turn_end'
  | 'task_stopped'
  | 'idle'
  | 'hard_ceiling'
  | 'superseded'
  | 'aborted'
  | 'adopted_released'
  | 'run_end';

// Task ids this server asked the CLI to stop, per process. Only such a stop
// ends with no turn of the CLI's own after it: a task the CLI ends itself (its
// time limit) gets a turn that reports it.
const requestedTaskStops = new WeakMap<object, Set<string>>();

function noteRequestedTaskStop(instance: unknown, taskId: string): void {
  if (!instance || typeof instance !== 'object') {
    return;
  }
  let ids = requestedTaskStops.get(instance);
  if (!ids) {
    ids = new Set();
    requestedTaskStops.set(instance, ids);
  }
  ids.add(taskId);
}

/** Kills a released process that has not exited after `graceMs`. */
function closeIfStillRunning(instance: ClaudeQuery | null | undefined, graceMs: number): void {
  if (!instance || typeof instance.close !== 'function') {
    return;
  }
  const timer = setTimeout(() => {
    if (finishedInstances.has(instance)) {
      return;
    }
    console.warn('[Claude SDK] released CLI process did not exit; closing it');
    try {
      instance.close?.();
    } catch (error) {
      console.error('Error closing Claude query:', error instanceof Error ? error.message : error);
    }
  }, graceMs);
  timer.unref?.();
}

// Fallback when CLAUDE_TOOL_APPROVAL_TIMEOUT_MS is unset or malformed. Kept at the
// value the runtime has always used so existing deployments are unaffected. It was
// originally chosen (64ebbaf3) to stay under a 60s SDK control-request timeout that
// no longer exists: the SDK now waits for a canUseTool answer indefinitely, which is
// why 0 (no timer) is safe here and why the default could become 0 in the future.
const DEFAULT_TOOL_APPROVAL_TIMEOUT_MS = 55000;

// Longest delay Node's setTimeout accepts (2^31 - 1 ms, ~24.8 days). Anything
// larger overflows, logs TimeoutOverflowWarning, and fires after 1 ms — which
// would deny every prompt instantly, the opposite of what a huge value asks for.
const MAX_TOOL_APPROVAL_TIMEOUT_MS = 2 ** 31 - 1;

// Only plain (optionally signed) integers count as a configured value; exponent,
// hex, or decimal notation would be silently truncated by parseInt ('1e6' -> 1ms).
const INTEGER_PATTERN = /^\s*[+-]?\d+\s*$/;

/**
 * Resolves how long a permission prompt (canUseTool) waits for the user before
 * the tool call is denied, from the raw CLAUDE_TOOL_APPROVAL_TIMEOUT_MS value:
 *
 * - unset, empty, or not a plain integer -> DEFAULT_TOOL_APPROVAL_TIMEOUT_MS
 * - 0 or any negative number             -> 0, meaning wait indefinitely (no timer)
 * - a positive number                    -> that many milliseconds, capped at
 *                                           MAX_TOOL_APPROVAL_TIMEOUT_MS
 *
 * Read per run rather than once at startup, like CLAUDE_CLI_PATH. Used by
 * queryClaudeSDK for every non-interactive prompt, by waitForToolApproval as its
 * default, and by the provider tests to pin the mapping (`|| 55000` used to turn
 * an explicit 0 back into the default).
 * @param {string|undefined} rawValue - process.env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS
 * @returns {number} timeout in milliseconds, 0 for no timeout
 */
export function resolveToolApprovalTimeoutMs(rawValue: string | undefined): number {
  if (typeof rawValue !== 'string' || !INTEGER_PATTERN.test(rawValue)) {
    return DEFAULT_TOOL_APPROVAL_TIMEOUT_MS;
  }
  const parsed = parseInt(rawValue, 10);
  if (parsed <= 0) {
    return 0;
  }
  return Math.min(parsed, MAX_TOOL_APPROVAL_TIMEOUT_MS);
}

// How long background work is allowed to keep running after a turn ends. This drives
// two halves of the same behaviour:
//
//  1. Passed to the spawned CLI as CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS, which is how
//     long it waits for still-running background *agents* before killing them.
//  2. A backstop on how long we hold the SDK's stdin open after a turn's `result`.
//     The SDK closes stdin as soon as a turn ends, and the CLI reads that EOF as
//     "print wind-down" — killing background *shells* after a short grace period,
//     which the ceiling above does not cover. Holding stdin open also lets the CLI
//     push follow-up turns (background-task completions, Monitor notifications,
//     scheduled wake-ups).
//
// The hold normally ends long before this: a turn with nothing outstanding closes
// stdin immediately, background work releases it as soon as it reports back, and a
// new turn supersedes the previous hold. This ceiling only catches background work
// that never reports at all, so an abandoned session cannot leak a CLI process
// forever. The timer resets on every message, so it measures silence, not total time.
const BG_WAIT_CEILING_MS = 30 * 60 * 1000;

// The CLI counts CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS from the end of the turn,
// whether or not stdin is still held, so passing the silence ceiling above killed
// any background Workflow or Agent that simply ran longer than 30 minutes. The CLI
// gets a separate hard limit instead; the silence timer above stays the normal
// release. CLOUDCLI_BG_HARD_CEILING_MS overrides it (0 = never).
export const CLI_BG_HARD_CEILING_MS = (() => {
  const configured = Number.parseInt(process.env.CLOUDCLI_BG_HARD_CEILING_MS ?? '', 10);
  return Number.isInteger(configured) && configured >= 0 ? configured : 6 * 60 * 60 * 1000;
})();

/**
 * Whether the silence timer may let a held process go.
 *
 * Silence is not the same as idle: a Workflow's agents can work for longer than
 * the silence ceiling without the parent session's stream carrying anything, and
 * releasing then let the CLI kill them on the spot (its own ceiling had long
 * passed). A watcher shell can also wait for hours before it reports. While the
 * tracker still lists outstanding tasks the hold is kept, up to the hard
 * ceiling counted from `heldSinceMs`: the work's last sign of life.
 *
 */
export function shouldReleaseOnSilence({ outstanding, heldSinceMs, nowMs, hardCeilingMs }: {
  outstanding: boolean;
  heldSinceMs: number;
  nowMs: number;
  hardCeilingMs: number;
}): boolean {
  if (!outstanding) {
    return true;
  }
  return hardCeilingMs > 0 && nowMs - heldSinceMs >= hardCeilingMs;
}

/** The line the CLI writes when its background-wait ceiling ends the run. */
export const CLI_BG_TERMINATED_PATTERN = /Background tasks still running after (\d+)s; terminating/;

// How long a turn that ended with steered messages still unread waits for the
// follow-up turn the CLI runs them in, before giving up and ending the run.
// That turn normally starts within milliseconds of the `result`; this only
// bounds a CLI that dropped them, so the session is not left processing.
const STEER_FOLLOW_UP_GRACE_MS = 30 * 1000;

const TOOLS_REQUIRING_INTERACTION = new Set(['AskUserQuestion', 'ExitPlanMode']);

// An MCP server's request for input travels as a permission request under this
// name. It is not a tool the model can call: the name routes the request to the
// client's McpElicitation panel and keys it in the pending-approval list, so a
// page refresh replays it like any other prompt.
const MCP_ELICITATION_TOOL_NAME = 'McpElicitation';

/**
 * Turns the client's answer to an McpElicitation request into the MCP result.
 * The panel accepts with `updatedInput.content` and declines with a denial. No
 * answer at all (an abort, a closed run) is `cancel`, never an invented accept.
 */
function toElicitationResult(decision: ToolApprovalDecision, mode: ElicitationRequest['mode']): ElicitationResult {
  if (!decision || decision.cancelled) {
    return { action: 'cancel' };
  }
  if (!decision.allow) {
    return { action: 'decline' };
  }
  // A URL request is accepted without content: accepting is consent to open
  // the page, and the server learns the outcome from the page itself.
  if (mode === 'url') {
    return { action: 'accept' };
  }
  const content = (decision.updatedInput as AnyRecord | undefined)?.content;
  const fields: Record<string, string | number | boolean | string[]> = {};
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    for (const [key, value] of Object.entries(content as AnyRecord)) {
      // Form fields are flat primitives, or string lists for multi-select.
      const isPrimitive = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
      const isStringList = Array.isArray(value) && value.every((item) => typeof item === 'string');
      if (isPrimitive || isStringList) {
        fields[key] = value as string | number | boolean | string[];
      }
    }
  }
  return { action: 'accept', content: fields };
}

// Ultracode is a session-scoped setting rather than an SDK effort level: it pairs xhigh
// effort with standing dynamic-workflow orchestration, and the CLI only honours it when
// Workflows are enabled. The catalog offers it as an effort choice for the picker, so the
// selection is translated back into the two options the SDK actually understands here.
const ULTRACODE_SDK_EFFORT = 'xhigh';

// The SDK forwards the CLI child's stderr through an explicit callback
// (`options.stderr`). This provider never set it, so that output was dropped
// on the floor — including the one line the CLI writes when it winds itself
// down:
//
//     Background tasks still running after <N>s; terminating.
//     Set CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 to wait indefinitely.
//
// That message therefore never reached the service log, which is why a run
// ended by the background-wait ceiling looks, from the outside, exactly like
// a run that vanished without a trace. Wiring the callback is what turns that
// guess into a reading.
//
// The same channel also carries SDK debug output, so it is forwarded under
// three limits. None of them is cosmetic:
//
//   1. Redaction before logging — stderr can carry argv fragments and paths.
//   2. A length cap per line — one runaway line must not swamp the journal.
//   3. A rate limit per RUN — a CLI stuck in a write loop would otherwise
//      flood the log. The counters live in the run's closure and die with it;
//      a per-session map would need someone to clean it up, and that is
//      exactly the kind of bookkeeping that gets forgotten.
const CLI_STDERR_MAX_LINE_CHARS = 500;
const CLI_STDERR_MAX_LINES_PER_WINDOW = 50;
const CLI_STDERR_WINDOW_MS = 60 * 1000;
// Upper bound on a partial line held back between chunks. The SDK forwards raw
// `data` events, so a logical line can arrive in pieces; without a bound, a
// stream that never emits a newline would grow this buffer without limit.
const CLI_STDERR_MAX_PENDING_CHARS = 8 * 1024;
// How much of an oversized, newline-less fragment survives an overflow
// discard. A PEM header's longest possible match (see PEM_BEGIN below) is
// well under 100 chars; keeping this much of the tail means a header that
// started forming right at the discard boundary can still complete once the
// rest of it arrives, instead of vanishing along with the rest of the
// discarded fragment.
const CLI_STDERR_OVERFLOW_TAIL_CHARS = 128;

// Redaction runs BEFORE truncation. Truncating first can cut a secret in half
// and leave the tail in place: the pattern no longer matches, so the filter
// stops working silently on exactly the line that needed it.
// Each entry replaces only the secret-shaped RUN, not the context around it.
// Two of them keep a capture group deliberately: this channel exists to make a
// failure readable, and a rule that blanks the whole line to hide the secret in
// it takes the diagnosis away with it. `https://<redacted>@registry.example.com`
// still says WHICH registry rejected the credentials.
const CLI_STDERR_REDACTIONS = [
  { pattern: /-----BEGIN[^-]{0,40}PRIVATE KEY-----/g, replacement: '<redacted>' },
  // Opaque bearer/basic credentials: no recognisable prefix to key on, so the
  // scheme word is the only handle. Keep it -- "Bearer <redacted>" tells the
  // reader an auth header was involved, which "<redacted>" alone does not.
  // No minimum length: `Basic dTpw` is the base64 of a two-character
  // `u:p`, four characters long, and is exactly as real a credential as a
  // longer one. A length floor here does not screen out prose -- "Basic
  // authentication" already matched at the old floor of 8 -- it only
  // screens out short secrets, which is the one thing this pattern exists
  // to catch.
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, replacement: '$1 <redacted>' },
  // Credentials in URL userinfo (scheme://user[:pass]@host). The password is
  // optional: a bare token used as the username (scheme://<token>@host, a
  // common shape for registry/CI credentials) carries the same secret with
  // no colon in sight, and the old mandatory `:pass` let it straight
  // through. Host and scheme survive on purpose; they are the diagnostic
  // half of the line.
  { pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]+)?@/gi, replacement: '$1<redacted>@' },
  { pattern: /\b(sk|pk|ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{8,}/g, replacement: '<redacted>' },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g, replacement: '<redacted>' },
  { pattern: /\bAKIA[0-9A-Z]{12,}\b/g, replacement: '<redacted>' },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, replacement: '<redacted>' },
  { pattern: /api\.telegram\.org\/bot[^/\s]+/g, replacement: '<redacted>' },
  { pattern: /[A-Za-z0-9_-]*(TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|APIKEY)[A-Za-z0-9_-]*\s*[=:]\s*\S+/gi, replacement: '<redacted>' },
];

/**
 * Redacts well-known secret shapes from one line of CLI stderr.
 *
 * @param {string} text - Raw stderr text.
 * @returns {string} The same text with secret-shaped runs replaced.
 */
function redactCliStderr(text: string): string {
  let out = String(text);
  for (const { pattern, replacement } of CLI_STDERR_REDACTIONS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Formats one CLI stderr line for the service log: redact, then cap.
 *
 * Kept as a pure function so both halves are testable on their own. The order
 * matters and is the reason this is one function rather than two calls at the
 * call site: capping first could split a secret and leave its tail readable.
 *
 * @param {string} sessionTag - Short session identifier for correlation.
 * @param {string} line - One raw stderr line, already trimmed.
 * @returns {string} The line to hand to the logger.
 */
// A PEM block spans many lines: a header, then base64 body lines that carry
// the actual key material, then a footer. The single-line pattern above only
// ever sees the header, so redacting line by line would blank the header and
// print the key underneath it -- the worst of both worlds, because the log
// then *looks* redacted.
const PEM_BEGIN = /-----BEGIN[^-]{0,40}PRIVATE KEY-----/;
const PEM_END = /-----END[^-]{0,40}PRIVATE KEY-----/;
const PEM_PLACEHOLDER = '<redacted private key>';

/**
 * Formats stderr lines, suppressing whole PEM private-key blocks.
 *
 * Stateful by necessity: whether a base64 line is key material or ordinary
 * output cannot be decided from the line itself. The state lives per run and
 * dies with it.
 *
 * @param {() => string} sessionTag - Supplies the current session tag.
 * @returns {(line: string) => string} Formatter for one stderr line.
 */
function createCliStderrFormatter(sessionTag: () => string): (line: string) => string {
  let insidePem = false;
  return (line: string) => {
    if (insidePem) {
      if (PEM_END.test(line)) {
        insidePem = false;
      }
      return formatCliStderrLine(sessionTag(), PEM_PLACEHOLDER);
    }
    if (PEM_BEGIN.test(line)) {
      // A line carrying the whole block at once closes it again immediately.
      insidePem = !PEM_END.test(line);
      return formatCliStderrLine(sessionTag(), PEM_PLACEHOLDER);
    }
    return formatCliStderrLine(sessionTag(), line);
  };
}

/**
 * Reassembles complete lines from raw stderr chunks.
 *
 * The SDK forwards the child's `stderr` `data` events verbatim — it calls
 * `options.stderr` straight from the data handler, with no line framing. A
 * logical line can therefore arrive split across two chunks, and a secret
 * split that way slips past redaction because neither half matches the
 * pattern on its own.
 *
 * Kept as a factory so the buffering is testable on its own: this is exactly
 * the kind of state that is easy to get subtly wrong and impossible to see
 * afterwards in a log that looks plausible.
 *
 * The overflow branch used to hand the whole oversized fragment to `emit()`
 * as if it were a complete line, then reset to `''`. If a PEM header started
 * forming right at the cut, that fragment is an incomplete header the
 * formatter's PEM_BEGIN regex correctly does not match -- and resetting to
 * `''` throws the incomplete header away for good, so the formatter's
 * `insidePem` state never turns on and the real key-body lines that follow
 * pass through unredacted. Keeping a short, bounded tail instead of
 * discarding everything means that header can still complete.
 *
 * @param {(line: string) => void} emit - Receives each complete line.
 * @param {number} [maxPending] - Cap on a held-back fragment.
 * @param {(discardedChars: number) => void} [onOverflow] - Told how many
 *   characters of an oversized, newline-less fragment were dropped. Silence
 *   here would mean an operator has no way to learn that some stderr bytes
 *   never reached the log at all.
 * @returns {{push: (chunk: string) => void, flush: () => void}}
 */
function createCliStderrChunker(
  emit: (line: string) => void,
  maxPending = CLI_STDERR_MAX_PENDING_CHARS,
  onOverflow: (discardedChars: number) => void = () => {},
): { push: (chunk: unknown) => void; flush: () => void } {
  let pending = '';
  return {
    push(chunk: unknown) {
      pending += String(chunk ?? '');
      // A stream that never emits a newline must not grow this buffer forever.
      // Discarding down to a short tail -- instead of to '' -- bounds memory
      // the same way while still letting a PEM header that straddles the cut
      // complete once the rest of it arrives (see the tail-size comment on
      // CLI_STDERR_OVERFLOW_TAIL_CHARS).
      if (pending.length > maxPending && !pending.includes('\n')) {
        const kept = Math.min(pending.length, CLI_STDERR_OVERFLOW_TAIL_CHARS);
        onOverflow(pending.length - kept);
        pending = pending.slice(-kept);
        return;
      }
      const parts = pending.split('\n');
      pending = parts.pop() ?? '';
      for (const line of parts) {
        emit(line);
      }
    },
    // Anything still buffered is a real line; it just never got its newline
    // before the run ended.
    flush() {
      if (pending) {
        emit(pending);
        pending = '';
      }
    },
  };
}

/**
 * Rate-limits CLI stderr without letting the redaction state fall behind.
 *
 * The throttle and the PEM-block formatter are each correct on their own. The
 * bug lived at their handover: the formatter used to be called only for lines
 * that survived the throttle, so a suppressed END marker left `insidePem`
 * stuck and every later line of the run came out as the placeholder. State
 * must advance for EVERY line; only the writing is rate-limited.
 *
 * Kept as a factory for the same reason as the chunker above: this is state
 * that is easy to get subtly wrong and impossible to see afterwards in a log
 * that looks plausible.
 *
 * @param {object} deps
 * @param {(line: string) => string} deps.format - Stateful line formatter.
 * @param {(text: string) => void} deps.sink - Receives lines that pass.
 * @param {(dropped: number) => void} deps.throttleNotice - Reports losses.
 * @param {() => number} [deps.now] - Clock, injectable for tests.
 * @returns {{push: (line: string) => void, flushDropped: () => void}}
 */
function createCliStderrEmitter({ format, sink, throttleNotice, now = Date.now }: {
  format: (line: string) => string;
  sink: (text: string) => void;
  throttleNotice: (dropped: number) => void;
  now?: () => number;
}): { push: (rawLine: unknown) => void; flushDropped: () => void } {
  let windowStart = 0;
  let linesInWindow = 0;
  let dropped = 0;

  // A throttle that hides its own losses is a log that lies.
  const flushDropped = () => {
    if (dropped > 0) {
      throttleNotice(dropped);
      dropped = 0;
    }
  };

  const push = (rawLine: unknown) => {
    const line = String(rawLine ?? '').trim();
    if (!line) {
      return;
    }
    // BEFORE the throttle, unconditionally: the formatter carries the PEM
    // block state across lines. Skipping it for a dropped line would lose the
    // END marker and silently redact the rest of the run.
    const formatted = format(line);
    const stamp = now();
    if (stamp - windowStart >= CLI_STDERR_WINDOW_MS) {
      // Report what the previous window swallowed before opening a new one.
      flushDropped();
      windowStart = stamp;
      linesInWindow = 0;
    }
    if (linesInWindow >= CLI_STDERR_MAX_LINES_PER_WINDOW) {
      dropped += 1;
      return;
    }
    linesInWindow += 1;
    sink(formatted);
  };

  return { push, flushDropped };
}


function formatCliStderrLine(sessionTag: string, line: string): string {
  const safe = redactCliStderr(line);
  const capped = safe.length > CLI_STDERR_MAX_LINE_CHARS
    ? `${safe.slice(0, CLI_STDERR_MAX_LINE_CHARS - 1)}\u2026`
    : safe;
  return `[claude-cli-stderr] ${sessionTag} ${capped}`;
}

function resolveClaudeEffort(
  model: string,
  effort: unknown,
  modelsDefinition: ProviderModelsDefinition = CLAUDE_PREDEFINED_MODELS,
): string | undefined {
  const selectedModel = modelsDefinition?.OPTIONS?.find((option) => option.value === model) || null;
  const allowedEfforts = selectedModel?.effort?.values
    ?.map((value) => value.value) || [];
  return typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort
    : undefined;
}

/**
 * Writes the resolved effort choice onto the SDK options, expanding `ultracode` into the
 * xhigh effort level plus the session-scoped settings it requires.
 * @param {Object} sdkOptions - SDK options being built
 * @param {string|undefined} resolvedEffort - Catalog-validated effort selection
 */
function applyClaudeEffort(sdkOptions: AnyRecord, resolvedEffort: string | undefined) {
  if (!resolvedEffort) {
    return;
  }

  if (resolvedEffort !== CLAUDE_ULTRACODE_EFFORT) {
    sdkOptions.effort = resolvedEffort;
    return;
  }

  sdkOptions.effort = ULTRACODE_SDK_EFFORT;
  sdkOptions.settings = {
    ...(sdkOptions.settings || {}),
    ultracode: true,
    enableWorkflows: true
  };
}

function createRequestId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString('hex');
}

type ToolApprovalWaitOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  onCancel?: (reason: string) => void;
  metadata?: AnyRecord;
};

function waitForToolApproval(requestId: string, options: ToolApprovalWaitOptions = {}): Promise<ToolApprovalDecision> {
  // Default to the env-configured value so a caller that omits timeoutMs still
  // honours CLAUDE_TOOL_APPROVAL_TIMEOUT_MS (canUseTool passes it explicitly).
  const {
    timeoutMs = resolveToolApprovalTimeoutMs(process.env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS),
    signal,
    onCancel,
    metadata,
  } = options;

  return new Promise<ToolApprovalDecision>(resolve => {
    let settled = false;

    const finalize = (decision: ToolApprovalDecision) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(decision);
    };

    let timeout: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      pendingToolApprovals.delete(requestId);
      if (timeout) clearTimeout(timeout);
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
    };

    // timeoutMs 0 = wait indefinitely (interactive tools)
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        onCancel?.('timeout');
        finalize(null);
      }, timeoutMs);
    }

    const abortHandler = () => {
      onCancel?.('cancelled');
      finalize({ cancelled: true });
    };

    if (signal) {
      if (signal.aborted) {
        onCancel?.('cancelled');
        finalize({ cancelled: true });
        return;
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const resolver: ToolApprovalResolver = (decision) => {
      finalize(decision);
    };
    // Attach metadata for getPendingApprovalsForSession lookup
    if (metadata) {
      Object.assign(resolver, metadata);
    }
    pendingToolApprovals.set(requestId, resolver);
  });
}

function resolveToolApproval(requestId: string, decision: ToolApprovalDecision) {
  const resolver = pendingToolApprovals.get(requestId);
  if (resolver) {
    resolver(decision);
  }
}

// Match stored permission entries against a tool + input combo.
// This only supports exact tool names and the Bash(command:*) shorthand
// used by the UI; it intentionally does not implement full glob semantics,
// introduced to stay consistent with the UI's "Allow rule" format.
function matchesToolPermission(entry: string, toolName: string, input: unknown) {
  if (!entry || !toolName) {
    return false;
  }

  if (entry === toolName) {
    return true;
  }

  const bashMatch = entry.match(/^Bash\((.+):\*\)$/);
  if (toolName === 'Bash' && bashMatch) {
    const allowedPrefix = bashMatch[1];
    let command = '';

    if (typeof input === 'string') {
      command = input.trim();
    } else if (input && typeof input === 'object' && typeof (input as AnyRecord).command === 'string') {
      command = (input as AnyRecord).command.trim();
    }

    if (!command) {
      return false;
    }

    return command.startsWith(allowedPrefix);
  }

  return false;
}

/**
 * Environment for the spawned CLI. Forwards all host env vars (e.g. ANTHROPIC_BASE_URL);
 * since SDK 0.2.113, options.env replaces process.env instead of overlaying it.
 *
 * Claude Code turns the Artifact tools off for SDK-driven sessions unless
 * CLAUDE_CODE_ARTIFACT is set, so a session continued from this UI would lose them.
 * Default it on; a host value (e.g. CLAUDE_CODE_ARTIFACT=0) still wins.
 *
 * @param {NodeJS.ProcessEnv} [hostEnv] - Environment to forward, `process.env` by default
 * @returns {NodeJS.ProcessEnv} Environment for the spawned CLI
 */
export function buildClaudeSdkEnv(hostEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    CLAUDE_CODE_ARTIFACT: '1',
    CLAUDE_CODE_ENTRYPOINT: 'claudecodeui',
    ...hostEnv,
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(CLI_BG_HARD_CEILING_MS),
  };
}

export function mapCliOptionsToSDK(options: AnyRecord = {}) {
  const {
    providerSessionId, cwd, toolsSettings, permissionMode, effort, resumeAnchorId, resumeFromScratch, enforcePermissionMode,
  } = options;

  const sdkOptions: AnyRecord = {};

  sdkOptions.env = buildClaudeSdkEnv();

  // Resolve the executable eagerly on Windows because the SDK uses raw child_process.spawn,
  // which does not reliably follow npm's shell wrappers like cross-spawn does.
  // When nothing resolves the option stays unset on purpose: the SDK then falls back to the
  // binary it ships, which beats handing it a bare `claude` that raw spawn can never launch.
  const claudeExecutablePath = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (claudeExecutablePath) {
    sdkOptions.pathToClaudeCodeExecutable = claudeExecutablePath;
  }

  if (cwd) {
    sdkOptions.cwd = cwd;
  }

  // A chat turn's 'default' means "whatever the user's settings say", so it is left unset and the SDK applies
  // permissions.defaultMode. A caller that explicitly asked for a mode (the Agent API) gets exactly that mode,
  // including 'default', so a user-level bypass setting cannot silently skip the approvals it asked for.
  if (permissionMode && (permissionMode !== 'default' || enforcePermissionMode === true)) {
    sdkOptions.permissionMode = permissionMode;
  }

  const settings = toolsSettings || {
    allowedTools: [],
    disallowedTools: [],
    skipPermissions: false
  };

  if (settings.skipPermissions && permissionMode !== 'plan') {
    sdkOptions.permissionMode = 'bypassPermissions';
  }

  let allowedTools = [...(settings.allowedTools || [])];

  if (permissionMode === 'plan') {
    const planModeTools = ['Read', 'Task', 'exit_plan_mode', 'TodoRead', 'TodoWrite', 'WebFetch', 'WebSearch'];
    for (const tool of planModeTools) {
      if (!allowedTools.includes(tool)) {
        allowedTools.push(tool);
      }
    }
  }

  sdkOptions.allowedTools = allowedTools;

  // Use the tools preset to make all default built-in tools available (including AskUserQuestion).
  // This was introduced in SDK 0.1.57. Omitting this preserves existing behavior (all tools available),
  // but being explicit ensures forward compatibility and clarity.
  sdkOptions.tools = { type: 'preset', preset: 'claude_code' };

  sdkOptions.disallowedTools = settings.disallowedTools || [];

  sdkOptions.model = options.model || CLAUDE_PREDEFINED_MODELS.DEFAULT;

  applyClaudeEffort(sdkOptions, resolveClaudeEffort(
    sdkOptions.model,
    effort,
    options.effortModels || CLAUDE_PREDEFINED_MODELS,
  ));

  sdkOptions.systemPrompt = {
    type: 'preset',
    preset: 'claude_code'
  };

  sdkOptions.settingSources = ['project', 'user', 'local'];

  // The SDK resumes with the provider-native session id, never the app id.
  // `resumeFromScratch` is set when the very first prompt of a conversation was
  // edited: there is nothing before it to resume through, so the turn has to
  // start the conversation over instead.
  if (providerSessionId && !resumeFromScratch) {
    sdkOptions.resume = providerSessionId;

    // Editing an already-sent message re-runs the conversation truncated just
    // before it. `resumeSessionAt` is inclusive of the uuid it names, so the
    // caller resolves the last row to KEEP and passes that — never the edited
    // turn itself, which would leave the original prompt in context.
    if (resumeAnchorId) {
      sdkOptions.resumeSessionAt = resumeAnchorId;
    }
  }

  return sdkOptions;
}

/**
 * Adds a session to the active sessions map
 * @param {string} sessionId - Session identifier
 * @param {Object} queryInstance - SDK query instance
 * @param {Object} writer - WebSocket writer for reconnect support
 * @param {Function} releaseInput - Closes the held stdin stream so the CLI can exit; takes the reason it logs
 * @param {Function} steerInput - Pushes a user message into the running turn
 */
function addSession(
  sessionId: string,
  queryInstance: ClaudeQuery,
  writer: ClaudeRuntimeWriter | null = null,
  releaseInput: ((reason?: InputReleaseReason) => void) | null = null,
  steerInput: SteerInput | null = null,
) {
  const existing = activeSessions.get(sessionId);
  // A different live instance under the same key means an earlier run was
  // superseded without being stopped (e.g. an abort that raced run setup and
  // found nothing to interrupt). Overwriting it here would strand its
  // generator forever — this map entry is the only handle for interrupting
  // it. Stop it directly rather than via abortClaudeSDKSession, which would
  // mark it aborted and send the client an aborted `complete` for it.
  const superseding = Boolean(
    existing && existing.status === 'active' && existing.instance && existing.instance !== queryInstance
  );
  if (superseding && existing) {
    supersededInstances.add(existing.instance);
    Promise.resolve()
      .then(() => existing.instance.interrupt())
      .catch((error) => {
        console.error(`Error interrupting superseded run for session ${sessionId}:`, error?.message || error);
      });
    existing.releaseInput?.('superseded');
    closeIfStillRunning(existing.instance, SUPERSEDED_PROCESS_GRACE_MS);
    // Whatever the superseded process had outstanding dies with it and will
    // never report, so the new run starts from an empty task set.
    backgroundWork.clear(sessionId);
  }
  const carried = superseding ? null : existing;
  const sessionEntry: ActiveSession = {
    instance: queryInstance,
    startTime: carried?.startTime || Date.now(),
    status: 'active',
    writer,
    // Set the moment `releaseInput` actually runs (idle ceiling, or the turn
    // ending with no background work left). A native side question writes
    // into that same stdin, and the SDK drops a write after it has been
    // released rather than erroring, so this flag is the only signal
    // `askSideQuestion` has to fall back to the read-only fork instead.
    inputReleased: false,
    releaseInput: null,
    // Count of `askSideQuestion` native calls currently in flight against
    // this entry's live query. Carried across the mid-run re-registration
    // below (same process, same question), reset only when superseded.
    pendingNativeSideQuestions: carried?.pendingNativeSideQuestions || 0,
    // Set when a release was requested (turn end, idle ceiling) while the
    // count above was still positive, so the last question to settle knows
    // to pick the deferred release back up.
    releaseDeferred: carried?.releaseDeferred || false,
    // Re-registered mid-run once the provider session id lands; keep the
    // steer entry point like the closer below.
    steerInput: steerInput || carried?.steerInput || null,
  };
  // Re-registered mid-run once the provider session id lands; keep the closer.
  const effectiveReleaseInput = releaseInput || carried?.releaseInput || null;
  sessionEntry.releaseInput = effectiveReleaseInput
    ? (reason?: InputReleaseReason) => {
      sessionEntry.inputReleased = true;
      effectiveReleaseInput(reason);
    }
    : null;
  activeSessions.set(sessionId, sessionEntry);
  // The history reader reports a background agent as running or stopped by
  // whether this entry exists, and the cached history does not see this map.
  sessionHistoryCache.invalidate(sessionId);
}

/**
 * Lets go of the process an earlier run left holding a session open, so the
 * next turn can take the session over.
 *
 * Closing stdin is not enough on its own: the CLI's wind-down waits for the
 * background agents the process still has going — for up to the ceiling it
 * was started with (BG_WAIT_CEILING_MS) — so an abandoned process with an
 * agent outstanding would run next to the process that replaced it for as
 * long as the agent does, both appending to the same session file. Stop the
 * tasks first, while stdin is still open: the SDK drops control requests
 * written after stdin has ended, which is also why the interrupt a later
 * supersede sends to this process cannot do the job.
 *
 * The stops are not awaited — each request is written to the CLI before this
 * returns, and a reply is only missing when the process has already gone.
 * @param {string} sessionId - Session identifier
 */
function releaseHeldSession(sessionId: string) {
  const held = getSession(sessionId);
  if (!held) {
    return;
  }
  stopOutstandingTasks(sessionId, held.instance);
  held.releaseInput?.('superseded');
  closeIfStillRunning(held.instance, SUPERSEDED_PROCESS_GRACE_MS);
}

/**
 * Asks the CLI to stop every background task it still has going for a session.
 * Not awaited; see releaseHeldSession.
 */
function stopOutstandingTasks(sessionId: string, instance: ClaudeQuery | null | undefined): void {
  for (const task of backgroundWork.outstanding(sessionId)) {
    // A stop that cannot be delivered changes nothing about what happens
    // next: the process is on its way out either way. Guard the synchronous
    // call too, so a failing stop can never skip the release after it.
    try {
      noteRequestedTaskStop(instance, task.taskId);
      Promise.resolve(instance?.stopTask?.(task.taskId)).catch(() => {});
    } catch {
      // Same as a rejected stop.
    }
  }
}

/**
 * Removes a session from the active sessions map
 * @param {string} sessionId - Session identifier
 */
function removeSession(sessionId: string) {
  activeSessions.delete(sessionId);
  // No process, no background work: anything still tracked was killed with it.
  backgroundWork.clear(sessionId);
  // See addSession: a page cached while the process was up still says
  // `running` for any agent that never reported back.
  sessionHistoryCache.invalidate(sessionId);
}

/**
 * Gets a session from the active sessions map
 * @param {string} sessionId - Session identifier
 * @returns {Object|undefined} Session data or undefined
 */
function getSession(sessionId: string) {
  return activeSessions.get(sessionId);
}

/**
 * Gets all active session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getAllSessions() {
  return Array.from(activeSessions.keys());
}

/**
 * Emits one greppable line per lifecycle transition of a Claude run.
 *
 * The Agent SDK owns the CLI child process, so this provider never holds a
 * process handle: the *run* is the smallest unit it can observe. These records
 * therefore report when a run started, which session it belonged to, who owned
 * it, and how and why it ended.
 *
 * @param {string} event - Lifecycle transition: run_start, session_created,
 *   abort_requested or run_end.
 * @param {Object} fields - Event payload; serialized as JSON so log processors
 *   can parse it without a format-specific reader.
 */
function logRunLifecycle(event: string, fields: AnyRecord): void {
  console.log(`[Claude SDK] lifecycle ${event}`, JSON.stringify(fields));
}

/**
 * Decides the terminal outcome of a run that ended by throwing.
 *
 * A run can fail AFTER it already reported success: the `result` message sends
 * the client a terminal complete with exit code 0, and the held stream can then
 * throw while winding down. Recording `error`/1 for that run gives it two
 * contradicting terminal outcomes -- the client was told it worked, the log says
 * it did not. Whoever reads the two together later cannot tell which is true.
 *
 * So the outcome the client already saw wins, and the late failure is recorded
 * beside it as `lateError` rather than replacing it. Nothing is lost: the error
 * is still in the record, it just no longer contradicts the run's own result.
 *
 * Pure on purpose -- this is the part worth testing without a live SDK.
 *
 * The message itself has to survive `JSON.stringify()` in `logRunLifecycle()`.
 * `error` is whatever got thrown -- there is no guarantee `error.message` is a
 * string, or that stringifying it cannot itself throw (a BigInt message, or an
 * object whose `toString()` throws). By the time this runs, `logRunEnd()` has
 * already set `runEndLogged`, so a throw here would drop the terminal record
 * entirely with no fallback able to re-emit it.
 *
 * @param {Object} args
 * @param {boolean} args.turnCompleteSent - Client already got a terminal complete.
 * @param {*} args.error - The thrown value.
 * @returns {{reason: string, exitCode: number|null, error?: string, lateError?: string}}
 *   Fields for the run_end record. Exactly one of `error` / `lateError` is set:
 *   `error` when the run failed outright, `lateError` when it had already
 *   reported success. Which one carries the message is the whole point -- a
 *   reader treats `error` as "this run failed".
 */
function resolveRunEndOutcome({ turnCompleteSent, error }: { turnCompleteSent: boolean; error: unknown }) {
  let message: string;
  try {
    message = String((error as { message?: unknown } | null)?.message ?? error);
  } catch {
    message = 'Unserializable error';
  }
  if (turnCompleteSent) {
    return { reason: 'completed', exitCode: 0, lateError: message };
  }
  return { reason: 'error', exitCode: 1, error: message };
}

/**
 * Transforms SDK messages to WebSocket format expected by frontend
 * @param {Object} sdkMessage - SDK message object
 * @returns {Object} Transformed message ready for WebSocket
 */
function transformMessage(sdkMessage: AnyRecord): AnyRecord {
  // Extract parent_tool_use_id for subagent tool grouping
  if (sdkMessage.parent_tool_use_id) {
    return {
      ...sdkMessage,
      parentToolUseId: sdkMessage.parent_tool_use_id
    };
  }
  return sdkMessage;
}

/**
 * True for the user bubble the SDK echoes for a subagent's own prompt.
 *
 * Subagent traffic carries `parent_tool_use_id`, so this echo lands in the main
 * thread and stacks a second copy of the prompt right below the Agent tool card
 * that already displays it. It also disappears on reload, because the transcript
 * keeps that turn in the subagent's sidechain rather than the session file.
 * @param {Object} message - Normalized message about to be sent to the client
 * @returns {boolean}
 */
export function isSubagentPromptEcho(message: AnyRecord | null | undefined) {
  return Boolean(message?.parentToolUseId) && message?.role === 'user' && message?.kind === 'text';
}

function readNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The window a budget is measured against: the one the SDK reported for the
 * session's model when known, else the server-wide CONTEXT_WINDOW setting.
 * @param {number|null|undefined} reportedContextWindow - SDK-reported window
 * @returns {number} Context window in tokens
 */
function resolveContextWindow(reportedContextWindow?: number | null): number {
  if (typeof reportedContextWindow === 'number' && Number.isFinite(reportedContextWindow) && reportedContextWindow > 0) {
    return reportedContextWindow;
  }
  return parseInt(process.env.CONTEXT_WINDOW ?? '', 10) || 160000;
}

/**
 * Reads the context window the SDK measured for the model that served a turn.
 *
 * `result.modelUsage` has one entry per model the turn billed, subagents'
 * included, so the entry has to be the main thread's model. Its key is the id
 * the CLI requested, which for a 1M variant carries a `[1m]` suffix that the
 * assistant rows' `message.model` lacks (`claude-sonnet-5-5[1m]` vs
 * `claude-sonnet-5-5`); newer CLIs also state the bare id as `canonicalModel`.
 * @param {Object} sdkMessage - SDK stream message
 * @param {string|null} mainModel - `message.model` of the turn's main-thread assistant rows
 * @returns {number|null} The reported window, or null when there is none
 */
function readReportedContextWindow(sdkMessage: AnyRecord, mainModel: string | null): number | null {
  const modelUsage = sdkMessage?.type === 'result' ? sdkMessage.modelUsage : null;
  if (!modelUsage || typeof modelUsage !== 'object') {
    return null;
  }

  const reported = Object.entries(modelUsage as Record<string, AnyRecord>).filter(
    ([, modelData]) => modelData && typeof modelData === 'object' && readNumber(modelData.contextWindow) > 0
  );
  const exactMatch = reported.find(([modelKey]) => modelKey === mainModel);
  const variantMatch = reported.find(([modelKey, modelData]) => (
    Boolean(mainModel)
    && (modelData.canonicalModel === mainModel || modelKey.replace(/\[[^\]]*\]$/, '') === mainModel)
  ));
  // A turn that billed a single model was served by it, whatever it is called.
  const entry = exactMatch ?? variantMatch ?? (reported.length === 1 ? reported[0] : null);
  return entry ? readNumber(entry[1].contextWindow) : null;
}

/**
 * Builds a context-window budget from an Anthropic-shaped usage payload.
 *
 * `input_tokens + cache_read + cache_creation` is one request's whole prompt,
 * which is exactly what the context window holds at that moment.
 * @param {Object} messageUsage - Anthropic usage payload
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget} Token budget object
 */
function buildTokenBudget(messageUsage: AnyRecord, reportedContextWindow?: number | null): TokenBudget {
  const directInputTokens = readNumber(messageUsage.input_tokens ?? messageUsage.inputTokens);
  const cacheCreationTokens = readNumber(messageUsage.cache_creation_input_tokens ?? messageUsage.cacheCreationInputTokens ?? messageUsage.cacheCreationTokens);
  const cacheReadTokens = readNumber(messageUsage.cache_read_input_tokens ?? messageUsage.cacheReadInputTokens ?? messageUsage.cacheReadTokens);
  const cacheTokens = cacheCreationTokens + cacheReadTokens;
  const inputTokens = directInputTokens + cacheTokens;
  const outputTokens = readNumber(messageUsage.output_tokens ?? messageUsage.outputTokens);
  const contextWindow = resolveContextWindow(reportedContextWindow);

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Extracts the session's context-window usage from an SDK stream message.
 *
 * Only assistant messages describe the context window: each one reports the
 * prompt its own request carried. The turn-ending `result` is deliberately not
 * a source here — see `extractCumulativeTokenBudget`.
 * @param {Object} sdkMessage - SDK stream message
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractTokenBudget(sdkMessage: unknown, reportedContextWindow?: number | null): TokenBudget | null {
  if (!sdkMessage || typeof sdkMessage !== 'object') {
    return null;
  }

  // Subagent traffic (parent_tool_use_id set) reports the subagent's own
  // context window, not this session's — surfacing it makes the counter drop
  // to the subagent's number and bounce back on the next main-thread event.
  const message = sdkMessage as AnyRecord;
  if (message.parent_tool_use_id) {
    return null;
  }

  // Only assistant messages carry Anthropic-shaped usage. System
  // task_progress/task_notification events have a top-level `usage` too, but
  // shaped {total_tokens, tool_uses, duration_ms} — reading Anthropic keys
  // off it yields an all-zero budget that flashes "0" in the composer.
  if (message.type !== 'assistant') {
    return null;
  }

  const messageUsage = message.message?.usage;
  if (!messageUsage || typeof messageUsage !== 'object') {
    return null;
  }

  return buildTokenBudget(messageUsage, reportedContextWindow);
}

/**
 * Last-resort budget read from a turn's `result` message.
 *
 * `result.usage` and `result.modelUsage` are the turn's *bill*: every request
 * the turn made, summed, including each subagent's. A turn that made four
 * requests therefore reports roughly four times the context the conversation
 * actually holds, so publishing it made the counter leap at the end of a turn
 * and fall back on the next assistant message — worst with subagents running,
 * whose requests inflate the sum without ever entering this session's context.
 *
 * It is still the only usage an SDK build that reports none per assistant
 * message ever emits, so it stays available for the caller to use when a turn
 * produced no assistant budget at all.
 * @param {Object} sdkMessage - SDK stream message
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractCumulativeTokenBudget(rawMessage: unknown, reportedContextWindow?: number | null): TokenBudget | null {
  const sdkMessage = rawMessage as AnyRecord | null;
  if (!sdkMessage || typeof sdkMessage !== 'object' || sdkMessage.type !== 'result') {
    return null;
  }

  if (sdkMessage.usage && typeof sdkMessage.usage === 'object') {
    return buildTokenBudget(sdkMessage.usage, reportedContextWindow);
  }

  if (!sdkMessage.modelUsage || typeof sdkMessage.modelUsage !== 'object') {
    return null;
  }

  // Fallback for older SDK messages with only modelUsage
  const modelKey = Object.keys(sdkMessage.modelUsage)[0];
  const modelData = sdkMessage.modelUsage[modelKey];

  if (!modelData || typeof modelData !== 'object') {
    return null;
  }

  const inputTokens = readNumber(modelData.cumulativeInputTokens ?? modelData.inputTokens);
  const outputTokens = readNumber(modelData.cumulativeOutputTokens ?? modelData.outputTokens);
  const totalUsed = inputTokens + outputTokens;
  const contextWindow = resolveContextWindow(reportedContextWindow);

  return {
    used: totalUsed,
    total: contextWindow,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

// Tool calls that leave work running past the end of a turn. Bash and Agent only
// count when they are backgrounded; the rest defer or watch work by nature.
// Workflow belongs here rather than in a branch of its own: its input schema has
// no foreground option at all, so every call returns a task id immediately and
// reports back in a later turn.
const DEFERRED_WORK_TOOLS = new Set(['Monitor', 'ScheduleWakeup', 'CronCreate', 'TaskCreate', 'Workflow']);

/**
 * Detects tool calls that keep working after the turn's `result` arrives.
 *
 * Only turns that start background work need their CLI process held open; every
 * other turn can let it exit immediately, as it did before the hold existed.
 *
 * Used by the providers module's tests, which pin the tool matching directly:
 * the alternative is driving a whole SDK run to observe whether stdin was held,
 * and the cost of getting this wrong is silently killed background work.
 *
 * @param {Object} sdkMessage - SDK stream message
 * @returns {boolean} True when the message launches work that outlives the turn
 */
export function startsBackgroundWork(sdkMessage: AnyRecord | null | undefined) {
  const content = sdkMessage?.message?.content;
  if (!Array.isArray(content)) {
    return false;
  }

  return content.some((block: AnyRecord | null) => {
    if (block?.type !== 'tool_use') {
      return false;
    }
    if (block.name === 'Bash') {
      return block.input?.run_in_background === true;
    }
    // A backgrounded subagent outlives the turn exactly like a backgrounded
    // Bash does, so the process has to be held open for it to report back.
    // Agents background by default — `run_in_background` is optional and only
    // an explicit `false` opts out — hence `!== false` rather than `=== true`.
    // A foreground agent must stay out of DEFERRED_WORK_TOOLS: it never pushes
    // a follow-up turn, so it would pin the process for the full ceiling.
    if (block.name === 'Agent') {
      return block.input?.run_in_background !== false;
    }
    return DEFERRED_WORK_TOOLS.has(block.name);
  });
}

// `task_updated` patch statuses after which a task is gone for good. `pending`,
// `running` and `paused` are still outstanding; `killed` is what the CLI
// writes when it stops a task itself (the task notification spells it
// `stopped`).
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'killed']);

/**
 * Tracks the background tasks each live session still has outstanding, folded
 * from the `system` task events the SDK stream already carries.
 *
 * `startsBackgroundWork` above only knows that a turn *launched* something
 * lasting; this knows what is still running and which task ids it answers to,
 * which is what the running-sessions list and a stop request need once the
 * turn's `result` has gone out and nothing else remembers the session is busy.
 *
 * Verified against a real query (SDK 0.3.165): `task_started` carries
 * `task_id`, `tool_use_id`, `task_type` and `description` for every agent,
 * workflow and backgrounded command (a foreground Bash emits nothing);
 * `task_notification` settles a task with any status; `task_updated` carries
 * only `task_id` and a patch, and is terminal when the patch's `status` is.
 * Housekeeping tasks the CLI starts on its own have no `tool_use_id` and are
 * not tracked — nothing in the transcript could show them.
 *
 * Exported so the folding can be driven with the four event shapes directly;
 * the runtime keeps one instance keyed like `activeSessions`.
 *
 */
export function createBackgroundWorkTracker() {
  const sessions = new Map<string, Map<string, BackgroundTaskSummary>>();
  /**
   * Tool-use ids the session's own turns issued. A task started for a call an
   * agent made inside its own transcript — a workflow agent's backgrounded
   * command, say — reaches this stream too, and nothing in the parent
   * transcript could show it; it is kept for stopping but flagged `nested`.
   */
  const ownToolUseIds = new Map<string, Set<string>>();
  /**
   * What each Agent call asked for, by tool-use id, so the task it starts can
   * say which model and agent type it runs. Calls made inside an agent are
   * kept too: their tasks are listed as nested ones.
   */
  const agentCalls = new Map<string, Map<string, { model?: string; agentType?: string }>>();

  const rememberAgentCall = (sessionKey: string, block: AnyRecord) => {
    if (block.name !== 'Agent' && block.name !== 'Task') {
      return;
    }
    const input = block.input && typeof block.input === 'object' ? block.input as AnyRecord : {};
    const call: { model?: string; agentType?: string } = {};
    if (typeof input.model === 'string' && input.model.trim()) {
      call.model = input.model.trim();
    }
    if (typeof input.subagent_type === 'string' && input.subagent_type.trim()) {
      call.agentType = input.subagent_type.trim();
    }
    let calls = agentCalls.get(sessionKey);
    if (!calls) {
      calls = new Map();
      agentCalls.set(sessionKey, calls);
    }
    calls.set(block.id, call);
  };

  const remove = (sessionKey: string, taskId: string) => {
    const tasks = sessions.get(sessionKey);
    if (!tasks) {
      return;
    }
    tasks.delete(taskId);
    if (tasks.size === 0) {
      sessions.delete(sessionKey);
    }
  };

  return {
    apply(sessionKey: string, message: AnyRecord | null | undefined) {
      if (message?.type === 'assistant' && message.parent_tool_use_id) {
        const content = message.message?.content;
        for (const block of Array.isArray(content) ? content : []) {
          if (block?.type === 'tool_use' && typeof block.id === 'string') {
            rememberAgentCall(sessionKey, block);
          }
        }
        return;
      }
      if (message?.type === 'assistant' && !message.parent_tool_use_id) {
        const content = message.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === 'tool_use' && typeof block.id === 'string') {
              rememberAgentCall(sessionKey, block);
              let ids = ownToolUseIds.get(sessionKey);
              if (!ids) {
                ids = new Set<string>();
                ownToolUseIds.set(sessionKey, ids);
              }
              ids.add(block.id);
            }
          }
        }
        return;
      }
      if (message?.type !== 'system' || typeof message.task_id !== 'string') {
        return;
      }
      switch (message.subtype) {
        case 'task_started': {
          if (typeof message.tool_use_id !== 'string') {
            return;
          }
          const task: BackgroundTaskSummary = {
            taskId: message.task_id,
            toolUseId: message.tool_use_id,
            taskType: message.task_type,
            description: message.description,
            startedAt: Date.now()
          };
          if (typeof message.workflow_name === 'string') {
            task.workflowName = message.workflow_name;
          }
          const call = agentCalls.get(sessionKey)?.get(message.tool_use_id);
          if (call?.model) {
            task.model = call.model;
          }
          if (call?.agentType) {
            task.agentType = call.agentType;
          }
          if (!ownToolUseIds.get(sessionKey)?.has(message.tool_use_id)) {
            task.nested = true;
          }
          let tasks = sessions.get(sessionKey);
          if (!tasks) {
            tasks = new Map<string, BackgroundTaskSummary>();
            sessions.set(sessionKey, tasks);
          }
          tasks.set(task.taskId, task);
          return;
        }
        case 'task_notification':
          remove(sessionKey, message.task_id);
          return;
        case 'task_updated':
          if (TERMINAL_TASK_STATUSES.has(message.patch?.status)) {
            remove(sessionKey, message.task_id);
          }
          return;
        default:
      }
    },

    hasOutstanding(sessionKey: string) {
      return sessions.has(sessionKey);
    },

    has(sessionKey: string, taskId: string) {
      return Boolean(sessions.get(sessionKey)?.has(taskId));
    },

    outstanding(sessionKey: string): BackgroundTaskSummary[] {
      return Array.from(sessions.get(sessionKey)?.values() ?? []);
    },

    clear(sessionKey: string) {
      sessions.delete(sessionKey);
      ownToolUseIds.delete(sessionKey);
      agentCalls.delete(sessionKey);
    },

    /**
     * Puts back the tasks a session had outstanding under the server that
     * started its process. The events that announced them went to that server.
     */
    restore(sessionKey: string, tasks: BackgroundTaskSummary[]) {
      this.clear(sessionKey);
      if (tasks.length === 0) {
        return;
      }
      const restored = new Map<string, BackgroundTaskSummary>();
      const ids = new Set<string>();
      for (const task of tasks) {
        if (typeof task?.taskId !== 'string' || typeof task.toolUseId !== 'string') {
          continue;
        }
        restored.set(task.taskId, { ...task });
        if (!task.nested) {
          ids.add(task.toolUseId);
        }
      }
      if (restored.size > 0) {
        sessions.set(sessionKey, restored);
        ownToolUseIds.set(sessionKey, ids);
      }
    },

    list() {
      return Array.from(sessions, ([sessionId, tasks]) => ({
        sessionId,
        tasks: Array.from(tasks.values())
      }));
    }
  };
}

/**
 * Builds the SDK user messages for one turn.
 *
 * Always returns SDKUserMessage records rather than a bare string: a string
 * prompt makes the SDK flag the query as single-turn and close stdin the moment
 * the turn's `result` arrives, which kills the CLI's background tasks. Plain
 * text turns carry string content; turns with image attachments carry the
 * prompt text plus one base64 `image` block per attachment (read from the
 * global `~/.cloudcli/assets` folder).
 *
 * @param {string} command - User prompt
 * @param {Array} images - Image descriptors ({ path, name?, mimeType? })
 * @param {Array} files - Non-image attachment descriptors
 * @param {string} cwd - Project working directory attachment paths resolve against
 * @returns {Promise<Array<Object>>} SDKUserMessage records for the turn
 */
async function buildPromptMessages(command: string, images: unknown, files: unknown, cwd: string) {
  const promptWithFiles = appendFilesInputTag(command, files);
  const content = normalizeImageDescriptors(images).length === 0
    ? promptWithFiles
    : await buildClaudeUserContent(promptWithFiles, images, cwd);

  return [{
    type: 'user',
    message: {
      role: 'user',
      content
    },
    parent_tool_use_id: null,
    timestamp: new Date().toISOString()
  }];
}

/**
 * Wraps prompt messages in an async iterable that yields them and then parks.
 *
 * The SDK closes the CLI's stdin as soon as its input iterable is exhausted (and
 * immediately on `result` for string prompts). The CLI reads that EOF as the end
 * of the run and kills anything still going in the background, so the iterable
 * has to stay pending until we actually want the process gone.
 *
 * While it is parked, `push` writes one more message to the same stdin. That is
 * how a message sent during a turn reaches the running CLI (steering) instead of
 * waiting for the run to end. A push after `release` is refused, because the
 * CLI is already on its way out and would never read it.
 *
 * @param {Array<Object>} messages - SDKUserMessage records to send
 * @returns {{ stream: AsyncIterable, release: () => void, push: (message: unknown) => boolean }}
 */
function createHeldPromptStream(messages: unknown[]) {
  // Messages pushed while parked, waiting for the CLI to read them.
  const pending: unknown[] = [];
  let released = false;
  // Wakes the parked generator for a push or the release.
  let wake: (() => void) | null = null;

  const release = () => {
    released = true;
    wake?.();
  };

  const push = (message: unknown) => {
    if (released) {
      return false;
    }
    pending.push(message);
    wake?.();
    return true;
  };

  const stream = (async function* () {
    // The turn's own prompt always goes out, as it did before steering existed.
    for (const message of messages) {
      yield message;
    }
    for (;;) {
      while (pending.length > 0 && !released) {
        yield pending.shift();
      }
      // Keeps stdin open — the CLI stays alive until release() is called.
      if (released) {
        return;
      }
      await new Promise<void>((resolve) => { wake = resolve; });
      wake = null;
    }
  })();

  return { stream, release, push };
}

/**
 * Loads MCP server configurations from ~/.claude.json
 * @param {string} cwd - Current working directory for project-specific configs
 * @returns {Object|null} MCP servers object or null if none found
 */
async function loadMcpConfig(cwd: string | undefined): Promise<AnyRecord | null> {
  try {
    const claudeConfigPath = path.join(os.homedir(), '.claude.json');

    // Check if config file exists
    try {
      await fs.access(claudeConfigPath);
    } catch (error) {
      // File doesn't exist, return null
      // No config file
      return null;
    }

    // Read and parse config file
    let claudeConfig;
    try {
      const configContent = await fs.readFile(claudeConfigPath, 'utf8');
      claudeConfig = JSON.parse(configContent);
    } catch (error) {
      console.error('Failed to parse ~/.claude.json:', (error as Error).message);
      return null;
    }

    // Extract MCP servers (merge global and project-specific)
    let mcpServers: AnyRecord = {};

    // Add global MCP servers
    if (claudeConfig.mcpServers && typeof claudeConfig.mcpServers === 'object') {
      mcpServers = { ...claudeConfig.mcpServers };
      // Global MCP servers loaded
    }

    // Add/override with project-specific MCP servers
    if (claudeConfig.claudeProjects && cwd) {
      const projectConfig = claudeConfig.claudeProjects[cwd];
      if (projectConfig && projectConfig.mcpServers && typeof projectConfig.mcpServers === 'object') {
        mcpServers = { ...mcpServers, ...projectConfig.mcpServers };
        // Project MCP servers merged
      }
    }

    // Return null if no servers found
    if (Object.keys(mcpServers).length === 0) {
      return null;
    }
    return mcpServers;
  } catch (error) {
    console.error('Error loading MCP config:', (error as Error).message);
    return null;
  }
}

// Held processes this server is talking to, by holder id, so startup adoption
// never takes over a process a run here already has.
const ownedHeldProcessIds = new Set<string>();

// What a run needs again when a later server takes its held process over.
const HELD_RUN_OPTION_KEYS = [
  'cwd', 'projectPath', 'effort', 'permissionMode', 'toolsSettings', 'sessionSummary', 'enforcePermissionMode', 'unattended',
] as const;

/** Reads a list of strings stored on the holder, or null when there is none. */
function readStringList(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null;
}

function pickHeldRunOptions(options: AnyRecord, model: unknown): AnyRecord {
  const picked: AnyRecord = {};
  for (const key of HELD_RUN_OPTION_KEYS) {
    if (options[key] !== undefined) {
      picked[key] = options[key];
    }
  }
  if (typeof model === 'string' && model) {
    picked.model = model;
  }
  return picked;
}

function readAdoptedProcess(value: unknown): (HeldProcessSummary & { meta: AnyRecord }) | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const candidate = value as HeldProcessSummary;
  if (typeof candidate.id !== 'string' || !candidate.id) {
    return null;
  }
  return { ...candidate, meta: candidate.meta && typeof candidate.meta === 'object' ? candidate.meta : {} };
}

/**
 * Executes a Claude query using the SDK
 * @param {string} command - User prompt/command
 * @param {Object} options - Query options
 * @param {Object} ws - WebSocket connection
 * @param {Object} context - Provider-scoped model, session, and auth lookups
 * @returns {Promise<void>}
 */
async function queryClaudeSDK(
  command: string,
  options: AnyRecord = {},
  ws: ClaudeRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const { sessionId, sessionSummary } = options;
  // Callers pass the stable app session id; the SDK only understands the
  // provider-native id recorded on the session row.
  const providerSessionId = context.resolveProviderSessionId(sessionId);
  // Provider-native id as the SDK reports it (starts as the resume id, or is
  // captured from the stream for brand-new sessions).
  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  // Process-map key: the app session id when the caller supplied one, else
  // the provider-native id once captured (legacy/direct API callers).
  const sessionKey = () => sessionId || capturedSessionId || null;
  // Short, greppable session tag for the CLI stderr lines below.
  const sessionTag = () => String(sessionKey() || 'unknown').slice(0, 8);
  // Rate-limit state for CLI stderr. Scoped to this run, dies with this run.
  // Assigned once the SDK options are built; the cleanup path needs both.
  let stderrChunker: ReturnType<typeof createCliStderrChunker> | null = null;
  let stderrEmitter: ReturnType<typeof createCliStderrEmitter> | null = null;
  // Wall-clock start of this run, so every run_end can report a duration.
  const runStartedAt = Date.now();
  // Identifies THIS run, not the conversation. `sessionKey` cannot do that job:
  // a superseding run reuses the same key while the older one is still
  // unwinding, so without this the two runs' records interleave under identical
  // session and user fields and cannot be told apart afterwards -- which is the
  // one thing these records exist for.
  const runId = createRequestId();
  // Guarantees exactly one terminal lifecycle record per run: the success path
  // emits run_end before the notification calls, and a throw from one of those
  // would otherwise reach the catch and log a second, contradicting one.
  let runEndLogged = false;
  const logRunEnd = (fields: AnyRecord) => {
    if (runEndLogged) {
      return;
    }
    runEndLogged = true;
    logRunLifecycle('run_end', {
      runId,
      sessionKey: sessionKey(),
      providerSessionId: capturedSessionId || null,
      userId: ws?.userId || null,
      ...fields
    });
  };

  const emitNotification = (event: unknown) => {
    notifyUserIfEnabled({
      userId: ws?.userId || null,
      event
    });
  };

  // Closes the held stdin stream so the CLI can wind down. Replaced once the
  // stream exists; the finally block calls it no matter how the run ends.
  let releasePromptStream: (reason?: InputReleaseReason) => void = () => {};
  // When and why this run closed the CLI's stdin. A CLI with work still going
  // runs on after that, and no later server can write to it.
  let inputReleasedAt: number | null = null;
  let inputReleaseReason: InputReleaseReason | null = null;
  const logInputReleased = (reason: InputReleaseReason) => {
    if (inputReleasedAt !== null) {
      return;
    }
    inputReleasedAt = Date.now();
    inputReleaseReason = reason;
    logRunLifecycle('input_released', {
      runId,
      sessionKey: sessionKey(),
      providerSessionId: capturedSessionId || null,
      userId: ws?.userId || null,
      reason,
    });
  };
  // Writes one more message to the held stdin stream (steering). Replaced
  // once the stream exists; refuses until then and after the release.
  let pushPromptMessage: (message: unknown) => boolean = () => false;
  // Every message steered into this run, by the uuid it was sent with. The CLI
  // echoes a message written to its stdin when it reads it, and only these
  // echoes are shown — the turn's own prompt is already on screen.
  const steeredMessageIds = new Set<string>();
  // The steered messages the CLI has not read yet. While any remain, the
  // turn's `result` does not end the run: the CLI reads them in a follow-up
  // turn of its own.
  const pendingSteerIds = new Set<string>();
  // Messages handed to this process after its turn ended (`afterTurn`), until
  // the CLI reads them, and how many the turn now going has read. Such a turn
  // is no run of its own, so its end is logged from this count.
  const deliveredTurnIds = new Set<string>();
  let deliveredTurnsRead = 0;
  // The uuid this run's own prompt is sent with, until the CLI echoes it. A
  // CLI resumed after its previous process left background shells first runs
  // a turn of its own that reports them as stopped (`num_turns` 0), and that
  // turn's `result` comes before the echo: it does not end this run's turn.
  // Expected for the real CLI; a scripted stream that never echoes the prompt
  // turns it on with such a `result`.
  let promptEchoPending: string | null = null;
  let promptEchoExpected = false;
  // Input written to stdin that the CLI has not read yet.
  const unreadInput = () => pendingSteerIds.size > 0 || (promptEchoPending !== null && promptEchoExpected);
  // Between a main-thread `system/init` and its `result`: the CLI is in a
  // turn, whether this run asked for it or the CLI started it itself.
  let cliTurnInProgress = true;
  // The last time the held work said anything (any `task_*` event). The hard
  // ceiling counts from here, so work that keeps reporting is never cut.
  let lastSignOfLifeAt = 0;
  let steerFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
  let idleReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  // Ends a hold at the hard ceiling even while the work keeps reporting,
  // which resets the silence countdown every time.
  let hardCeilingTimer: ReturnType<typeof setTimeout> | null = null;
  // The client is told the turn is over as soon as `result` lands, even though
  // the process lingers, so the UI never waits out the idle hold.
  let turnCompleteSent = false;
  // Set when a turn starts background work, cleared when the next `result`
  // arrives — only turns with work still outstanding hold their process open.
  let backgroundWorkPending = false;
  // Set when the stream reports a task starting during this turn. Task events
  // are the exact word on what is still running, so when the turn produced
  // any, the tracker decides the hold; `startsBackgroundWork` is the fallback
  // for tools that emit none (Monitor, ScheduleWakeup, CronCreate, TaskCreate)
  // and for an SDK that does not report tasks at all.
  let sawTaskEventThisTurn = false;
  // True while the process is being held open for background work, so a later
  // `result` can be recognised as that work reporting back.
  let heldForBackgroundWork = false;
  // When the current hold began, for the hard ceiling in shouldReleaseOnSilence.
  let holdStartedAt = 0;
  // Set once a turn publishes a budget read from an assistant message, so the
  // turn-ending `result` is only mined for usage when nothing better arrived.
  let assistantBudgetSent = false;
  // The window the SDK reported for this session's model (a resumed session
  // starts from the one its last run reported), the model the main thread's
  // assistant rows name, and the budget last published — re-sent with the
  // right total when the turn's `result` is the first to state the window.
  let reportedContextWindow: number | null = getReportedClaudeContextWindow(providerSessionId) ?? null;
  let mainThreadModel: string | null = null;
  let lastSentTokenBudget: TokenBudget | null = null;

  // A process an earlier server started and the holder kept running. This run
  // takes it over instead of starting a turn: no prompt is sent, and the turn
  // and task state come from what the earlier server stored on the holder.
  const adopting = readAdoptedProcess(options.adoptHeldProcess);
  // The holder-backed process, when the CLI runs in the holder.
  const held: { process: HeldProcess | null; lastState: string } = { process: null, lastState: '' };
  if (adopting) {
    // Owned from here, before the awaits below: a turn sent meanwhile must not
    // take this process for one that no server took over.
    ownedHeldProcessIds.add(adopting.id);
    turnCompleteSent = adopting.meta.turnActive !== true;
    sessionCreatedSent = true;
    if (typeof adopting.meta.providerSessionId === 'string' && adopting.meta.providerSessionId) {
      capturedSessionId = adopting.meta.providerSessionId;
    }
    // Restored together: the second decides whether the first counts.
    backgroundWorkPending = adopting.meta.backgroundWorkPending === true;
    sawTaskEventThisTurn = adopting.meta.sawTaskEventThisTurn === true;
    // Steered messages the CLI had not read yet: it still has them queued.
    for (const id of readStringList(adopting.meta.pendingSteerIds) ?? []) {
      pendingSteerIds.add(id);
      steeredMessageIds.add(id);
    }
    for (const id of readStringList(adopting.meta.deliveredTurnIds) ?? []) {
      deliveredTurnIds.add(id);
    }
    if (typeof adopting.meta.promptEchoPending === 'string' && adopting.meta.promptEchoPending) {
      promptEchoPending = adopting.meta.promptEchoPending;
      promptEchoExpected = true;
    }
    cliTurnInProgress = adopting.meta.turnActive === true;
  }

  // When the run began waiting for the follow-up turn of unread steered
  // messages (see awaitSteerFollowUp), or null when it is not waiting.
  let steerFollowUpSince: number | null = null;

  // Stores what the next server needs to take this process over. Sent only
  // when it changed.
  const publishHeldState = () => {
    if (!held.process) {
      return;
    }
    const key = sessionKey();
    const state = {
      providerSessionId: capturedSessionId || null,
      turnActive: !turnCompleteSent,
      heldSince: heldForBackgroundWork ? holdStartedAt : null,
      tasks: key ? backgroundWork.outstanding(key) : [],
      backgroundWorkPending,
      sawTaskEventThisTurn,
      pendingSteerIds: Array.from(pendingSteerIds),
      deliveredTurnIds: Array.from(deliveredTurnIds),
      promptEchoPending: promptEchoExpected ? promptEchoPending : null,
      lastSignOfLifeAt: heldForBackgroundWork ? lastSignOfLifeAt : null,
      steerFollowUpSince,
      // Grows when a prompt is answered with "always allow".
      allowedTools: resolvedSdkOptions?.allowedTools ?? null,
      disallowedTools: resolvedSdkOptions?.disallowedTools ?? null,
    };
    const serialized = JSON.stringify(state);
    if (serialized !== held.lastState) {
      held.lastState = serialized;
      held.process.updateMeta(state);
    }
  };

  // A new turn supersedes any earlier one still holding this session's process
  // open, so held runs cannot stack up across a conversation.
  if (sessionKey() && !adopting) {
    releaseHeldSession(sessionKey()!);
  }

  // Closes the held stdin, going through the activeSessions entry so
  // `inputReleased` is set accurately for `askSideQuestion`'s own check —
  // unless a native side question (`askSideQuestion` below) is still
  // waiting on this same query. The SDK drops a write made after release
  // instead of erroring, so releasing under a pending question would have
  // the CLI cancel it ("Side question cancelled") instead of answering it.
  // `askSideQuestion`'s `finally` calls this again once the count drops back
  // to zero, picking the deferred release back up.
  //
  // The map entry under this session's key may belong to a newer run that
  // superseded this one (a turn started while this one was still held) — in
  // that case `addSession` already released this run's stdin directly via
  // its own closure when it superseded it, and the entry's pending count and
  // `releaseInput` belong to the new run, not this one. Only read or write
  // the entry when it is still this run's own (`entry.instance ===
  // queryInstance`); otherwise fall back to this run's own closer so a late
  // call here cannot touch the run that replaced it.
  //
  // `isIdleCeiling` is true only when this call is the idle timer itself
  // firing. A normal call (turn end, background work settling) still defers
  // under a pending native side question and arms the ceiling as a backstop;
  // the ceiling's own call must not defer again on top of itself — a side
  // question the CLI never answers would otherwise hold the process (and its
  // MCP servers) forever, so the ceiling forces the release through instead.
  const maybeReleasePromptStream = (
    isIdleCeiling = false,
    reason: InputReleaseReason = isIdleCeiling ? 'idle' : 'turn_end',
  ) => {
    // A message written to stdin that the CLI has not echoed yet is lost when
    // stdin closes under it. The turn that reads it ends with a `result`,
    // which comes back here; the idle ceiling still forces the release.
    if (unreadInput() && !isIdleCeiling) {
      scheduleRelease();
      return;
    }
    const found = sessionKey() ? getSession(sessionKey()!) : undefined;
    const entry = found && found.instance === queryInstance ? found : null;
    if (entry && entry.pendingNativeSideQuestions > 0 && !isIdleCeiling) {
      entry.releaseDeferred = true;
      // Re-arm (rather than drop) the same idle ceiling that governs every
      // other hold, so an unanswered question is rechecked instead of being
      // left to wait on `askSideQuestion`'s own resolution alone.
      scheduleRelease();
      return;
    }
    if (entry) {
      entry.releaseDeferred = false;
      if (entry.releaseInput) {
        entry.releaseInput(reason);
      } else {
        releasePromptStream(reason);
      }
    } else {
      releasePromptStream(reason);
    }
  };

  // Lets go of a process held for work that stopped reporting: stops that
  // work first, while stdin is still open, then closes stdin, then kills the
  // CLI if it does not exit. Closing stdin alone leaves a CLI with work going
  // running on, where no server can write to it or take it over.
  const endHeldProcess = (reason: InputReleaseReason) => {
    const key = sessionKey();
    if (key && queryInstance && getSession(key)?.instance === queryInstance) {
      stopOutstandingTasks(key, queryInstance);
    }
    heldForBackgroundWork = false;
    maybeReleasePromptStream(true, reason);
    closeIfStillRunning(queryInstance, SUPERSEDED_PROCESS_GRACE_MS);
  };

  // Arms (or re-arms) the idle countdown that eventually closes stdin.
  const scheduleRelease = () => {
    if (idleReleaseTimer) {
      clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
    }
    idleReleaseTimer = setTimeout(() => {
      idleReleaseTimer = null;
      const outstanding = Boolean(sessionKey()) && backgroundWork.hasOutstanding(sessionKey());
      if (!shouldReleaseOnSilence({
        outstanding,
        heldSinceMs: lastSignOfLifeAt || holdStartedAt,
        nowMs: Date.now(),
        hardCeilingMs: CLI_BG_HARD_CEILING_MS,
      })) {
        scheduleRelease();
        return;
      }
      if (outstanding) {
        endHeldProcess('hard_ceiling');
        return;
      }
      maybeReleasePromptStream(true, 'idle');
      closeIfStillRunning(queryInstance, SUPERSEDED_PROCESS_GRACE_MS);
    }, BG_WAIT_CEILING_MS);
    // Never let the hold keep the server process alive on its own.
    idleReleaseTimer?.unref?.();
  };

  // Ends a hold once the held work has said nothing (no `task_*` event) for
  // the hard ceiling, counted from `startedAt`, the last sign of life. Each
  // new sign of life arms it again, so work that keeps reporting is never
  // cut; other messages only reset the silence timer.
  const armHardCeiling = (startedAt: number) => {
    if (hardCeilingTimer) {
      clearTimeout(hardCeilingTimer);
      hardCeilingTimer = null;
    }
    if (CLI_BG_HARD_CEILING_MS <= 0) {
      return;
    }
    hardCeilingTimer = setTimeout(() => {
      hardCeilingTimer = null;
      if (heldForBackgroundWork && lastSignOfLifeAt === startedAt) {
        endHeldProcess('hard_ceiling');
      }
    }, Math.max(0, startedAt + CLI_BG_HARD_CEILING_MS - Date.now()));
    hardCeilingTimer.unref?.();
  };

  // Hoisted above the try so the catch's cleanup can tell whether this run
  // still owns the activeSessions entry (or was superseded by a newer run).
  let queryInstance: ClaudeQuery | null = null;
  // Hoisted so the catch path can still report what was resolved when setup
  // failed part-way through.
  let resolvedSdkOptions: AnyRecord | null = null;
  // Guarantees a run_start for every run_end. The record is emitted where its
  // payload is complete -- but everything above that point can throw, and a
  // run_end without a matching run_start reads like a run that started before
  // the log did. That is exactly the confusion this logging exists to remove.
  let runStartLogged = false;
  const logRunStart = () => {
    if (runStartLogged) {
      return;
    }
    runStartLogged = true;
    logRunLifecycle('run_start', {
      runId,
      sessionKey: sessionKey(),
      providerSessionId: providerSessionId || null,
      // A run either resumes a known provider session or creates a new one.
      resumed: Boolean(providerSessionId),
      // Took over a process the holder kept through a server restart.
      adopted: Boolean(adopting),
      userId: ws?.userId || null,
      model: resolvedSdkOptions?.model || null,
      permissionMode: resolvedSdkOptions?.permissionMode || null
    });
  };

  // Delivers a message into this run while its turn is going. Priority `next`
  // makes the CLI read it at the next tool-call boundary, without stopping the
  // turn; a turn that ends before one runs it as a follow-up turn instead.
  // Refused once the turn has been reported complete: the client then sends
  // it as an ordinary new turn.
  //
  // With `afterTurn` the rule is reversed. The turn has been reported complete
  // and the process is only held open for background work; the CLI runs the
  // message as a turn of its own there, at once when it is idle and after the
  // turn it started itself (a task reporting back) otherwise. Nothing is
  // stopped, which a new run for the session would do.
  const steerIntoTurn: SteerInput = async ({ command: steerCommand, images, files, messageId, afterTurn }) => {
    const wrongPhase = () => turnCompleteSent !== Boolean(afterTurn);
    if (wrongPhase()) {
      return false;
    }
    const [steerMessage] = await buildPromptMessages(steerCommand, images, files, options.cwd);
    // Reading attachments takes a moment; the turn may have ended meanwhile.
    if (wrongPhase() || !steerMessage) {
      return false;
    }
    pendingSteerIds.add(messageId);
    steeredMessageIds.add(messageId);
    const pushed = pushPromptMessage({ ...steerMessage, priority: 'next', uuid: messageId });
    if (!pushed) {
      pendingSteerIds.delete(messageId);
      steeredMessageIds.delete(messageId);
    } else if (afterTurn) {
      deliveredTurnIds.add(messageId);
    }
    if (pushed) {
      publishHeldState();
    }
    return pushed;
  };

  try {
    const resolvedModel = await context.resolveResumeModel(sessionId, options.model);
    let effortModels: ProviderModelsDefinition = CLAUDE_PREDEFINED_MODELS;
    try {
      effortModels = await context.getProviderModels();
    } catch (error) {
      console.warn('[Claude SDK] Unable to load provider models for effort validation:', error);
    }

    const sdkOptions = mapCliOptionsToSDK({
      ...options,
      providerSessionId,
      model: resolvedModel || options.model,
      effortModels,
    });
    resolvedSdkOptions = sdkOptions;
    if (adopting) {
      // Includes what the earlier server added for "always allow" answers.
      sdkOptions.allowedTools = readStringList(adopting.meta.allowedTools) ?? sdkOptions.allowedTools;
      sdkOptions.disallowedTools = readStringList(adopting.meta.disallowedTools) ?? sdkOptions.disallowedTools;
    }

    const mcpServers = await loadMcpConfig(options.cwd);
    if (mcpServers) {
      sdkOptions.mcpServers = mcpServers;
    }

    // With the holder on, the CLI is started by it, so it outlives this server.
    // A holder that does not answer leaves the run on an ordinary child process.
    const holderSocket = readHolderSocketPath();
    if (adopting && !holderSocket) {
      throw new Error('CLOUDCLI_HOLDER_SOCKET is not set; cannot take over a held Claude process.');
    }
    let spawnThroughHolder = Boolean(adopting);
    if (!adopting && holderSocket && sessionKey()) {
      try {
        const { processes } = await listHeldProcesses(holderSocket);
        spawnThroughHolder = true;
        // A process an earlier server left for this chat that no server took
        // over. This turn replaces it, as it would a process held here, so the
        // chat never has two CLIs writing its transcript.
        for (const stale of processes) {
          if (stale.meta?.appSessionId === sessionKey() && !stale.exited && !stale.attached
            && !ownedHeldProcessIds.has(stale.id)) {
            console.warn(`[Claude SDK] Ending held process ${stale.id} that no server took over for session ${sessionKey()}`);
            await killHeldProcess(holderSocket, stale.id).catch((error) => {
              console.warn('[Claude SDK] Could not end the held process:', errorMessage(error));
            });
          }
        }
      } catch (error) {
        console.warn('[Claude SDK] Process holder unavailable; starting the CLI as a child of this server:', errorMessage(error));
      }
    }

    // Makes the CLI echo each message it reads from stdin, at the moment it
    // reads it. For a steered message that echo is the only word on when — and
    // whether — Claude actually took it in; the run loop below drops every
    // other echo, so nothing else changes on screen.
    sdkOptions.extraArgs = { ...(sdkOptions.extraArgs || {}), 'replay-user-messages': null };

    // Every turn uses streaming input so stdin stays open past the turn's
    // `result`. The message list is reusable, but each query attempt needs its
    // own stream because an async generator cannot be replayed once consumed.
    const promptMessages = adopting ? [] : await buildPromptMessages(command, options.images, options.files, options.cwd);
    if (promptMessages.length > 0) {
      promptEchoPending = crypto.randomUUID();
      (promptMessages[promptMessages.length - 1] as AnyRecord).uuid = promptEchoPending;
      // The real CLI echoes every message it reads (`replay-user-messages`).
      promptEchoExpected = !context.createQuery;
    }

    // Forward the CLI child's stderr into the service log; see the limits
    // documented at CLI_STDERR_MAX_LINE_CHARS above.
    // Per-run PEM state; see createCliStderrFormatter.
    const formatStderrLine = createCliStderrFormatter(sessionTag);

    // One place where a finished line is emitted, used by both the streaming
    // path and the flush during cleanup. Two code paths for the same job are
    // how a redaction rule ends up applied in one of them and not the other.
    stderrEmitter = createCliStderrEmitter({
      format: formatStderrLine,
      sink: (text: string) => console.error(text),
      throttleNotice: (dropped: number) => console.error(
        `[claude-cli-stderr] ${sessionTag()} [throttled ${dropped}]`,
      ),
    });

    // The ceiling kill is otherwise silent in the chat: the tasks vanish and
    // nothing reports. Say so where the user is looking.
    const onStderrLine = (line: string) => {
      const terminated = CLI_BG_TERMINATED_PATTERN.exec(line);
      if (terminated) {
        const minutes = Math.round(Number(terminated[1]) / 60);
        ws.send(createNormalizedMessage({
          kind: 'error',
          content: `Background work was stopped by the Claude CLI after ${minutes} min (its wait limit). Anything it had not reported yet is lost.`,
          sessionId: capturedSessionId || sessionId || null,
          provider: 'claude',
        }));
        if (sessionKey()) {
          backgroundWork.clear(sessionKey()!);
        }
      }
      stderrEmitter?.push(line);
    };

    stderrChunker = createCliStderrChunker(
      onStderrLine,
      undefined,
      (discardedChars: number) => console.error(
        `[claude-cli-stderr] ${sessionTag()} [oversized line: discarded ${discardedChars} chars without a newline]`,
      ),
    );
    sdkOptions.stderr = (data: unknown) => stderrChunker?.push(data);

    if (spawnThroughHolder && holderSocket) {
      const processId = adopting?.id ?? crypto.randomUUID();
      sdkOptions.spawnClaudeCodeProcess = (spawnOptions: SpawnOptions) => {
        held.process = createHeldProcess(
          holderSocket,
          adopting
            ? { op: 'attach', id: processId }
            : {
              op: 'spawn',
              id: processId,
              spawn: spawnOptions,
              meta: {
                provider: 'claude',
                appSessionId: sessionKey(),
                userId: ws?.userId ?? null,
                runId,
                options: pickHeldRunOptions(options, sdkOptions.model),
                providerSessionId: capturedSessionId || null,
                turnActive: true,
                heldSince: null,
                tasks: [],
              },
            },
          {
            // The SDK reads stderr only from a process it spawned itself.
            onStderr: (data) => stderrChunker?.push(data),
            openElicitations: adopting ? readStringList(adopting.meta.openElicitations) ?? [] : [],
          },
        );
        ownedHeldProcessIds.add(processId);
        held.lastState = '';
        return held.process;
      };
    }

    sdkOptions.hooks = {
      Notification: [{
        matcher: '',
        hooks: [async (input: AnyRecord) => {
          const message = typeof input?.message === 'string' ? input.message : 'Claude requires your attention.';
          // Notifications are app-facing, so they carry the app session id.
          emitNotification(notificationEvent({
            provider: 'claude',
            sessionId: sessionId || capturedSessionId || null,
            kind: 'action_required',
            code: 'agent.notification',
            meta: { message, sessionName: sessionSummary },
            severity: 'warning',
            requiresUserAction: true,
            dedupeKey: `claude:hook:notification:${sessionId || capturedSessionId || 'none'}:${message}`
          }));
          return {};
        }]
      }]
    };

    // Interactive tools (AskUserQuestion, ExitPlanMode) always wait for the user;
    // everything else waits for the configured timeout, where 0 also means forever.
    const toolApprovalTimeoutMs = resolveToolApprovalTimeoutMs(process.env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS);

    // An MCP server asking the person for input mid-call ("elicitation"). The
    // CLI declares form and URL elicitation support to every server, and without
    // this callback the SDK answers each request with `decline` itself — the
    // server is told a person refused when nobody was shown anything. The
    // request takes the permission round trip so it reaches every attached tab,
    // survives a refresh and raises a notification. There is no timeout here:
    // the server keeps its own, and an abort arrives through the signal.
    // An unattended run (commit-message generation, and an agent-API run unless
    // its caller passed `unattended: false`) has nobody to show the form to, so
    // it leaves the callback unset: the SDK then declines at once, rather than
    // the run waiting on an answer that cannot come.
    if (!options.unattended) {
      sdkOptions.onElicitation = async (request: ElicitationRequest, elicitationOptions: { signal: AbortSignal }) => {
        const requestId = createRequestId();
        const input = {
          serverName: request.serverName,
          message: request.message,
          mode: request.mode ?? 'form',
          requestedSchema: request.requestedSchema,
          url: request.url,
          elicitationId: request.elicitationId,
          title: request.title,
          displayName: request.displayName,
          description: request.description,
        };
        const serverLabel = request.displayName || request.serverName;
        ws.send(createNormalizedMessage({ kind: 'permission_request', requestId, toolName: MCP_ELICITATION_TOOL_NAME, input, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        emitNotification(notificationEvent({
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          kind: 'action_required',
          code: 'agent.notification',
          meta: { message: `${serverLabel} asks: ${request.message}`, sessionName: sessionSummary },
          severity: 'warning',
          requiresUserAction: true,
          dedupeKey: `claude:elicitation:${sessionId || capturedSessionId || 'none'}:${requestId}`
        }));

        const decision = await waitForToolApproval(requestId, {
          timeoutMs: 0,
          signal: elicitationOptions?.signal,
          metadata: {
            _sessionId: sessionId || capturedSessionId || null,
            _toolName: MCP_ELICITATION_TOOL_NAME,
            _input: input,
            _receivedAt: new Date(),
          },
          onCancel: (reason: string) => {
            ws.send(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
          }
        });
        if (decision && !decision.cancelled) {
          // Same as canUseTool: retract the answered prompt on every attached tab.
          ws.send(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
        return toElicitationResult(decision, request.mode);
      };
    }

    // Caveat: in 'auto' and 'bypassPermissions' modes the SDK resolves approval
    // at the permission-mode step and skips this callback, so interactive tools
    // (AskUserQuestion, ExitPlanMode) won't reach the UI — the classifier/bypass
    // auto-approves them and the model acts on a generated answer. Move these
    // tools to a PreToolUse hook (runs before the mode check) if we need them
    // to work in those modes.
    sdkOptions.canUseTool = async (toolName: string, input: unknown, context?: { signal?: AbortSignal }) => {
      const requiresInteraction = TOOLS_REQUIRING_INTERACTION.has(toolName);

      if (!requiresInteraction) {
        if (sdkOptions.permissionMode === 'bypassPermissions') {
          return { behavior: 'allow', updatedInput: input };
        }

        const isDisallowed = (sdkOptions.disallowedTools || []).some((entry: string) =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isDisallowed) {
          return { behavior: 'deny', message: 'Tool disallowed by settings' };
        }

        const isAllowed = (sdkOptions.allowedTools || []).some((entry: string) =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isAllowed) {
          return { behavior: 'allow', updatedInput: input };
        }
      }

      const requestId = createRequestId();
      ws.send(createNormalizedMessage({ kind: 'permission_request', requestId, toolName, input, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      emitNotification(notificationEvent({
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        kind: 'action_required',
        code: 'permission.required',
        meta: { toolName, sessionName: sessionSummary },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `claude:permission:${sessionId || capturedSessionId || 'none'}:${requestId}`
      }));

      const decision = await waitForToolApproval(requestId, {
        timeoutMs: requiresInteraction ? 0 : toolApprovalTimeoutMs,
        signal: context?.signal,
        metadata: {
          // Keyed by the app session id so `chat.subscribe` can look pending
          // approvals up directly; provider id only for legacy callers.
          _sessionId: sessionId || capturedSessionId || null,
          _toolName: toolName,
          _input: input,
          _receivedAt: new Date(),
        },
        onCancel: (reason: string) => {
          ws.send(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
      });
      if (!decision) {
        return { behavior: 'deny', message: 'Permission request timed out' };
      }

      if (decision.cancelled) {
        return { behavior: 'deny', message: 'Permission request cancelled' };
      }

      // A client answered. Announce it on the run stream so the replay buffer
      // and every other attached tab drop the prompt — resolving happens over
      // the inbound socket only, so without this a mid-run page refresh
      // replays the `permission_request` with nothing to retract it and the
      // already-answered prompt resurrects.
      ws.send(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));

      if (decision.allow) {
        if (decision.rememberEntry && typeof decision.rememberEntry === 'string') {
          if (!sdkOptions.allowedTools.includes(decision.rememberEntry)) {
            sdkOptions.allowedTools.push(decision.rememberEntry);
          }
          if (Array.isArray(sdkOptions.disallowedTools)) {
            sdkOptions.disallowedTools = sdkOptions.disallowedTools.filter((entry: string) => entry !== decision.rememberEntry);
          }
          publishHeldState();
        }
        return { behavior: 'allow', updatedInput: decision.updatedInput ?? input };
      }

      return { behavior: 'deny', message: decision.message ?? 'User denied tool use' };
    };

    // The SDK's own `query`, unless the caller supplies one (tests script the
    // stream to drive the hold logic below without a CLI process).
    const createQuery = context.createQuery ?? query;
    let heldPrompt = createHeldPromptStream(promptMessages);
    const releaseHeldPrompt = (reason: InputReleaseReason = 'run_end') => {
      logInputReleased(reason);
      heldPrompt.release();
    };
    releasePromptStream = releaseHeldPrompt;
    pushPromptMessage = heldPrompt.push;
    try {
      queryInstance = createQuery({
        prompt: heldPrompt.stream as AsyncIterable<SDKUserMessage>,
        options: sdkOptions
      });
    } catch (hookError) {
      // Older/newer SDK versions may not accept hook shapes yet.
      // Keep notification behavior operational via runtime events even if hook registration fails.
      console.warn('Failed to initialize Claude query with hooks, retrying without hooks:', (hookError as Error)?.message || hookError);
      delete sdkOptions.hooks;
      // Discard the abandoned stream and build a fresh one for the retry.
      heldPrompt.release();
      heldPrompt = createHeldPromptStream(promptMessages);
      pushPromptMessage = heldPrompt.push;
      queryInstance = createQuery({
        prompt: heldPrompt.stream as AsyncIterable<SDKUserMessage>,
        options: sdkOptions
      });
    }

    // Track the query instance for abort capability
    if (sessionKey()) {
      addSession(sessionKey()!, queryInstance, ws, releasePromptStream, steerIntoTurn);
    }

    if (adopting && sessionKey()) {
      // The run started when its process did: the history reader shows an
      // agent launched before this time as one that can no longer report.
      const entry = getSession(sessionKey()!);
      if (entry && typeof adopting.startedAt === 'number' && adopting.startedAt > 0) {
        entry.startTime = adopting.startedAt;
      }
      backgroundWork.restore(sessionKey()!, Array.isArray(adopting.meta.tasks) ? adopting.meta.tasks : []);
      if (adopting.stdinEnded) {
        // The earlier server had closed its stdin, but the CLI still runs its
        // work and turns of its own. Nothing can be written to it any more;
        // the run shows its output and ends when it exits. Through the entry,
        // so steering, delivery and Stop know.
        (entry?.releaseInput ?? releasePromptStream)('adopted_released');
      } else if (turnCompleteSent) {
        // The turn had ended; the process was held for its background work.
        heldForBackgroundWork = true;
        holdStartedAt = typeof adopting.meta.heldSince === 'number' ? adopting.meta.heldSince : Date.now();
        lastSignOfLifeAt = typeof adopting.meta.lastSignOfLifeAt === 'number' ? adopting.meta.lastSignOfLifeAt : holdStartedAt;
        armHardCeiling(lastSignOfLifeAt);
        scheduleRelease();
      }
    }

    // Settles a turn whose `result` has arrived: tells the client the turn is
    // over, then holds the process for background work or lets it go.
    const settleTurnResult = () => {
      // A newer run took this session over: the client state and the
      // background-work tracking are that run's, and its stdin is already closed.
      if (queryInstance && supersededInstances.has(queryInstance)) {
        return;
      }
      // The turn is done as far as the client is concerned.
      const abortPending = queryInstance ? abortedInstances.has(queryInstance) : false;
      const stillOutstanding = backgroundWork.hasOutstanding(sessionKey()!);
      if (!turnCompleteSent && !abortPending) {
        turnCompleteSent = true;
        ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 0 }));
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'completed'
        });
      } else if (heldForBackgroundWork && !abortPending && !stillOutstanding) {
        // A result after the turn already reported complete means the work we
        // held the process open for has finished and pushed a follow-up turn
        // — the last of it, when nothing else is still running.
        notifyBackgroundWorkCompleted({
          userId: ws?.userId || null,
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary
        });
      }
      // Work started during this turn, or work from an earlier turn that
      // has not settled yet (a follow-up turn reports one task in while
      // another is still going), is still running. Hold the process open
      // so it can finish and report back in a follow-up turn; the ceiling
      // is only a backstop for work that never reports.
      //
      // The release when the last task settles is this same branch on the
      // follow-up turn the CLI pushes for it, not the settling event
      // itself: closing stdin at that moment would cut the turn that
      // relays the task's result.
      //
      // When the turn reported its tasks, the tracker is the whole truth: an
      // Agent call without `run_in_background` is scored as background by
      // `startsBackgroundWork`, but the CLI runs it in the foreground and
      // it has settled before this `result` — holding for it kept a process
      // alive for the full ceiling with nothing outstanding.
      const holdForTurn = sawTaskEventThisTurn ? stillOutstanding : backgroundWorkPending || stillOutstanding;
      backgroundWorkPending = false;
      sawTaskEventThisTurn = false;
      if (holdForTurn) {
        if (!heldForBackgroundWork) {
          holdStartedAt = Date.now();
          lastSignOfLifeAt = holdStartedAt;
          armHardCeiling(lastSignOfLifeAt);
        }
        heldForBackgroundWork = true;
        scheduleRelease();
      } else {
        // Either nothing was backgrounded, or the background work just
        // reported in — let the CLI exit now, as it always has (unless a
        // native side question is still in flight; see
        // `maybeReleasePromptStream`).
        heldForBackgroundWork = false;
        maybeReleasePromptStream();
      }
      publishHeldState();
    };

    // A turn that ended with steered messages still unread waits for the
    // follow-up turn the CLI starts for them. It starts at once (its `init`
    // arrives within milliseconds); the grace timer only covers a CLI that
    // drops them instead, so the run cannot sit "processing" until the idle
    // ceiling with nothing coming.
    const awaitSteerFollowUp = (since = Date.now()) => {
      if (steerFollowUpTimer) {
        clearTimeout(steerFollowUpTimer);
      }
      steerFollowUpSince = since;
      steerFollowUpTimer = setTimeout(() => {
        steerFollowUpTimer = null;
        steerFollowUpSince = null;
        console.warn(`[Claude SDK] Unread input never started a follow-up turn for session ${sessionKey()}; ending the run.`);
        pendingSteerIds.clear();
        promptEchoPending = null;
        settleTurnResult();
      }, Math.max(0, since + STEER_FOLLOW_UP_GRACE_MS - Date.now()));
      steerFollowUpTimer.unref?.();
    };

    // The earlier server was waiting for that follow-up turn; wait out the rest.
    if (adopting && typeof adopting.meta.steerFollowUpSince === 'number' && unreadInput()) {
      awaitSteerFollowUp(adopting.meta.steerFollowUpSince);
    }

    // Process streaming messages
    logRunStart();
    for await (const rawMessage of queryInstance) {
      const message = rawMessage as AnyRecord;
      // A process that was stopped, or that a newer run replaced, can still
      // send messages. The session, its provider id mapping, its task state
      // and the client's view belong to the run that holds the session now,
      // so the rest of this stream is read and dropped.
      const holder = sessionKey() ? getSession(sessionKey()!) : undefined;
      const lostSession = holder
        ? holder.instance !== queryInstance
        : abortedInstances.has(queryInstance) || supersededInstances.has(queryInstance);
      if (lostSession) {
        continue;
      }
      // Capture session ID from first message
      if (message.session_id && !capturedSessionId) {

        capturedSessionId = message.session_id;
        // Registers a run that had no session key until now. A process that
        // was stopped or replaced before its first message must not take the
        // session back from the run that has it.
        const holder = getSession(sessionKey()!);
        const stoppedOrReplaced = abortedInstances.has(queryInstance) || supersededInstances.has(queryInstance);
        if (holder ? holder.instance === queryInstance : !stoppedOrReplaced) {
          addSession(sessionKey()!, queryInstance, ws, releasePromptStream, steerIntoTurn);
        }

        // Set session ID on writer
        if (ws.setSessionId && typeof ws.setSessionId === 'function') {
          ws.setSessionId(capturedSessionId!);
        }

        // Send session-created event only once for sessions with nothing to resume
        if (!providerSessionId && !sessionCreatedSent) {
          sessionCreatedSent = true;
          logRunLifecycle('session_created', {
            runId,
            sessionKey: sessionKey(),
            providerSessionId: capturedSessionId,
            userId: ws?.userId || null
          });
          ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'claude' }));
        }
      } else {
        // session_id already captured
      }

      if (message.type === 'system' && message.subtype === 'init' && !message.parent_tool_use_id) {
        cliTurnInProgress = true;
        if (inputReleasedAt !== null) {
          console.warn(`[Claude SDK] Released CLI process started a turn of its own for session ${sessionKey()}`
            + ` (stdin closed ${Math.round((Date.now() - inputReleasedAt) / 1000)} s ago: ${inputReleaseReason});`
            + ' nothing can be written to it, and only a server that takes over released processes keeps it at a restart.');
        }
      }

      // The follow-up turn for unread steered messages has started; its own
      // `result` ends the run.
      if (steerFollowUpTimer && message.type === 'system' && message.subtype === 'init') {
        clearTimeout(steerFollowUpTimer);
        steerFollowUpTimer = null;
        steerFollowUpSince = null;
      }

      // The CLI's echo of a message it read from stdin (see `extraArgs`).
      if (message.type === 'user' && message.isReplay === true) {
        const echoedId = typeof message.uuid === 'string' ? message.uuid : '';
        pendingSteerIds.delete(echoedId);
        if (echoedId && echoedId === promptEchoPending) {
          promptEchoPending = null;
          if (steerFollowUpTimer && !unreadInput()) {
            clearTimeout(steerFollowUpTimer);
            steerFollowUpTimer = null;
            steerFollowUpSince = null;
          }
        }
        if (deliveredTurnIds.delete(echoedId)) {
          deliveredTurnsRead += 1;
        }
        if (steeredMessageIds.has(echoedId)) {
          if (steerFollowUpTimer && pendingSteerIds.size === 0) {
            clearTimeout(steerFollowUpTimer);
            steerFollowUpTimer = null;
            steerFollowUpSince = null;
          }
          // Shown now, where Claude read it, on every tab watching the run.
          for (const steered of context.normalizeMessage(transformMessage(message), capturedSessionId || sessionId || null)) {
            // A message read mid-turn is stored as an attachment of the turn,
            // not a user row of its own, so it is no anchor for editing.
            delete steered.transcriptAnchorId;
            ws.send(steered);
          }
        }
        // The CLI has read it: a takeover from here must not wait for it.
        publishHeldState();
        continue;
      }

      // Transform and normalize message via adapter
      const transformedMessage = transformMessage(message);
      const sid = capturedSessionId || sessionId || null;

      // Use adapter to normalize SDK events into NormalizedMessage[]
      const normalized = context.normalizeMessage(transformedMessage, sid);
      for (const msg of normalized) {
        // Preserve parentToolUseId from SDK wrapper for subagent tool grouping
        if (transformedMessage.parentToolUseId && !msg.parentToolUseId) {
          msg.parentToolUseId = transformedMessage.parentToolUseId;
        }
        if (isSubagentPromptEcho(msg)) {
          continue;
        }
        ws.send(msg);
      }

      if (
        message.type === 'assistant'
        && !message.parent_tool_use_id
        && typeof message.message?.model === 'string'
        && message.message.model !== '<synthetic>'
      ) {
        mainThreadModel = message.message.model;
      }

      // Only a turn's `result` states the window of the model that served it.
      const turnContextWindow = readReportedContextWindow(message, mainThreadModel);
      const contextWindowChanged = Boolean(turnContextWindow) && turnContextWindow !== reportedContextWindow;
      if (turnContextWindow) {
        reportedContextWindow = turnContextWindow;
        rememberClaudeContextWindow(message.session_id || capturedSessionId, turnContextWindow);
        if (contextWindowChanged && sessionKey()) {
          // A history page cached before this turn ended carries the old total.
          sessionHistoryCache.invalidate(sessionKey());
        }
      }

      // Extract and send token budget updates from assistant usage payloads,
      // falling back to the turn's cumulative bill only for SDK builds that
      // report no per-assistant usage at all.
      let tokenBudgetData = extractTokenBudget(message, reportedContextWindow)
        || (assistantBudgetSent ? null : extractCumulativeTokenBudget(message, reportedContextWindow));
      if (
        !tokenBudgetData
        && turnContextWindow
        && lastSentTokenBudget
        && lastSentTokenBudget.total !== turnContextWindow
      ) {
        // The reading stands; only the window it is measured against was wrong.
        tokenBudgetData = { ...(lastSentTokenBudget as TokenBudget), total: turnContextWindow };
      }
      if (tokenBudgetData) {
        if (message.type === 'assistant') {
          assistantBudgetSent = true;
        }
        lastSentTokenBudget = tokenBudgetData;
        ws.send(createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget: tokenBudgetData, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      }

      if (startsBackgroundWork(message)) {
        backgroundWorkPending = true;
      }
      if (message.type === 'system' && message.subtype === 'task_started') {
        sawTaskEventThisTurn = true;
      }
      if (message.type === 'system' && typeof message.subtype === 'string' && message.subtype.startsWith('task_')) {
        lastSignOfLifeAt = Date.now();
        if (heldForBackgroundWork) {
          armHardCeiling(lastSignOfLifeAt);
        }
      }
      // The tracker is keyed by session. A process that was stopped, or that a
      // newer run replaced, can still report a task, and that task must not
      // hold the run that has the session now.
      if (getSession(sessionKey()!)?.instance === queryInstance) {
        backgroundWork.apply(sessionKey()!, message);
      }

      // A task this server stopped (Stop) gets no follow-up turn from the CLI
      // — only its `stopped` notification — so when that was the last
      // outstanding task nothing will ever push the `result` the release
      // below waits for, and the process would sit until the idle ceiling.
      // Release it here, but only between turns. A task the CLI ended itself
      // (its time limit) does get a turn that reports it, and so does a
      // completed one; a stop made during a turn is settled by that turn's
      // `result`. Closing stdin then would leave that turn running on a
      // process nothing can write to.
      if (
        heldForBackgroundWork
        && !cliTurnInProgress
        && message.type === 'system'
        && message.subtype === 'task_notification'
        && message.status === 'stopped'
        && typeof message.task_id === 'string'
        && requestedTaskStops.get(queryInstance)?.has(message.task_id)
        && !backgroundWork.hasOutstanding(sessionKey()!)
      ) {
        heldForBackgroundWork = false;
        maybeReleasePromptStream(false, 'task_stopped');
      }

      if (message.type === 'result') {
        const abortPending = queryInstance ? abortedInstances.has(queryInstance) : false;
        if (deliveredTurnsRead > 0) {
          // The turn that read a delivered message has ended. It has no
          // run_start or run_end; this record is what a log reader goes by.
          logRunLifecycle('held_turn_end', {
            runId,
            sessionKey: sessionKey(),
            providerSessionId: capturedSessionId || providerSessionId || null,
            userId: ws?.userId || null,
            messages: deliveredTurnsRead,
            reason: abortPending ? 'aborted' : 'completed',
          });
          deliveredTurnsRead = 0;
        }
        cliTurnInProgress = false;
        if (promptEchoPending !== null && !abortPending && message.num_turns === 0 && !promptEchoExpected) {
          // A turn of the CLI's own before this run's prompt (see promptEchoPending).
          promptEchoExpected = true;
        }
        if (promptEchoPending !== null && promptEchoExpected && !abortPending) {
          console.log(`[Claude SDK] A turn ended before the CLI read this run's prompt for session ${sessionKey()}; waiting for the prompt's turn.`);
        }
        if (unreadInput() && !abortPending) {
          // The turn ended before Claude reached a tool-call boundary, so the
          // steered messages it never read are still queued in the CLI, which
          // runs them as a follow-up turn on this same process. The run is not
          // over for the client yet, and stdin must stay open for that turn.
          awaitSteerFollowUp();
        } else {
          settleTurnResult();
        }
      } else if (idleReleaseTimer) {
        // Background activity after the turn — push the countdown back out.
        scheduleRelease();
      }
      publishHeldState();
    }

    // Clean up session on completion — only while this run still owns the map
    // entry. A superseding run may have replaced it, and deleting here would
    // strand that run.
    if (sessionKey() && getSession(sessionKey()!)?.instance === queryInstance) {
      removeSession(sessionKey()!);
    }

    // A superseded run winds down silently: the map entry, the abort flag,
    // and all client-facing events belong to the run that replaced it.
    const superseded = supersededInstances.has(queryInstance);

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) was already sent by abort-session, and
    // for runs that already reported completion when their `result` arrived.
    const wasAborted = !superseded && queryInstance ? abortedInstances.has(queryInstance) : false;
    if (!turnCompleteSent && !superseded) {
      turnCompleteSent = true;
      if (!wasAborted) {
        ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 0 }));
      }
      notifyRunStopped({
        userId: ws?.userId || null,
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        sessionName: sessionSummary,
        stopReason: wasAborted ? 'aborted' : 'completed'
      });
    }
    // A superseded run skips the block above entirely — it owns none of the
    // client-facing events. Without a record here it would end as a run_start
    // with no run_end, which is exactly how such a run becomes invisible at
    // the moment something unusual happened to it.
    logRunEnd(superseded
      ? { reason: 'superseded', exitCode: null, durationMs: Date.now() - runStartedAt }
      : {
        reason: wasAborted ? 'aborted' : 'completed',
        exitCode: wasAborted ? null : 0,
        durationMs: Date.now() - runStartedAt
      });
    // Complete

  } catch (error) {
    console.error('SDK query error:', error);

    // Setup may have thrown before the run_start above was reached.
    logRunStart();

    // Clean up session on error — only while this run still owns the map entry
    // (a superseding run may have replaced it).
    if (sessionKey() && getSession(sessionKey()!)?.instance === queryInstance) {
      removeSession(sessionKey()!);
    }

    if (queryInstance && supersededInstances.has(queryInstance)) {
      // Interrupted because a newer run took over this session id; that run
      // owns the abort flag and all further client-facing events.
      //
      // The run stays silent toward the CLIENT — that is deliberate and
      // unchanged. It does get a log record, though: this is the path an
      // interrupted run actually takes, and without a record it vanishes
      // here without a trace.
      logRunEnd({
        reason: 'superseded',
        exitCode: null,
        durationMs: Date.now() - runStartedAt
      });
      return;
    }

    const wasAborted = queryInstance ? abortedInstances.has(queryInstance) : false;
    if (wasAborted) {
      // The abort already produced the terminal complete; a generator throw
      // caused by interrupt() is expected noise, not a user-facing error. It
      // is still a cancelled run, reported the same way as when the stream
      // ends after the interrupt.
      logRunEnd({
        reason: 'aborted',
        exitCode: null,
        durationMs: Date.now() - runStartedAt
      });
      if (!turnCompleteSent) {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'aborted'
        });
      }
      return;
    }

    // The run's terminal record goes FIRST, before anything that can throw on
    // the way to it. Everything below talks to the outside world:
    // `isProviderInstalled()` can reject, and `ws.send()` throws on a socket
    // that closed while the run was failing. Either one used to jump straight
    // to `finally`, and the run ended with no terminal record at all -- the
    // exact blind spot this logging was added to remove, reappearing on the
    // path where it matters most.
    logRunEnd({
      ...resolveRunEndOutcome({ turnCompleteSent, error }),
      durationMs: Date.now() - runStartedAt
    });

    // Check if Claude CLI is installed for a clearer error message
    const installed = await context.isProviderInstalled();
    const errorContent = !installed
      ? 'Claude Code is not installed. Please install it first: https://docs.anthropic.com/en/docs/claude-code'
      : (error as Error).message;

    // Send error to WebSocket, then the terminal complete. A run that already
    // reported completion and then failed during its post-turn hold still
    // surfaces the error, but must not emit a second terminal complete.
    ws.send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
    if (!turnCompleteSent) {
      ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 1 }));
    }
    notifyRunFailed({
      userId: ws?.userId || null,
      provider: 'claude',
      sessionId: sessionId || capturedSessionId || null,
      sessionName: sessionSummary,
      error
    });
  } finally {
    // Last resort, and it runs FIRST here on purpose: every path above either
    // records its own outcome or throws on the way there. A throw inside the
    // catch block itself has no other place left to be noticed, and a run that
    // ends without any terminal record is indistinguishable from one that is
    // still going. `runEndLogged` keeps this from ever double-counting a run
    // that already reported properly.
    //
    // `logRunStart()` comes first so the net cannot itself produce the shape
    // 67bae5cd removed -- a `run_end` with no matching `run_start`. Today no
    // path reaches here unstarted; stating it here keeps that true when the
    // paths above change.
    logRunStart();
    logRunEnd({
      reason: 'unknown',
      exitCode: null,
      durationMs: Date.now() - runStartedAt
    });

    if (queryInstance) {
      finishedInstances.add(queryInstance);
    }
    if (held.process) {
      ownedHeldProcessIds.delete(held.process.id);
    }
    if (adopting) {
      ownedHeldProcessIds.delete(adopting.id);
    }
    // Always close stdin — otherwise an aborted or failed run leaves the CLI
    // process (and its MCP servers) alive until the server exits.
    if (idleReleaseTimer) {
      clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
    }
    if (hardCeilingTimer) {
      clearTimeout(hardCeilingTimer);
      hardCeilingTimer = null;
    }
    // Anything still buffered is a real line the CLI wrote; it just never got
    // its newline before the run ended.
    stderrChunker?.flush();
    // A run that ends while its throttle window is still open would otherwise
    // carry the dropped-line count to the grave.
    stderrEmitter?.flushDropped();
    if (steerFollowUpTimer) {
      clearTimeout(steerFollowUpTimer);
      steerFollowUpTimer = null;
    }
    releasePromptStream();
  }
}

/**
 * Aborts an active SDK session
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session was aborted, false if not found
 */
async function abortClaudeSDKSession(sessionId: string) {
  const session = getSession(sessionId);

  if (!session) {
    console.log(`Session ${sessionId} not found`);
    return false;
  }

  try {
    logRunLifecycle('abort_requested', { sessionKey: sessionId });

    // Mark before interrupting so the run loop knows not to emit its own
    // terminal complete (the abort handler sends the aborted one).
    abortedInstances.add(session.instance);

    if (!session.inputReleased) {
      // A session held open after its turn has nothing to interrupt; Stop there
      // means its background work.
      stopOutstandingTasks(sessionId, session.instance);

      // Call interrupt() on the query instance
      await session.instance.interrupt();
    }
    // With stdin closed neither request can reach the CLI, and the interrupt
    // would wait for an answer that never comes: the close below ends it.

    // Release the held stdin stream; without this the CLI stays up for the rest
    // of the post-turn hold even though the user cancelled.
    session.releaseInput?.('aborted');
    closeIfStillRunning(session.instance, ABORTED_PROCESS_GRACE_MS);

    // Update session status
    session.status = 'aborted';

    // Clean up session, unless a new turn took the entry over during the
    // interrupt.
    if (getSession(sessionId)?.instance === session.instance) {
      removeSession(sessionId);
    }

    return true;
  } catch (error) {
    console.error(`Error aborting session ${sessionId}:`, error);
    // The run keeps going; let it emit its own terminal complete.
    abortedInstances.delete(session.instance);
    return false;
  }
}

/**
 * Delivers a user message into a session's running turn ("steering"): Claude
 * reads it at its next tool-call boundary and carries on with it in mind, with
 * nothing stopped. A turn that ends before another tool call reads it in a
 * follow-up turn on the same process, and the run is not reported complete
 * until it has.
 *
 * Resolves false when the session has no live run or its turn has already been
 * reported complete — the message could only start a new turn then, which is
 * the caller's to send.
 * @param {string} sessionId - App session identifier
 * @param {string} command - The message text
 * @param {Object} options - `images`, `files` (verified descriptors) and `messageId`
 * @returns {Promise<boolean>} True once the message is on its way to the CLI
 */
async function steerClaudeSDKSession(sessionId: string, command: string, options: AnyRecord = {}) {
  const session = getSession(sessionId);
  if (!session || session.status !== 'active' || !session.steerInput) {
    return false;
  }
  const messageId = typeof options.messageId === 'string' && options.messageId
    ? options.messageId
    : crypto.randomUUID();
  return session.steerInput({ command, images: options.images, files: options.files, messageId });
}

/**
 * Hands a user message to a session whose turn has ended but whose process is
 * still held open for background work. The CLI runs it as a new turn on that
 * process, so the work goes on; starting a run for the session would replace
 * the process and stop it. The turn's messages reach the client through the
 * held run's writer, like the turns the CLI starts when a task reports back,
 * and it runs with the model and permission mode of the held process.
 *
 * Resolves false when there is no such process: no live session, a turn still
 * in progress (that is steering's), or stdin already closed. The caller then
 * sends the message the ordinary way.
 * @param {string} sessionId - App session identifier
 * @param {string} command - The message text
 * @param {Object} options - `images`, `files` (verified descriptors) and `messageId`
 * @returns {Promise<boolean>} True once the message is on its way to the CLI
 */
async function deliverToHeldClaudeSDKSession(sessionId: string, command: string, options: AnyRecord = {}) {
  const session = getSession(sessionId);
  if (!session || session.status !== 'active' || session.inputReleased || !session.steerInput) {
    return false;
  }
  const messageId = typeof options.messageId === 'string' && options.messageId
    ? options.messageId
    : crypto.randomUUID();
  return session.steerInput({
    command,
    images: options.images,
    files: options.files,
    messageId,
    afterTurn: true,
  });
}

/**
 * Sessions whose background tasks are still outstanding, with the tasks.
 *
 * A session stays here after its turn's `result` for as long as the process
 * is held open for the work — which is exactly the window in which nothing
 * else (the chat run registry marks the run completed at `result`) knows the
 * session is still busy.
 */
function listClaudeSDKBackgroundWork(): Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }> {
  return backgroundWork.list();
}

/**
 * Stops one outstanding background task through the SDK, which then emits a
 * `task_notification` with status `stopped` — the same event that drops the
 * task from the tracker and settles its card.
 *
 * The CLI acknowledges `stop_task` even when it stops nothing (seen with a
 * Monitor task, CLI 2.1.318), so the stop only counts once the task has left
 * the tracker; otherwise this throws and the user hears the stop failed.
 * @param {string} sessionId - Session identifier
 * @param {string} taskId - The task's `task_id` as reported on `task_started`
 * @param {number} confirmMs - How long to wait for the task to settle
 * @returns {Promise<boolean>} False when no live process is tracking the task
 */
// A repeated ✕ joins the stop under way instead of sending stop_task again.
const pendingTaskStops = new Map<string, Promise<boolean>>();

function stopClaudeSDKTask(sessionId: string, taskId: string, confirmMs = 5000): Promise<boolean> {
  const key = `${sessionId}\u0000${taskId}`;
  const pending = pendingTaskStops.get(key);
  if (pending) return pending;
  const stop = runClaudeSDKTaskStop(sessionId, taskId, confirmMs)
    .finally(() => pendingTaskStops.delete(key));
  pendingTaskStops.set(key, stop);
  return stop;
}

async function runClaudeSDKTaskStop(sessionId: string, taskId: string, confirmMs: number): Promise<boolean> {
  const session = getSession(sessionId);
  const stopTask = session?.instance?.stopTask;
  if (!session || !stopTask || !backgroundWork.has(sessionId, taskId)) {
    return false;
  }
  // Not awaited: the CLI may answer late or never, and the task leaving the
  // tracker is what counts, so one deadline covers both waits.
  let answered = false;
  let failed = false;
  let failure: unknown;
  noteRequestedTaskStop(session.instance, taskId);
  stopTask.call(session.instance, taskId).then(
    () => { answered = true; },
    (error: unknown) => { answered = true; failed = true; failure = error; },
  );
  const deadline = Date.now() + confirmMs;
  while (backgroundWork.has(sessionId, taskId)) {
    if (failed) {
      throw failure;
    }
    if (Date.now() >= deadline) {
      throw new Error(answered
        ? `Claude Code acknowledged the stop, but background task "${taskId}" is still running.`
        : `Claude Code did not answer the stop of background task "${taskId}".`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/**
 * Checks if an SDK session is currently active
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session is active
 */
function isClaudeSDKSessionActive(sessionId: string) {
  const session = getSession(sessionId);
  return Boolean(session && session.status === 'active');
}

/**
 * When the run behind a session started, or null when no run is up.
 *
 * The history reader uses this to tell a background agent launched by the
 * live process (still able to report back) from one launched by an earlier
 * process that has since exited (never will): a launch row older than the
 * live run cannot belong to it.
 * @param {string} sessionId - Session identifier
 * @returns {number|null} Epoch milliseconds the live run started, or null
 */
function getClaudeSDKSessionStartTime(sessionId: string) {
  const session = getSession(sessionId);
  return session && session.status === 'active' ? session.startTime : null;
}

/**
 * Gets all active SDK session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getActiveClaudeSDKSessions() {
  return getAllSessions();
}

/**
 * Get pending tool approvals for a specific session.
 * @param {string} sessionId - The session ID
 * @returns {Array} Array of pending permission request objects
 */
function getPendingApprovalsForSession(sessionId: string) {
  const pending: AnyRecord[] = [];
  for (const [requestId, resolver] of pendingToolApprovals.entries()) {
    if (resolver._sessionId === sessionId) {
      pending.push({
        requestId,
        toolName: resolver._toolName || 'UnknownTool',
        input: resolver._input,
        context: resolver._context,
        sessionId,
        receivedAt: resolver._receivedAt || new Date(),
      });
    }
  }
  return pending;
}

/**
 * Reconnect a session's WebSocketWriter to a new raw WebSocket.
 * Called when client reconnects (e.g. page refresh) while SDK is still running.
 * @param {string} sessionId - The session ID
 * @param {Object} newRawWs - The new raw WebSocket connection
 * @returns {boolean} True if writer was successfully reconnected
 */
function reconnectSessionWriter(sessionId: string, newRawWs: unknown) {
  const session = getSession(sessionId);
  if (!session?.writer?.updateWebSocket) return false;
  session.writer.updateWebSocket(newRawWs);
  console.log(`[RECONNECT] Writer swapped for session ${sessionId}`);
  return true;
}

/**
 * SDK 0.3.311 ships `Query.prototype.askSideQuestion` without it in the SDK's
 * own typings (checked in node_modules/@anthropic-ai/claude-agent-sdk) — hence
 * the local types below rather than an imported one.
 */
type NativeSideQuestionResult = {
  response: string;
  synthetic: boolean;
  refusalFallback?: AnyRecord;
};

type NativeSideQuestionCapableInstance = {
  askSideQuestion: (
    question: string,
    options?: { signal?: AbortSignal },
  ) => Promise<NativeSideQuestionResult | null>;
};

/**
 * Asks a side question on the live query of `request.appSessionId`, when one
 * is up and ships the method, or on a read-only fork otherwise.
 *
 * Measured 2026-10-27 (`claude-measurement`, SDK 0.3.311, five calls each,
 * alternating): median response time, native vs the fork —
 *   mid-turn (process mid-generation):        native 1504 ms, fork 7476 ms
 *   background (held only for background work): native 2141 ms, fork 5016 ms
 * Native wins in both busy states, so the path taken here does not depend on
 * which one the process is in: any live query with the method answers
 * natively. Caveat: the CLI refused a foreground `sleep 240` during
 * measurement, so most "mid-turn" calls likely ran after the turn ended too
 * — the gap there may be narrower than measured, not wider.
 *
 * `liveTasks` for the fork path comes from this runtime's own background
 * work tracker, keyed by the app session id, so the fork's prompt can say
 * which of the session's own tasks are still running.
 */
async function askSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  const session = getSession(request.appSessionId);
  // The SDK does not type this method (see above), so the instance is read
  // through the local type rather than `ClaudeQuery`. Kept alongside the
  // original (`session.instance`, typed `ClaudeQuery`) so the `finally`
  // below can compare identity without comparing through this cast — the
  // cast's structural type and `ClaudeQuery` share no members TS can see,
  // so a `===` between two values of those two types reads as a mistake.
  const instance = session?.instance as NativeSideQuestionCapableInstance | undefined;

  // A session whose stdin was already released (turn ended with no
  // background work, or the idle ceiling) still has `instance` around, but
  // a write into its input stream is silently dropped rather than answered.
  // The fork path below spawns its own process instead, so it is the only
  // one that can still reach this session's transcript.
  // `session &&` (not just `instance &&`) narrows `session` itself for the
  // rest of this block, since `instance` was read off it through a cast TS
  // cannot trace back.
  if (session && instance && typeof instance.askSideQuestion === 'function' && !session.inputReleased) {
    // Counted on the session entry so `queryClaudeSDK`'s
    // `maybeReleasePromptStream` defers a release requested while this is
    // still above zero, instead of closing stdin under the question.
    session.pendingNativeSideQuestions = (session.pendingNativeSideQuestions || 0) + 1;
    try {
      const result = await instance.askSideQuestion(request.question, { signal: request.signal });
      const response = result?.response;
      if (typeof response === 'string' && response.length > 0) {
        sink.delta(response);
        return { status: 'done', answer: response };
      }
      return { status: 'error', error: 'Claude returned no answer.', answer: '' };
    } catch (error) {
      // `request.signal` is what `dismiss` aborts to end this ask at once —
      // a deliberate drop, never retried. A session whose stdin was
      // released while this ask was still outstanding (a new turn
      // superseding this one via `releaseHeldSession`, which lets the old
      // process go directly and does not consult the pending count above)
      // is the CLI cancelling the question for a reason that was not that
      // signal — most of all "Side question cancelled" — so it gets one
      // more try on the read-only fork instead of surfacing the CLI's own
      // error. A plain failure with the session still live is not retried.
      // `session` (not a fresh lookup) so a map entry replaced meanwhile by
      // a new turn's own registration does not hide this very query's
      // release, which `releaseHeldSession` sets on this same object.
      // Cast through `unknown`: the `if` above narrowed `session.inputReleased`
      // to the literal `false`, but that narrowing does not survive the
      // `await` above in reality — `releaseHeldSession` can flip it from
      // other code while this call is in flight — so TS's belief that this
      // comparison can never be true is the stale part, not the check.
      if (!request.signal?.aborted && (session.inputReleased as unknown) === true) {
        return askClaudeSideQuestion(request, sink, {
          createQuery: context.createQuery,
          liveTasks: backgroundWork.outstanding(request.appSessionId),
        });
      }
      return { status: 'error', error: errorMessage(error), answer: '' };
    } finally {
      // Re-fetched: a mid-run re-registration (`addSession`, once the
      // provider session id lands) carries this count onto a new entry
      // object for the same instance, so the one to decrement is whichever
      // is current now — but only when it is still the entry for the
      // instance this question was asked on. A turn that superseded this
      // run while the question was in flight replaced the map entry with
      // the new run's own (a different `instance`, a `pendingNativeSideQuestions`
      // count that was never incremented for this question), and must not
      // be decremented or released on this question's account.
      const entry = getSession(request.appSessionId);
      // Compared through `unknown`, not through the `NativeSideQuestionCapableInstance`
      // cast above: `entry.instance` is `ClaudeQuery` and `instance` is that
      // cast's type, and the two share no member TS can see, so a direct
      // `===` between them reads as unintentional even though both sides
      // are (or were) the very same object.
      if (entry && (entry.instance as unknown) === (instance as unknown)) {
        entry.pendingNativeSideQuestions = Math.max(0, (entry.pendingNativeSideQuestions || 0) - 1);
        if (entry.pendingNativeSideQuestions === 0 && entry.releaseDeferred) {
          entry.releaseDeferred = false;
          entry.releaseInput?.('turn_end');
        }
      }
    }
  }

  return askClaudeSideQuestion(request, sink, {
    createQuery: context.createQuery,
    liveTasks: backgroundWork.outstanding(request.appSessionId),
  });
}

/**
 * Read by the deployment's resume-chats.mjs in a release's built code: a
 * release that has it takes over released processes that still run, so the
 * switch does not wake those chats.
 */
export const ADOPTS_RELEASED_HELD_PROCESSES = true;

/**
 * Chats whose Claude process an earlier server left running in the holder,
 * ready for `adoptHeldClaudeSession`. Empty when the holder is off. Skips a
 * process this server already talks to. A process whose input was closed
 * (released) is still taken over while it runs: a CLI with background work
 * goes on after its stdin closes, and the holder would kill it soon after
 * the restart if no server attached.
 */
async function listHeldClaudeSessions(): Promise<HeldChatSession[]> {
  const socketPath = readHolderSocketPath();
  if (!socketPath) {
    return [];
  }
  const processes = await listHeldProcessesForAdoption(socketPath);
  const sessions: HeldChatSession[] = [];
  for (const entry of processes) {
    const meta = entry.meta ?? {};
    if (meta.provider !== 'claude' || typeof meta.appSessionId !== 'string' || !meta.appSessionId) {
      continue;
    }
    if (ownedHeldProcessIds.has(entry.id)) {
      continue;
    }
    // Released and ended: it was let go and has nothing left to run.
    if (entry.stdinEnded && entry.exited) {
      continue;
    }
    // Ended with nothing left to show: there is no turn to finish.
    if (entry.exited && meta.turnActive !== true && entry.buffered === 0) {
      continue;
    }
    sessions.push({
      provider: 'claude',
      appSessionId: meta.appSessionId,
      providerSessionId: typeof meta.providerSessionId === 'string' ? meta.providerSessionId : null,
      userId: typeof meta.userId === 'string' || typeof meta.userId === 'number' ? meta.userId : null,
      turnActive: meta.turnActive === true,
      process: entry,
    });
  }
  return sessions;
}

/**
 * Takes over a held process: attaches to it in the holder and runs it like
 * the run that started it, through `writer`. Resolves when the process ends.
 */
function adoptHeldClaudeSession(
  session: HeldChatSession,
  writer: ClaudeRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const runOptions = session.process.meta?.options && typeof session.process.meta.options === 'object'
    ? session.process.meta.options as AnyRecord
    : {};
  return queryClaudeSDK('', {
    ...runOptions,
    sessionId: session.appSessionId,
    adoptHeldProcess: session.process,
  }, writer, context);
}

export const claudeRuntime = {
  run: queryClaudeSDK,
  abort: abortClaudeSDKSession,
  permissions: {
    resolve: resolveToolApproval,
    listPending: getPendingApprovalsForSession,
  },
  listBackgroundWork: listClaudeSDKBackgroundWork,
  stopBackgroundTask: stopClaudeSDKTask,
  hasLiveSession: isClaudeSDKSessionActive,
  askSideQuestion,
  steer: steerClaudeSDKSession,
  deliverToHeldSession: deliverToHeldClaudeSDKSession,
  listHeldSessions: listHeldClaudeSessions,
  adopt: adoptHeldClaudeSession,
};

// Export public API
export {
  resolveRunEndOutcome,
  createCliStderrChunker,
  createCliStderrEmitter,
  createCliStderrFormatter,
  formatCliStderrLine,
  queryClaudeSDK,
  abortClaudeSDKSession,
  steerClaudeSDKSession,
  deliverToHeldClaudeSDKSession,
  listHeldClaudeSessions,
  adoptHeldClaudeSession,
  listClaudeSDKBackgroundWork,
  stopClaudeSDKTask,
  isClaudeSDKSessionActive,
  getClaudeSDKSessionStartTime,
  getActiveClaudeSDKSessions,
  resolveToolApproval,
  getPendingApprovalsForSession,
  reconnectSessionWriter,
  extractTokenBudget,
  extractCumulativeTokenBudget
};
