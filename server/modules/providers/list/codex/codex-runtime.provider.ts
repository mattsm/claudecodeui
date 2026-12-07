/**
 * OpenAI Codex SDK Integration
 * =============================
 *
 * This module provides integration with the OpenAI Codex SDK for non-interactive
 * chat sessions. It mirrors the Claude runtime adapter for consistency.
 *
 * ## Usage
 *
 * - codexRuntime.run(command, options, writer, context) - Execute a streamed prompt
 * - codexRuntime.abort(sessionId) - Cancel an active session
 *
 * With the process holder on (CLOUDCLI_HOLDER_SOCKET), a chat turn's `codex
 * exec` is started by the holder instead of the SDK, so it outlives a
 * CloudCLI restart; the next CloudCLI reads the rest of its output and
 * finishes the turn (`listHeldSessions`, `adopt`).
 */

import crypto from 'node:crypto';

import { Codex } from '@openai/codex-sdk';
import type { Input, ModelReasoningEffort, Thread, ThreadOptions } from '@openai/codex-sdk';

import {
  appendFilesInputTag,
  buildCodexInputItems,
  normalizeImageDescriptors,
  createCompleteMessage,
  createNormalizedMessage,
} from '@/shared/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import {
  createHeldProcess,
  killHeldProcess,
  listHeldProcesses,
  listHeldProcessesForAdoption,
  readHolderSocketPath,
  type HeldProcess,
} from '@/modules/providers/shared/process-holder/process-holder.client.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/index.js';
// Not re-exported through the `@/shared/index.js` barrel yet (same seam the
// Claude side-question provider already uses), so imported directly.
import type {
  HeldChatSession,
  HeldProcessSummary,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';

import { codexAppServer } from './codex-app-server.client.js';
import { createCodexProcessEnv, resolveCodexCli } from './codex-cli.js';
import { buildCodexExecLaunch, readHeldCodexEvents } from './codex-held-exec.js';

type ActiveCodexSession = {
  /** Null when the turn's `codex exec` runs in the process holder. */
  thread: Thread | null;
  codex: Codex | null;
  status: 'running' | 'aborted' | 'completed';
  abortController: AbortController;
  startedAt: string;
};

const activeCodexSessions = new Map<string, ActiveCodexSession>();

// Held `codex exec` processes this CloudCLI reads, by holder id, so startup
// adoption and a new turn's cleanup never take one a run here already has.
const ownedHeldProcessIds = new Set<string>();

/** What a held turn needs again when a later CloudCLI takes it over. */
const HELD_RUN_OPTION_KEYS = ['cwd', 'projectPath', 'model', 'effort', 'permissionMode', 'sessionSummary'] as const;

function pickHeldRunOptions(options: AnyRecord): AnyRecord {
  const picked: AnyRecord = {};
  for (const key of HELD_RUN_OPTION_KEYS) {
    if (options[key] !== undefined) {
      picked[key] = options[key];
    }
  }
  return picked;
}

/** The held process a run takes over (`options.adoptHeldProcess`), or null. */
function readAdoptedProcess(value: unknown): HeldProcessSummary | null {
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
 * The holder socket when a chat turn's `codex exec` should run in the holder:
 * the holder is on, answers, and can write the prompt to stdin (holder 1.1.0).
 * Ends a held process an earlier CloudCLI left for this chat that no CloudCLI
 * took over, so the chat never has two turns writing its thread.
 */
async function prepareHeldExec(appSessionId: string | null): Promise<string | null> {
  const socketPath = readHolderSocketPath();
  if (!socketPath || !appSessionId) {
    return null;
  }
  try {
    const { features, processes } = await listHeldProcesses(socketPath);
    if (!features.includes('input')) {
      console.warn('[Codex] The process holder is older than 1.1.0; starting Codex as a child of this CloudCLI');
      return null;
    }
    for (const stale of processes) {
      if (stale.meta?.appSessionId === appSessionId && !stale.exited && !stale.attached
        && !ownedHeldProcessIds.has(stale.id)) {
        console.warn(`[Codex] Ending held process ${stale.id} that no CloudCLI took over for session ${appSessionId}`);
        await killHeldProcess(socketPath, stale.id).catch((error) => {
          console.warn('[Codex] Could not end the held process:', error instanceof Error ? error.message : String(error));
        });
      }
    }
    return socketPath;
  } catch (error) {
    console.warn('[Codex] Process holder unavailable; starting Codex as a child of this CloudCLI:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

// Codex CLI requires non-whitespace stdin even when --image arguments are
// present, so attachment-only turns need a small text instruction.
const CODEX_IMAGE_ONLY_PROMPT = 'Please analyze the attached image(s).';

/**
 * Item types whose in-flight updates are worth showing. These are the ones a
 * user waits on — a shell command's output, an MCP call, and the running plan.
 */
const PROGRESSIVE_CODEX_ITEM_TYPES = new Set(['command_execution', 'mcp_tool_call', 'todo_list']);

function readUsageNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractCodexTokenBudget(event: AnyRecord) {
  const info = event?.info || event?.payload?.info || event?.usage?.info;
  const usage = info?.total_token_usage || event?.usage?.total_token_usage || event?.usage;
  if (!usage || typeof usage !== 'object') {
    return null;
  }

  const inputTokens = readUsageNumber(usage.input_tokens);
  const outputTokens = readUsageNumber(usage.output_tokens);
  const used = readUsageNumber(usage.total_tokens) || inputTokens + outputTokens;

  return {
    used,
    total: readUsageNumber(info?.model_context_window || event?.usage?.model_context_window) || 200000,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Transform Codex SDK event to WebSocket message format
 * @param {object} event - SDK event
 * @returns {object} - Transformed event for WebSocket
 */
export function transformCodexEvent(event: AnyRecord): AnyRecord {
  // Map SDK event types to a consistent format
  switch (event.type) {
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      const item = event.item;
      if (!item) {
        return { type: event.type, item: null };
      }

      // `itemId` is the SDK's stable per-item id. Carrying it through means an
      // in-progress row and its later completion normalize to the same message
      // id, so the client updates one transcript entry instead of appending a
      // new one for every progress tick.
      switch (item.type) {
        case 'agent_message':
          return {
            type: 'item',
            itemType: 'agent_message',
            itemId: item.id,
            message: {
              role: 'assistant',
              content: item.text
            }
          };

        case 'reasoning':
          return {
            type: 'item',
            itemType: 'reasoning',
            itemId: item.id,
            message: {
              role: 'assistant',
              content: item.text,
              isReasoning: true
            }
          };

        case 'command_execution':
          return {
            type: 'item',
            itemType: 'command_execution',
            itemId: item.id,
            command: item.command,
            output: item.aggregated_output,
            exitCode: item.exit_code,
            status: item.status
          };

        case 'file_change':
          return {
            type: 'item',
            itemType: 'file_change',
            itemId: item.id,
            changes: item.changes,
            status: item.status
          };

        case 'mcp_tool_call':
          return {
            type: 'item',
            itemType: 'mcp_tool_call',
            itemId: item.id,
            server: item.server,
            tool: item.tool,
            arguments: item.arguments,
            result: item.result,
            error: item.error,
            status: item.status
          };

        case 'web_search':
          return {
            type: 'item',
            itemType: 'web_search',
            itemId: item.id,
            query: item.query
          };

        case 'todo_list':
          return {
            type: 'item',
            itemType: 'todo_list',
            itemId: item.id,
            items: item.items
          };

        case 'error':
          return {
            type: 'item',
            itemType: 'error',
            itemId: item.id,
            message: {
              role: 'error',
              content: item.message
            }
          };

        default:
          return {
            type: 'item',
            itemType: item.type,
            itemId: item.id,
            item: item
          };
      }

    case 'turn.started':
      return {
        type: 'turn_started'
      };

    case 'turn.completed':
      return {
        type: 'turn_complete',
        usage: event.usage
      };

    case 'turn.failed':
      return {
        type: 'turn_failed',
        error: event.error
      };

    case 'thread.started':
      return {
        type: 'thread_started',
        threadId: event.thread_id || event.id
      };

    case 'error':
      return {
        type: 'error',
        message: event.message
      };

    default:
      return {
        type: event.type,
        data: event
      };
  }
}

/**
 * Map permission mode to Codex SDK options
 * @param {string} permissionMode - 'default', 'acceptEdits', or 'bypassPermissions'
 * @returns {object} - { sandboxMode, approvalPolicy }
 */
function mapPermissionModeToCodexOptions(permissionMode: string): Pick<ThreadOptions, 'sandboxMode' | 'approvalPolicy'> {
  switch (permissionMode) {
    case 'acceptEdits':
      return {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never'
      };
    case 'bypassPermissions':
      return {
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never'
      };
    case 'default':
    default:
      return {
        sandboxMode: 'workspace-write',
        // Current Codex CLI versions reject the retired `untrusted` policy.
        // Keep sandboxing enabled; exec cannot grant interactive approval requests.
        approvalPolicy: 'on-request'
      };
  }
}

/**
 * Execute a Codex query with streaming
 * @param {string} command - The prompt to send
 * @param {object} options - Options including cwd, sessionId, model, permissionMode
 * @param {WebSocket|object} ws - WebSocket connection or response writer
 */
async function queryCodex(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
) {
  const {
    sessionId,
    sessionSummary,
    cwd,
    projectPath,
    model,
    effort,
    images,
    files,
    permissionMode = 'default'
  } = options;

  // Callers pass the stable app session id; the SDK resumes threads with the
  // provider-native id recorded on the session row.
  // A `codex exec` an earlier CloudCLI started in the holder: this run reads
  // the rest of its turn instead of starting one.
  const adopting = readAdoptedProcess(options.adoptHeldProcess);
  if (adopting) {
    // Owned from here, before any await: a turn sent meanwhile must not end it.
    ownedHeldProcessIds.add(adopting.id);
  }
  const providerSessionId = adopting
    ? (typeof adopting.meta.providerSessionId === 'string' ? adopting.meta.providerSessionId : null)
    : context.resolveProviderSessionId(sessionId);

  const resolvedModel = await context.resolveResumeModel(sessionId, model);

  const workingDirectory = cwd || projectPath || process.cwd();
  const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(permissionMode);
  const catalog = await context.getProviderModels();
  const selectedModel = catalog.OPTIONS.find((option) => option.value === resolvedModel) || null;
  const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
  const resolvedEffort = typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort as ModelReasoningEffort
    : undefined;

  let codex: Codex | null = null;
  let thread: Thread | null = null;
  let held: HeldProcess | null = null;
  // Provider-native thread id (starts as the resume id, or is captured from
  // the stream for brand-new sessions).
  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = Boolean(adopting);
  // A user abort ends the run on one of two paths (the loop breaks, or the SDK
  // throws its AbortError); either way it is reported as a cancellation.
  const notifyCodexRunAborted = () => {
    notifyRunStopped({
      userId: ws?.userId || null,
      provider: 'codex',
      sessionId: sessionId || capturedSessionId || null,
      sessionName: sessionSummary,
      stopReason: 'aborted'
    });
  };
  let terminalFailure: { message: string } | null = null;
  // Codex surfaces API failures as streamed error items/turn.failed events, and
  // then the SDK also throws "Codex Exec exited with code N: <stderr>" once the
  // process dies. Showing both means the rendered error is followed by a raw
  // stderr dump of unrelated CLI log lines, so the thrown wrapper is dropped
  // when the stream already reported the failure.
  let errorSurfaced = false;
  const abortController = new AbortController();
  // Session-map key: the app session id when the caller supplied one, else
  // the provider-native thread id once captured (legacy/direct API callers).
  const sessionKey = () => sessionId || capturedSessionId || null;

  try {
    // The SDK finds the bundled CLI by itself; the user's own Codex is handed
    // over with the PATH helpers the SDK would otherwise add for the bundle.
    const cli = resolveCodexCli();
    const holderSocket = adopting ? readHolderSocketPath() : cli ? await prepareHeldExec(sessionId || null) : null;
    if (adopting && !holderSocket) {
      throw new Error('CLOUDCLI_HOLDER_SOCKET is not set; cannot take over a held Codex process.');
    }
    if (!holderSocket) {
      codex = cli?.source === 'user'
        ? new Codex({ codexPathOverride: cli.executablePath, env: createCodexProcessEnv(cli) })
        : new Codex();
    }

    const threadOptions: ThreadOptions = {
      workingDirectory,
      skipGitRepoCheck: true,
      sandboxMode,
      approvalPolicy,
      model: resolvedModel,
      modelReasoningEffort: resolvedEffort,
    };

    if (codex) {
      thread = providerSessionId
        ? codex.resumeThread(providerSessionId, threadOptions)
        : codex.startThread(threadOptions);
    }

    const registerSession = (id: string | null) => {
      if (!id) {
        return;
      }
      activeCodexSessions.set(id, {
        thread,
        codex,
        status: 'running',
        abortController,
        startedAt: new Date().toISOString()
      });
    };

    if (sessionKey()) {
      registerSession(sessionKey());
    }

    // Execute with streaming. Turns with image attachments send structured
    // input items so Codex reads the images from their local asset paths.
    const promptWithFiles = appendFilesInputTag(command, files);
    const normalizedImages = normalizeImageDescriptors(images);
    const promptWithImageFallback = !promptWithFiles.trim() && normalizedImages.length > 0
      ? CODEX_IMAGE_ONLY_PROMPT
      : promptWithFiles;
    const turnInput: Input = normalizedImages.length > 0
      ? buildCodexInputItems(promptWithImageFallback, normalizedImages, workingDirectory) as Input
      : promptWithFiles;
    let events: AsyncIterable<AnyRecord>;
    if (thread) {
      events = (await thread.runStreamed(turnInput, { signal: abortController.signal })).events as AsyncIterable<AnyRecord>;
    } else {
      let stderr = '';
      const onStderr = (data: string) => {
        stderr = (stderr + data).slice(-8000);
      };
      if (adopting) {
        held = createHeldProcess(holderSocket!, { op: 'attach', id: adopting.id }, { onStderr });
      } else {
        const launch = buildCodexExecLaunch(cli!, turnInput, providerSessionId, threadOptions);
        held = createHeldProcess(holderSocket!, {
          op: 'spawn',
          id: crypto.randomUUID(),
          spawn: launch.spawn,
          input: launch.prompt,
          meta: {
            provider: 'codex',
            appSessionId: sessionId,
            userId: ws?.userId ?? null,
            providerSessionId: capturedSessionId || null,
            options: pickHeldRunOptions(options),
          },
        }, { onStderr });
      }
      ownedHeldProcessIds.add(held.id);
      events = readHeldCodexEvents(held, abortController.signal, () => stderr);
    }

    for await (const event of events) {
      // Capture thread/session id lazily from the stream (Codex emits this asynchronously).
      if (event.type === 'thread.started') {
        const discoveredSessionId: string | null = typeof event.thread_id === 'string' && event.thread_id ? event.thread_id : null;
        if (discoveredSessionId && !capturedSessionId) {
          capturedSessionId = discoveredSessionId;
          held?.updateMeta({ providerSessionId: discoveredSessionId });
          registerSession(sessionKey());

          if (ws.setSessionId && typeof ws.setSessionId === 'function') {
            ws.setSessionId(capturedSessionId);
          }

          if (!providerSessionId && !sessionCreatedSent) {
            sessionCreatedSent = true;
            sendMessage(ws, createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'codex' }));
          }
        }
      }

      // Check if session was aborted
      if (abortController.signal.aborted) {
        break;
      }
      if (sessionKey()) {
        const session = activeCodexSessions.get(sessionKey() || '');
        if (session?.status === 'aborted') {
          break;
        }
      }

      // Progress events used to be dropped, so a long shell command or a
      // growing plan showed nothing until it finished. They are forwarded now;
      // every item carries a stable id, so the client replaces the row it
      // already has rather than stacking a new one per tick. Text items are
      // still skipped mid-flight because assistant prose arrives through the
      // separate streaming path.
      if (
        (event.type === 'item.started' || event.type === 'item.updated')
        && !PROGRESSIVE_CODEX_ITEM_TYPES.has(event.item?.type)
      ) {
        continue;
      }

      const transformed = transformCodexEvent(event);
      if (transformed.type === 'error' || transformed.itemType === 'error') {
        errorSurfaced = true;
      }

      // Normalize the transformed event into NormalizedMessage(s) via adapter
      const normalizedMsgs = context.normalizeMessage(transformed, capturedSessionId || sessionId || null);
      for (const msg of normalizedMsgs) {
        sendMessage(ws, msg);
      }

      if (event.type === 'turn.failed' && !terminalFailure) {
        terminalFailure = event.error || new Error('Turn failed');
        errorSurfaced = true;
        // Notifications are app-facing, so they carry the app session id.
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          error: terminalFailure
        });
      }

      // Extract and send token usage if available (normalized to match Claude format)
      if (event.type === 'turn.completed') {
        const tokenBudget = extractCodexTokenBudget(event);
        if (tokenBudget) {
          sendMessage(ws, createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget, sessionId: capturedSessionId || sessionId || null, provider: 'codex' }));
        }
      }
    }

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) was already sent by abort-session.
    const runSession = activeCodexSessions.get(sessionKey() || '');
    const runAborted = runSession?.status === 'aborted' || abortController.signal.aborted;
    if (!runAborted) {
      sendMessage(ws, createCompleteMessage({
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        actualSessionId: capturedSessionId || thread?.id || sessionId || null,
        exitCode: terminalFailure ? 1 : 0,
      }));
      if (!terminalFailure) {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'completed'
        });
      }
    } else if (!terminalFailure) {
      notifyCodexRunAborted();
    }

  } catch (error) {
    const session = activeCodexSessions.get(sessionKey() || '');
    const runError = error instanceof Error ? error : new Error(String(error));
    const wasAborted =
      session?.status === 'aborted' ||
      runError.name === 'AbortError' ||
      runError.message.toLowerCase().includes('aborted');

    if (!wasAborted) {
      console.error('[Codex] Error:', error);

      if (!errorSurfaced) {
        // Check if Codex SDK is available for a clearer error message
        const installed = await context.isProviderInstalled();
        const errorContent = !installed
          ? 'Codex CLI is not configured. Please set up authentication first.'
          : runError.message;

        sendMessage(ws, createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'codex' }));
      }
      sendMessage(ws, createCompleteMessage({
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        exitCode: 1,
      }));
      if (!terminalFailure) {
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          error
        });
      }
    } else if (!terminalFailure && (session?.status === 'aborted' || abortController.signal.aborted)) {
      // The SDK rethrows the spawn AbortError once the CLI is killed. Only a
      // real user abort counts; an error that merely mentions "aborted" stays
      // silent as before.
      notifyCodexRunAborted();
    }

  } finally {
    if (held) {
      ownedHeldProcessIds.delete(held.id);
    }
    if (adopting) {
      ownedHeldProcessIds.delete(adopting.id);
    }
    // Update session status
    if (sessionKey()) {
      const session = activeCodexSessions.get(sessionKey() || '');
      if (session) {
        session.status = session.status === 'aborted' ? 'aborted' : 'completed';
      }
    }
  }
}

