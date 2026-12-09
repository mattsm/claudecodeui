import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  deliverToHeldClaudeSDKSession,
  queryClaudeSDK,
  stopClaudeSDKTask,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * A run must not close its CLI's stdin while the CLI still has a turn to run:
 * the CLI then keeps going on a process nothing can write to, and a restart
 * cannot take it over as a held chat. These drive `queryClaudeSDK` with a
 * scripted SDK stream (`context.createQuery`) and watch the held prompt stream.
 */

const SESSION_ID = 'app-released-input';
const NATIVE_ID = 'native-released-input';
const MESSAGE_ID = '0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  /** Every message the run wrote to the CLI's stdin. */
  stdin: Array<Record<string, unknown>>;
  stopped: string[];
};

function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  const stdin: Array<Record<string, unknown>> = [];
  const stopped: string[] = [];
  const script: Scripted = {
    emit: (message) => { queue.push(message); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
    stdin,
    stopped,
  };
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => {
      for await (const message of prompt) {
        stdin.push(message as Record<string, unknown>);
      }
      released = true;
    })();
    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();
    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async (taskId: string) => { stopped.push(taskId); },
      close: () => { script.end(); },
    });
  };
  return { createQuery, script };
}

async function withRun(
  runTest: (context: { script: Scripted; sent: NormalizedMessage[] }) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-released-input-'));
  const { createQuery, script } = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };
  try {
    const done = queryClaudeSDK('hello', { sessionId: SESSION_ID, cwd }, writer as never, context);
    await waitFor(() => script.stdin.length > 0);
    await runTest({ script, sent });
    script.end();
    await done;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

/** Captures console output while `body` runs. */
async function capture(method: 'log' | 'warn', body: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console[method];
  console[method] = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
  try {
    await body();
  } finally {
    console[method] = original;
  }
  return lines;
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const echo = (uuid: unknown) => ({
  type: 'user', isReplay: true, uuid, session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'user', content: 'hello' },
});
const backgroundBash = (id: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 600', run_in_background: true } }] },
});
const taskStarted = (taskId: string, toolUseId: string) => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, description: `Task ${taskId}`, task_type: 'local_bash',
});
const taskNotification = (taskId: string, toolUseId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, status, summary: `Task ${taskId} ${status}`, output_file: '',
});
const result = (numTurns = 1) => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: numTurns });
const completes = (sent: NormalizedMessage[]) => sent.filter((message) => message.kind === 'complete');

/** Ends this run's turn with a background shell running: the process is held. */
async function endTurnHeld(script: Scripted, sent: NormalizedMessage[]): Promise<void> {
  script.emit(init());
  script.emit(echo(script.stdin[0].uuid));
  script.emit(backgroundBash('toolu_watch'));
  script.emit(taskStarted('w1', 'toolu_watch'));
  script.emit(result());
  await waitFor(() => completes(sent).length === 1);
  await settle();
  assert.equal(script.released(), false, 'held for the shell');
}

test('the prompt is sent with a uuid the CLI echoes back', async () => {
  await withRun(async ({ script }) => {
    assert.equal(typeof script.stdin[0].uuid, 'string');
    assert.ok((script.stdin[0].uuid as string).length > 0);
  });
});

// Path A: a CLI resumed after its previous process left shells running first
// reports them as stopped in a turn of its own, with `num_turns` 0, before it
// reads the prompt.
test('a result that comes before the prompt is read does not end the turn or close stdin', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(taskNotification('old1', 'toolu_old', 'stopped'));
    script.emit(init());
    script.emit(result(0));
    await settle();
    await settle();
    assert.equal(completes(sent).length, 0, 'no complete for the CLI\'s own turn');
    assert.equal(script.released(), false, 'stdin stays open for the prompt\'s turn');

    // The prompt's turn: it starts a watcher and ends.
    script.emit(init());
    script.emit(echo(script.stdin[0].uuid));
    script.emit(backgroundBash('toolu_watch'));
    script.emit(taskStarted('w1', 'toolu_watch'));
    script.emit(result());
    await waitFor(() => completes(sent).length === 1);
    await settle();
    assert.equal(script.released(), false, 'held for the watcher, with stdin open');

    // So a later message still reaches this process.
    assert.equal(await deliverToHeldClaudeSDKSession(SESSION_ID, 'later', { messageId: MESSAGE_ID }), true);
  });
});

test('a prompt turn with nothing to wait for still lets the process go after the early result', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(result(0));
    await settle();
    assert.equal(script.released(), false);
    script.emit(init());
    script.emit(echo(script.stdin[0].uuid));
    script.emit(result());
    await waitFor(() => script.released());
    assert.equal(completes(sent).length, 1);
  });
});

// Path C.
test('a task the CLI ended itself does not close stdin before the turn that reports it', async () => {
  await withRun(async ({ script, sent }) => {
    await endTurnHeld(script, sent);
    // The CLI kills the shell at its time limit and runs a turn about it.
    script.emit(taskNotification('w1', 'toolu_watch', 'stopped'));
    await settle();
    assert.equal(script.released(), false, 'not a stop this server sent');
    script.emit(init());
    script.emit(backgroundBash('toolu_watch2'));
    script.emit(taskStarted('w2', 'toolu_watch2'));
    script.emit(result());
    await settle();
    await settle();
    assert.equal(script.released(), false, 'the turn re-armed a watcher: still held with stdin open');
  });
});

test('a stop this server sent during a turn waits for that turn to end', async () => {
  await withRun(async ({ script, sent }) => {
    await endTurnHeld(script, sent);
    // The CLI is in a turn of its own (a delivered message) when the stop lands.
    script.emit(init());
    await settle();
    const stopping = stopClaudeSDKTask(SESSION_ID, 'w1');
    await waitFor(() => script.stopped.length === 1);
    script.emit(taskNotification('w1', 'toolu_watch', 'stopped'));
    assert.equal(await stopping, true);
    await settle();
    assert.equal(script.released(), false, 'the turn still runs');
    script.emit(result());
    await waitFor(() => script.released());
  });
});

test('a stop this server sent between turns lets the process go at once', async () => {
  await withRun(async ({ script, sent }) => {
    await endTurnHeld(script, sent);
    const stopping = stopClaudeSDKTask(SESSION_ID, 'w1');
    await waitFor(() => script.stopped.length === 1);
    script.emit(taskNotification('w1', 'toolu_watch', 'stopped'));
    assert.equal(await stopping, true);
    await waitFor(() => script.released());
  });
});

// Logging.
test('closing stdin is logged with its reason, and a turn after it is warned about', async () => {
  const warnings = await capture('warn', async () => {
    const logs = await capture('log', async () => {
      await withRun(async ({ script, sent }) => {
        script.emit(init());
        script.emit(echo(script.stdin[0].uuid));
        script.emit(result());
        await waitFor(() => script.released());
        assert.equal(completes(sent).length, 1);
        // The CLI starts a turn anyway (a task it still had).
        script.emit(init());
        script.emit(result());
        await settle();
      });
    });
    const released = logs.filter((line) => line.includes('lifecycle input_released'));
    assert.equal(released.length, 1, 'logged once per run');
    assert.match(released[0], /"reason":"turn_end"/);
  });
  assert.ok(warnings.some((line) => line.includes('Released CLI process started a turn of its own') && line.includes('turn_end')));
});
