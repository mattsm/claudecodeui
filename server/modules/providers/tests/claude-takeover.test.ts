import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  listHeldProcesses,
  type HeldProcess,
} from '@/modules/providers/shared/process-holder/process-holder.client.js';
import {
  abortClaudeSDKSession,
  adoptHeldClaudeSession,
  deliverToHeldClaudeSDKSession,
  getClaudeSDKSessionStartTime,
  listClaudeSDKBackgroundWork,
  listHeldClaudeSessions,
  queryClaudeSDK,
  steerClaudeSDKSession,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * With the process holder on, a chat's CLI runs in the holder. A server that
 * dies mid-turn leaves it running there, and the next server takes it over:
 * the rest of the turn reaches the new server's writer, the background task
 * the old server tracked is still tracked, and the process still takes new
 * turns and a Stop. The SDK is stood in for by a bridge that speaks the
 * stream-json lines of a stand-in CLI through `spawnClaudeCodeProcess`.
 */

const HOLDER_SCRIPT = path.resolve('scripts/holder/cloudcli-holder.mjs');
const SESSION_ID = 'app-takeover';
const NATIVE_ID = 'native-takeover';
const MESSAGE_ID = '6f1e2d3c-4b5a-4c6d-8e7f-9a0b1c2d3e4f';

const FAKE_CLI = `
const out = (message) => process.stdout.write(JSON.stringify({ session_id: '${NATIVE_ID}', ...message }) + '\\n');
let buffered = '';
// Set by 'linger turn': a background shell keeps the CLI up after stdin ends.
let lingering = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let nl;
  while ((nl = buffered.indexOf('\\n')) >= 0) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    const message = JSON.parse(line);
    if (message.type !== 'user') continue;
    const text = typeof message.message.content === 'string' ? message.message.content : '';
    if (text === 'steer me') {
      // Read at the next tool-call boundary, a little later.
      setTimeout(() => {
        out({ type: 'user', isReplay: true, uuid: message.uuid, parent_tool_use_id: null, message: message.message });
        out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'steered answer' }] } });
        out({ type: 'result', subtype: 'success', result: 'ok', duration_ms: 1, num_turns: 1 });
      }, Number(process.env.GAP_MS));
      continue;
    }
    if (message.uuid) out({ type: 'user', isReplay: true, uuid: message.uuid, parent_tool_use_id: null, message: message.message });
    if (text === 'long turn') {
      out({ type: 'system', subtype: 'init' });
      out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } });
    } else if (text === 'wakeup turn') {
      out({ type: 'system', subtype: 'init' });
      out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'tu2', name: 'ScheduleWakeup', input: { delaySeconds: 600, reason: 'check later', prompt: 'wake' } },
      ] } });
      setTimeout(() => {
        out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'wakeup set' }] } });
        out({ type: 'result', subtype: 'success', result: 'ok', duration_ms: 1, num_turns: 1 });
      }, Number(process.env.GAP_MS));
    } else if (text === 'begin turn') {
      out({ type: 'system', subtype: 'init' });
      out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'tu1', name: 'Agent', input: { description: 'Long essay', prompt: 'write', run_in_background: true } },
      ] } });
      out({ type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'tu1', task_type: 'local_agent', description: 'Long essay' });
      setTimeout(() => {
        out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'gap text' }] } });
        out({ type: 'result', subtype: 'success', result: 'ok', duration_ms: 1, num_turns: 1 });
      }, Number(process.env.GAP_MS));
    } else if (text === 'linger turn') {
      lingering = true;
      out({ type: 'system', subtype: 'init' });
      out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'tu3', name: 'Bash', input: { command: 'sleep 600', run_in_background: true } },
      ] } });
      out({ type: 'system', subtype: 'task_started', task_id: 't3', tool_use_id: 'tu3', task_type: 'local_bash', description: 'watch' });
      out({ type: 'result', subtype: 'success', result: 'ok', duration_ms: 1, num_turns: 1 });
    } else if (text === 'hello again') {
      out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } });
      out({ type: 'result', subtype: 'success', result: 'ok', duration_ms: 1, num_turns: 1 });
    }
  }
});
process.stdin.on('end', () => {
  if (!lingering) process.exit(0);
  // The shell finishes later, and the CLI runs a turn of its own about it.
  setTimeout(() => {
    out({ type: 'system', subtype: 'task_notification', task_id: 't3', tool_use_id: 'tu3', status: 'completed', summary: 'done' });
    out({ type: 'system', subtype: 'init' });
    out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'late turn' }] } });
    out({ type: 'result', subtype: 'success', result: 'ok', duration_ms: 1, num_turns: 1 });
    process.exit(0);
  }, Number(process.env.GAP_MS) * 2);
});
setInterval(() => {}, 1000);
`;

type Bridge = {
  createQuery: NonNullable<ProviderRuntimeContext['createQuery']>;
  /** The holder-backed process, once the runtime has spawned or attached it. */
  process: () => HeldProcess | null;
  options: () => AnyRecord | null;
};

/** Stands in for the SDK: prompt messages to stdin, stdout lines as messages. */
function createBridge(cli: string, cwd: string): Bridge {
  let held: HeldProcess | null = null;
  let seenOptions: AnyRecord | null = null;
  const createQuery: Bridge['createQuery'] = ({ prompt, options }) => {
    seenOptions = options;
    const spawnProcess = options.spawnClaudeCodeProcess as (spawnOptions: AnyRecord) => HeldProcess;
    held = spawnProcess({
      command: process.execPath,
      args: [cli],
      cwd,
      env: { PATH: process.env.PATH, GAP_MS: '400' },
    });
    const child = held;
    void (async () => {
      for await (const message of prompt) {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      }
      child.stdin.end();
    })();
    const iterator = (async function* () {
      let partial = '';
      child.stdout.setEncoding('utf8');
      for await (const chunk of child.stdout) {
        partial += chunk as string;
        let newline = partial.indexOf('\n');
        while (newline >= 0) {
          const line = partial.slice(0, newline);
          partial = partial.slice(newline + 1);
          newline = partial.indexOf('\n');
          if (line) {
            yield JSON.parse(line) as unknown;
          }
        }
      }
    })();
    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async () => {},
      close: () => { child.kill('SIGTERM'); },
    });
  };
  return { createQuery, process: () => held, options: () => seenOptions };
}