/**
 * Abort an active Codex session
 * @param {string} sessionId - Session ID to abort
 * @returns {boolean} - Whether abort was successful
 */
function abortCodexSession(sessionId: string) {
  const session = activeCodexSessions.get(sessionId);

  if (!session) {
    return false;
  }

  session.status = 'aborted';
  try {
    session.abortController?.abort();
  } catch (error) {
    console.warn(`[Codex] Failed to abort session ${sessionId}:`, error);
  }

  return true;
}

/**
 * Answers one side question on `request.providerSessionId` through
 * `codexAppServer.askSideQuestion` (an ephemeral, read-only fork — see its
 * doc comment), without touching the parent thread or `activeCodexSessions`.
 *
 * Never throws: a missing provider session (no prior turn to fork from, or a
 * resume id not yet captured) and any rejection from the app-server both
 * resolve as an error outcome, as `SideQuestionRuntime` requires.
 */
async function askCodexSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  _context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId) {
    return { status: 'error', error: 'This Codex session has no provider thread to ask a side question on yet.', answer: '' };
  }

  let answer = '';
  try {
    const text = await codexAppServer.askSideQuestion({
      threadId: request.providerSessionId,
      cwd: request.projectPath || '',
      model: request.model || '',
      question: request.question,
      signal: request.signal,
    }, (delta) => {
      answer += delta;
      sink.delta(delta);
    });
    return { status: 'done', answer: text };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error), answer };
  }
}

