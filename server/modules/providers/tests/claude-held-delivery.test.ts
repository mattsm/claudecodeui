import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  deliverToHeldClaudeSDKSession,
  listClaudeSDKBackgroundWork,
  queryClaudeSDK,
  steerClaudeSDKSession,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * A turn that leaves background work running keeps its CLI process and stdin
 * open after its `result`. A message for the session can then be written to
 * that stdin: the CLI runs it as a turn of its own and the work goes on. These
 * drive `queryClaudeSDK` with a scripted SDK stream (the seam is
 * `context.createQuery`) and record what reaches the CLI's stdin and the client.
 */

const SESSION_ID = 'app-held-session';
const NATIVE_ID = 'native-held-session';
const MESSAGE_ID = '3d2c1b0a-6d1a-4c2b-9e7f-1a2b3c4d5e6f';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  /** Every message the runtime wrote to the CLI's stdin, in order. */
  stdin: AnyRecord[];
};

function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  const stdin: AnyRecord[] = [];

  const script: Scripted = {
    emit: (message) => { queue.push(message); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
    stdin,
  };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => {
      for await (const message of prompt) {
        stdin.push(message as AnyRecord);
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
      stopTask: async () => {},
    });
  };

  return { createQuery, script };
}

async function withRun(
  runTest: (context: { script: Scripted; sent: NormalizedMessage[] }) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-held-'));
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
    const done = queryClaudeSDK('start the wake timer', { sessionId: SESSION_ID, cwd }, writer as never, context);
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

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const backgroundBash = (id: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 1200', run_in_background: true } }] },
});
const taskStarted = (taskId: string, toolUseId: string) => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, description: `Task ${taskId}`, task_type: 'local_bash',
});
const taskNotification = (taskId: string, toolUseId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, status, summary: `Task ${taskId} ${status}`, output_file: '',
});
const assistantText = (text: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
/** The CLI's echo of a stdin message, written when it reads it. */
const echo = (uuid: string, content: unknown) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null, isReplay: true, uuid,
  message: { role: 'user', content },
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 });

const userTexts = (sent: NormalizedMessage[]) => sent.filter((message) => message.kind === 'text' && message.role === 'user');
const completes = (sent: NormalizedMessage[]) => sent.filter((message) => message.kind === 'complete');

/** Runs the first turn up to its `result`, leaving one backgrounded command outstanding. */
async function endTurnWithTimerRunning(script: Scripted, sent: NormalizedMessage[]): Promise<void> {
  script.emit(init());
  script.emit(backgroundBash('toolu_timer'));
  script.emit(taskStarted('t1', 'toolu_timer'));
  script.emit(result());
  await waitFor(() => completes(sent).length === 1 && listClaudeSDKBackgroundWork().length === 1);
  assert.equal(script.released(), false, 'stdin stays open while the timer runs');
}

/** Collects the runtime's lifecycle log records of one kind while `body` runs. */
async function lifecycleRecords(kind: string, body: () => Promise<void>): Promise<AnyRecord[]> {
  const records: AnyRecord[] = [];
  const original = console.log;
  console.log = (...parts: unknown[]) => {
    if (parts[0] === `[Claude SDK] lifecycle ${kind}` && typeof parts[1] === 'string') {
      records.push(JSON.parse(parts[1]) as AnyRecord);
    }
  };
  try {
    await body();
  } finally {
    console.log = original;
  }
  return records;
}

test('the end of a delivered turn is logged, since it is no run of its own', async () => {
  const records = await lifecycleRecords('held_turn_end', () => withRun(async ({ script, sent }) => {
    await endTurnWithTimerRunning(script, sent);
    assert.equal(await deliverToHeldClaudeSDKSession(SESSION_ID, 'yes, both days', { messageId: MESSAGE_ID }), true);
    await waitFor(() => script.stdin.length === 2);

    script.emit(init());
    script.emit(echo(MESSAGE_ID, 'yes, both days'));
    script.emit(result());
    await settle();

    // The timer's own turn afterwards is not a delivered turn.
    script.emit(taskNotification('t1', 'toolu_timer', 'completed'));
    script.emit(init());
    script.emit(result());
    await waitFor(() => script.released());
  }));

  assert.equal(records.length, 1);
  assert.equal(records[0].sessionKey, SESSION_ID);
  assert.equal(records[0].providerSessionId, NATIVE_ID);
  assert.equal(records[0].messages, 1);
  assert.equal(records[0].reason, 'completed');
});