function createContext(createQuery: ProviderRuntimeContext['createQuery']): ProviderRuntimeContext {
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  return {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };
}

function createWriter() {
  const sent: NormalizedMessage[] = [];
  // No user: run notifications are skipped, so no database is needed.
  return { sent, writer: { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null } };
}

async function waitFor(condition: () => boolean | Promise<boolean>, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  assert.fail('condition never became true');
}

const sentText = (sent: NormalizedMessage[], text: string) =>
  sent.some((message) => message.kind === 'text' && message.content === text);

async function withHolder(runTest: (paths: { dir: string; socket: string; cli: string }) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-takeover-'));
  const socket = path.join(dir, 'holder.sock');
  const cli = path.join(dir, 'fake-cli.cjs');
  await writeFile(cli, FAKE_CLI);
  const holder: ChildProcess = spawn(process.execPath, [HOLDER_SCRIPT, socket], { stdio: 'ignore' });
  const previousSocket = process.env.CLOUDCLI_HOLDER_SOCKET;
  process.env.CLOUDCLI_HOLDER_SOCKET = socket;
  try {
    await waitFor(async () => {
      try {
        await listHeldProcesses(socket, 500);
        return true;
      } catch {
        return false;
      }
    });
    await runTest({ dir, socket, cli });
  } finally {
    if (previousSocket === undefined) {
      delete process.env.CLOUDCLI_HOLDER_SOCKET;
    } else {
      process.env.CLOUDCLI_HOLDER_SOCKET = previousSocket;
    }
    holder.kill('SIGTERM');
    await new Promise((resolve) => { holder.once('exit', resolve); setTimeout(resolve, 5000); });
    await rm(dir, { recursive: true, force: true });
  }
}