/**
 * Chats whose `codex exec` an earlier CloudCLI left in the holder, ready for
 * `adoptHeldCodexSession`. Empty when the holder is off. A process that has
 * exited is listed while it still has output nobody read.
 */
async function listHeldCodexSessions(): Promise<HeldChatSession[]> {
  const socketPath = readHolderSocketPath();
  if (!socketPath) {
    return [];
  }
  const sessions: HeldChatSession[] = [];
  for (const entry of await listHeldProcessesForAdoption(socketPath)) {
    const meta = entry.meta ?? {};
    if (meta.provider !== 'codex' || typeof meta.appSessionId !== 'string' || !meta.appSessionId) {
      continue;
    }
    if (ownedHeldProcessIds.has(entry.id) || (entry.exited && entry.buffered === 0)) {
      continue;
    }
    sessions.push({
      provider: 'codex',
      appSessionId: meta.appSessionId,
      providerSessionId: typeof meta.providerSessionId === 'string' ? meta.providerSessionId : null,
      userId: typeof meta.userId === 'string' || typeof meta.userId === 'number' ? meta.userId : null,
      turnActive: true,
      process: entry,
    });
  }
  return sessions;
}

/** Takes over a held `codex exec`: reads the rest of its turn through `writer`. */
function adoptHeldCodexSession(
  session: HeldChatSession,
  writer: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const runOptions = session.process.meta?.options && typeof session.process.meta.options === 'object'
    ? session.process.meta.options as AnyRecord
    : {};
  return queryCodex('', {
    ...runOptions,
    sessionId: session.appSessionId,
    adoptHeldProcess: session.process,
  }, writer, context);
}