test('a message for a held session is written to its process and runs as a turn there', async () => {
  await withRun(async ({ script, sent }) => {
    await endTurnWithTimerRunning(script, sent);

    assert.equal(await deliverToHeldClaudeSDKSession(SESSION_ID, 'yes, both days', { messageId: MESSAGE_ID }), true);
    await waitFor(() => script.stdin.length === 2);
    assert.equal(script.stdin[1].uuid, MESSAGE_ID);
    assert.deepEqual(script.stdin[1].message, { role: 'user', content: 'yes, both days' });
    assert.equal(userTexts(sent).length, 0, 'nothing is shown before the CLI reads it');

    // The CLI starts a turn for it on the same process.
    script.emit(init());
    script.emit(echo(MESSAGE_ID, 'yes, both days'));
    script.emit(assistantText('Scheduled for both days.'));
    script.emit(result());
    await settle();

    const shown = userTexts(sent);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].id, MESSAGE_ID);
    assert.equal(shown[0].content, 'yes, both days');
    assert.ok(sent.some((message) => message.kind === 'text' && message.role === 'assistant' && message.content === 'Scheduled for both days.'));
    assert.equal(completes(sent).length, 1, 'the first turn already reported complete; this one adds none');

    // The timer was never touched: still on record, stdin still open.
    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => entry.tasks.map((task) => task.taskId)), [['t1']]);
    assert.equal(script.released(), false);

    // It reports back later and the CLI relays that in a turn of its own.
    script.emit(taskNotification('t1', 'toolu_timer', 'completed'));
    script.emit(init());
    script.emit(result());
    await waitFor(() => script.released());
  });
});

test('a held delivery is refused while the turn is still in progress', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(backgroundBash('toolu_timer'));
    script.emit(taskStarted('t1', 'toolu_timer'));
    await settle();

    assert.equal(await deliverToHeldClaudeSDKSession(SESSION_ID, 'too early', { messageId: MESSAGE_ID }), false);
    assert.equal(script.stdin.length, 1, 'nothing more is written to the CLI');
    // Steering is the path for a turn in progress, and is unchanged.
    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'steered', { messageId: MESSAGE_ID }), true);

    script.emit(echo(MESSAGE_ID, 'steered'));
    script.emit(result());
    await waitFor(() => completes(sent).length === 1);
    // The CLI ended the task itself, so it runs a turn that reports it.
    script.emit(taskNotification('t1', 'toolu_timer', 'stopped'));
    script.emit(init());
    script.emit(result());
    await waitFor(() => script.released());
  });
});

test('a held delivery is refused once the process has been let go', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(result());
    await waitFor(() => completes(sent).length === 1 && script.released());

    assert.equal(await deliverToHeldClaudeSDKSession(SESSION_ID, 'nobody home', { messageId: MESSAGE_ID }), false);
    assert.equal(script.stdin.length, 1);
  });
});

test('a held delivery is refused for a session with no live process', async () => {
  assert.equal(await deliverToHeldClaudeSDKSession('no-such-session', 'hello', { messageId: MESSAGE_ID }), false);
});

test('a message delivered during a turn the CLI started keeps stdin open until its own turn ends', async () => {
  await withRun(async ({ script, sent }) => {
    await endTurnWithTimerRunning(script, sent);

    // The timer reports back, and the CLI starts a turn to relay it.
    script.emit(taskNotification('t1', 'toolu_timer', 'completed'));
    script.emit(init());
    await waitFor(() => listClaudeSDKBackgroundWork().length === 0);

    assert.equal(await deliverToHeldClaudeSDKSession(SESSION_ID, 'carry on', { messageId: MESSAGE_ID }), true);
    await waitFor(() => script.stdin.length === 2);

    // That turn ends without reading the message, with nothing outstanding.
    // Closing stdin here, as a turn with no work left does, would drop it.
    script.emit(result());
    await settle();
    assert.equal(script.released(), false, 'stdin stays open for the message the CLI has not read');

    script.emit(init());
    script.emit(echo(MESSAGE_ID, 'carry on'));
    script.emit(result());
    await waitFor(() => script.released());
    assert.equal(userTexts(sent).length, 1);
    assert.equal(completes(sent).length, 1);
  });
});

test('stopping the last task does not close stdin under a delivered message the CLI has not read', async () => {
  await withRun(async ({ script, sent }) => {
    await endTurnWithTimerRunning(script, sent);

    assert.equal(await deliverToHeldClaudeSDKSession(SESSION_ID, 'carry on', { messageId: MESSAGE_ID }), true);
    await waitFor(() => script.stdin.length === 2);

    // A stopped task gets no follow-up turn, so the hold ends on its notification.
    script.emit(taskNotification('t1', 'toolu_timer', 'stopped'));
    await waitFor(() => listClaudeSDKBackgroundWork().length === 0);
    await settle();
    assert.equal(script.released(), false);

    script.emit(init());
    script.emit(echo(MESSAGE_ID, 'carry on'));
    script.emit(result());
    await waitFor(() => script.released());
    assert.equal(userTexts(sent).length, 1);
  });
});