test('a turn whose server died goes on under the server that takes its process over', async () => {
  await withHolder(async ({ dir, socket, cli }) => {
    // The first server starts the turn in the holder.
    const first = createBridge(cli, dir);
    const firstWriter = createWriter();
    const firstRun = queryClaudeSDK('begin turn', {
      sessionId: SESSION_ID, cwd: dir, permissionMode: 'acceptEdits', sessionSummary: 'Takeover chat', unattended: false,
    }, firstWriter.writer as never, createContext(first.createQuery));

    await waitFor(async () => {
      const [entry] = (await listHeldProcesses(socket)).processes;
      return Array.isArray(entry?.meta.tasks) && entry.meta.tasks.length === 1;
    });
    const [stored] = (await listHeldProcesses(socket)).processes;
    assert.equal(stored.meta.appSessionId, SESSION_ID);
    assert.equal(stored.meta.providerSessionId, NATIVE_ID);
    assert.equal(stored.meta.turnActive, true);
    assert.equal(stored.meta.userId, null);
    assert.equal(stored.meta.options.permissionMode, 'acceptEdits');
    assert.equal(stored.meta.options.cwd, dir);
    assert.equal(stored.meta.options.unattended, false);

    // The first server dies: its connection drops, nothing is killed. The
    // turn ends while no server is attached.
    (first.process() as unknown as { socket: { destroy(): void } }).socket.destroy();
    await firstRun;
    await waitFor(async () => ((await listHeldProcesses(socket)).processes[0]?.buffered ?? 0) >= 2);
    assert.equal(firstWriter.sent.some((message) => message.kind === 'text' && message.content === 'gap text'), false);

    // The next server finds the chat and takes it over.
    const held = await listHeldClaudeSessions();
    assert.equal(held.length, 1);
    assert.equal(held[0].appSessionId, SESSION_ID);
    assert.equal(held[0].turnActive, true);
    assert.equal(held[0].userId, null);

    const second = createBridge(cli, dir);
    const secondWriter = createWriter();
    const adopted = adoptHeldClaudeSession(held[0], secondWriter.writer as never, createContext(second.createQuery));

    // The rest of the turn arrives, and the turn ends on the new server.
    await waitFor(() => sentText(secondWriter.sent, 'gap text'));
    await waitFor(() => secondWriter.sent.some((message) => message.kind === 'complete'));
    assert.equal(second.options()?.permissionMode, 'acceptEdits');
    // The run counts from the process's start, so the agent launched before
    // the restart is not drawn as one that can no longer report.
    assert.equal(getClaudeSDKSessionStartTime(SESSION_ID), held[0].process.startedAt);
    // The agent the first server saw start is still tracked.
    const work = listClaudeSDKBackgroundWork().find((entry) => entry.sessionId === SESSION_ID);
    assert.deepEqual(work?.tasks.map((task) => task.taskId), ['t1']);
    // A server attaching now would see the turn has ended.
    await waitFor(async () => (await listHeldProcesses(socket)).processes[0]?.meta.turnActive === false);
    // And this server does not offer its own process for adoption.
    assert.deepEqual(await listHeldClaudeSessions(), []);

    // A new message goes to the same process as a turn of its own.
    assert.equal(await deliverToHeldClaudeSDKSession(SESSION_ID, 'hello again', { messageId: MESSAGE_ID }), true);
    await waitFor(() => sentText(secondWriter.sent, 'answer'));

    // Stop ends the process.
    assert.equal(await abortClaudeSDKSession(SESSION_ID), true);
    await adopted;
    await waitFor(async () => (await listHeldProcesses(socket)).processes.length === 0);
  });
});