/** Used by the providers module's CodexProvider to run and abort SDK turns. */
export const codexRuntime = {
  run: queryCodex,
  abort: abortCodexSession,
  askSideQuestion: askCodexSideQuestion,
  listHeldSessions: listHeldCodexSessions,
  adopt: adoptHeldCodexSession,
};

/**
 * Helper to send message via WebSocket or writer
 * @param {WebSocket|object} ws - WebSocket or response writer
 * @param {object} data - Data to send
 */
function sendMessage(ws: ProviderRuntimeWriter, data: unknown) {
  try {
    if (ws.isWebSocketWriter) {
      // The gateway writer handles stringification
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      // Raw WebSocket - stringify here
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Codex] Error sending message:', error);
  }
}

// Clean up old completed sessions periodically
const completedSessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  const maxAge = 30 * 60 * 1000; // 30 minutes

  for (const [id, session] of activeCodexSessions.entries()) {
    if (session.status !== 'running') {
      const startedAt = new Date(session.startedAt).getTime();
      if (now - startedAt > maxAge) {
        activeCodexSessions.delete(id);
      }
    }
  }
}, 5 * 60 * 1000); // Every 5 minutes

// Runtime cleanup should not keep focused tests or one-off scripts alive after
// their provider work has completed.
completedSessionCleanupTimer.unref?.();