test('a run starts its CLI the ordinary way when the holder does not answer', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-takeover-off-'));
  const previousSocket = process.env.CLOUDCLI_HOLDER_SOCKET;
  process.env.CLOUDCLI_HOLDER_SOCKET = path.join(dir, 'nobody-listens.sock');
  let seenOptions: AnyRecord | null = null;
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ options }) => {
    seenOptions = options;
    const iterator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: NATIVE_ID };
      yield { type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 };
    })();
    return Object.assign(iterator, { interrupt: async () => {} });
  };
  try {
    const { writer } = createWriter();
    await queryClaudeSDK('hello', { sessionId: 'app-no-holder', cwd: dir }, writer as never, createContext(createQuery));
    assert.ok(seenOptions);
    assert.equal((seenOptions as AnyRecord).spawnClaudeCodeProcess, undefined);
  } finally {
    if (previousSocket === undefined) {
      delete process.env.CLOUDCLI_HOLDER_SOCKET;
    } else {
      process.env.CLOUDCLI_HOLDER_SOCKET = previousSocket;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

/** Drops the first server's connection the way a dying server does: no kill, no stdin end. */
async function dieLikeAServer(bridge: Bridge, run: Promise<void>): Promise<void> {
  (bridge.process() as unknown as { socket: { destroy(): void } }).socket.destroy();
  await run;
}

async function takeOver(cli: string, dir: string) {
  const [held] = await listHeldClaudeSessions();
  assert.ok(held, 'no held session to take over');
  const bridge = createBridge(cli, dir);
  const writer = createWriter();
  const run = adoptHeldClaudeSession(held, writer.writer as never, createContext(bridge.createQuery));
  return { held, bridge, writer, run };
}

test('work with no task events (a wake-up) keeps the taken-over process held after the turn', async () => {
  await withHolder(async ({ dir, socket, cli }) => {
    const first = createBridge(cli, dir);
    const firstRun = queryClaudeSDK('wakeup turn', { sessionId: 'app-wakeup', cwd: dir }, createWriter().writer as never, createContext(first.createQuery));
    await waitFor(async () => (await listHeldProcesses(socket)).processes[0]?.meta.backgroundWorkPending === true);
    await dieLikeAServer(first, firstRun);

    const { writer, run } = await takeOver(cli, dir);
    await waitFor(() => sentText(writer.sent, 'wakeup set'));
    await waitFor(() => writer.sent.some((message) => message.kind === 'complete'));
    // Held for the wake-up, not let go: the process still takes a message.
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    assert.equal((await listHeldProcesses(socket)).processes[0]?.stdinEnded, false);
    assert.equal(await deliverToHeldClaudeSDKSession('app-wakeup', 'hello again', { messageId: MESSAGE_ID }), true);
    await waitFor(() => sentText(writer.sent, 'answer'));
    // As without a takeover, a wake-up holds the process only up to the next turn's end.
    await run;
  });
});

test('a steered message the CLI had not read yet shows when it is read after a takeover', async () => {
  await withHolder(async ({ dir, socket, cli }) => {
    const first = createBridge(cli, dir);
    const firstRun = queryClaudeSDK('long turn', { sessionId: 'app-steer', cwd: dir }, createWriter().writer as never, createContext(first.createQuery));
    await waitFor(async () => (await listHeldProcesses(socket)).processes[0]?.meta.providerSessionId === NATIVE_ID);
    assert.equal(await steerClaudeSDKSession('app-steer', 'steer me', { messageId: MESSAGE_ID }), true);
    await waitFor(async () => {
      const ids = (await listHeldProcesses(socket)).processes[0]?.meta.pendingSteerIds;
      return Array.isArray(ids) && ids.includes(MESSAGE_ID);
    });
    await dieLikeAServer(first, firstRun);

    const { writer, run } = await takeOver(cli, dir);
    await waitFor(() => sentText(writer.sent, 'steered answer'));
    assert.ok(writer.sent.some((message) => JSON.stringify(message).includes('steer me')), 'the steered message was not shown');
    await waitFor(() => writer.sent.some((message) => message.kind === 'complete'));
    await run;
  });
});

test('a new turn ends a held process for the same chat that no server took over', async () => {
  await withHolder(async ({ dir, socket, cli }) => {
    const first = createBridge(cli, dir);
    const firstRun = queryClaudeSDK('long turn', { sessionId: 'app-stale', cwd: dir }, createWriter().writer as never, createContext(first.createQuery));
    await waitFor(async () => (await listHeldProcesses(socket)).processes.length === 1);
    const [stale] = (await listHeldProcesses(socket)).processes;
    await dieLikeAServer(first, firstRun);

    // No takeover happened; the user sends the next message.
    const second = createBridge(cli, dir);
    const secondRun = queryClaudeSDK('hello again', { sessionId: 'app-stale', cwd: dir }, createWriter().writer as never, createContext(second.createQuery));
    await waitFor(async () => (await listHeldProcesses(socket)).processes.find((entry) => entry.id === stale.id)?.exited?.signal === 'SIGTERM');
    await secondRun;
  });
});

test('a released process that still runs is taken over, not left for the holder to kill', async () => {
  await withHolder(async ({ dir, socket, cli }) => {
    const first = createBridge(cli, dir);
    const firstRun = queryClaudeSDK('linger turn', { sessionId: 'app-released', cwd: dir }, createWriter().writer as never, createContext(first.createQuery));
    await waitFor(async () => {
      const [entry] = (await listHeldProcesses(socket)).processes;
      return entry?.meta.turnActive === false && Array.isArray(entry.meta.tasks) && entry.meta.tasks.length === 1;
    });
    // The first server closes stdin while the shell still runs, then dies.
    first.process()?.stdin.end();
    await waitFor(async () => (await listHeldProcesses(socket)).processes[0]?.stdinEnded === true);
    await dieLikeAServer(first, firstRun);

    const held = await listHeldClaudeSessions();
    assert.equal(held.length, 1, 'the released process is offered for takeover');
    assert.equal(held[0].appSessionId, 'app-released');
    assert.equal(held[0].process.stdinEnded, true);

    const { writer, run } = await takeOver(cli, dir);
    // Its later turn reaches the new server, and the run ends when it exits.
    await waitFor(() => sentText(writer.sent, 'late turn'));
    await run;
    await waitFor(async () => (await listHeldProcesses(socket)).processes.length === 0);
    // Nothing can be written to it: a message is not delivered there.
    assert.equal(await deliverToHeldClaudeSDKSession('app-released', 'hello again', { messageId: MESSAGE_ID }), false);
  });
});

test('Stop on a taken-over released process ends it without waiting for an interrupt answer', async () => {
  await withHolder(async ({ dir, socket, cli }) => {
    const first = createBridge(cli, dir);
    const firstRun = queryClaudeSDK('linger turn', { sessionId: 'app-released-stop', cwd: dir }, createWriter().writer as never, createContext(first.createQuery));
    await waitFor(async () => (await listHeldProcesses(socket)).processes[0]?.meta.turnActive === false);
    first.process()?.stdin.end();
    await waitFor(async () => (await listHeldProcesses(socket)).processes[0]?.stdinEnded === true);
    await dieLikeAServer(first, firstRun);

    const [held] = await listHeldClaudeSessions();
    const bridge = createBridge(cli, dir);
    // A CLI whose stdin is closed never answers an interrupt.
    const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = (args) =>
      Object.assign(bridge.createQuery(args), { interrupt: () => new Promise<void>(() => {}) });
    const run = adoptHeldClaudeSession(held, createWriter().writer as never, createContext(createQuery));
    await waitFor(() => bridge.process() !== null);
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(await abortClaudeSDKSession('app-released-stop'), true);
    await run;
    await waitFor(async () => (await listHeldProcesses(socket)).processes.length === 0);
  });
});

test('a released process that has exited is not taken over', async () => {
  await withHolder(async ({ dir, socket, cli }) => {
    const first = createBridge(cli, dir);
    const firstRun = queryClaudeSDK('hello again', { sessionId: 'app-released-done', cwd: dir }, createWriter().writer as never, createContext(first.createQuery));
    await firstRun;
    await waitFor(async () => {
      const entries = (await listHeldProcesses(socket)).processes;
      return entries.length === 0 || Boolean(entries[0]?.exited);
    });
    assert.deepEqual(await listHeldClaudeSessions(), []);
  });
});
