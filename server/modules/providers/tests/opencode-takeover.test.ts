import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { HeldChatSession, ProviderPermissionDecision, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * An OpenCode turn whose `opencode serve` runs in the process holder goes on
 * when the CloudCLI server that started it exits: the next server lists the
 * held server, connects to it again, asks the prompts still waiting, forwards
 * what it missed and finishes the turn. The first server is a child process
 * (fixtures/takeover-first-server.ts); this test process plays the next one.
 * Both talk to the real holder script and a fake `opencode serve`.
 */

process.env.OPENCODE_TOOL_APPROVAL_TIMEOUT_MS = '20000';
const { opencodeRuntime } = await import('@/modules/providers/list/opencode/opencode-runtime.provider.js');
const { OpenCodeSessionsProvider } = await import('@/modules/providers/list/opencode/opencode-sessions.provider.js');
const { listHeldProcesses } = await import('@/modules/providers/shared/process-holder/process-holder.client.js');

type Frame = Record<string, any>;

const HOLDER_SCRIPT = path.resolve('scripts/holder/cloudcli-holder.mjs');
const FAKE_SERVE = fileURLToPath(new URL('./fixtures/fake-opencode-serve.ts', import.meta.url));
const FIRST_SERVER = fileURLToPath(new URL('./fixtures/takeover-first-server.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');
const sessionsProvider = new OpenCodeSessionsProvider();

let tempRoot = '';
let projectDir = '';
let socketPath = '';
let holder: ChildProcess | null = null;
let logCounter = 0;
const savedEnv: Record<string, string | undefined> = {};

const setEnv = (name: string, value: string | undefined) => {
  if (!(name in savedEnv)) {
    savedEnv[name] = process.env[name];
  }
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
};

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-takeover-'));
  const binDir = path.join(tempRoot, 'bin');
  projectDir = path.join(tempRoot, 'project');
  await Promise.all([mkdir(binDir), mkdir(projectDir)]);
  const wrapper = path.join(binDir, 'opencode');
  await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" --import "${TSX_LOADER}" "${FAKE_SERVE}" "$@"\n`);
  await chmod(wrapper, 0o755);
  setEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH || ''}`);
  setEnv('HOME', tempRoot);
  setEnv('OPENCODE_SERVER_PASSWORD', undefined);

  socketPath = path.join(tempRoot, 'run', 'holder.sock');
  holder = spawn(process.execPath, [HOLDER_SCRIPT, socketPath], { stdio: ['ignore', 'ignore', 'pipe'] });
  await waitFor(async () => listHeldProcesses(socketPath, 500).then(() => true, () => false));
  setEnv('CLOUDCLI_HOLDER_SOCKET', socketPath);
});

after(async () => {
  holder?.kill('SIGTERM');
  await new Promise((resolve) => { holder?.once('exit', resolve); setTimeout(resolve, 5000); });
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  await rm(tempRoot, { recursive: true, force: true });
});

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  assert.fail('condition never became true');
}

const isProcessAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function readLog(logPath: string): Promise<Record<string, any>[]> {
  try {
    return (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** Starts a turn in a first server, a child process the test can stop like a restart does. */
function startFirstServer(appSessionId: string, scenario: Record<string, unknown>) {
  const logPath = path.join(tempRoot, `requests-${++logCounter}.jsonl`);
  const child = spawn(process.execPath, ['--import', TSX_LOADER, FIRST_SERVER], {
    env: {
      ...process.env,
      FIRST_SERVER_PROVIDER: 'opencode',
      FIRST_SERVER_SESSION: appSessionId,
      FIRST_SERVER_CWD: projectDir,
      FIRST_SERVER_MODEL: 'github-copilot/gpt-5.6-terra',
      FAKE_OPENCODE_SCENARIO: JSON.stringify(scenario),
      FAKE_OPENCODE_LOG: logPath,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const frames: Frame[] = [];
  let partial = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    partial += chunk;
    let newline = partial.indexOf('\n');
    while (newline >= 0) {
      const line = partial.slice(0, newline);
      partial = partial.slice(newline + 1);
      newline = partial.indexOf('\n');
      try {
        frames.push(JSON.parse(line));
      } catch {
        // Not a frame.
      }
    }
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return {
    frames,
    logPath,
    /** Exits the way CloudCLI does on SIGTERM. */
    async restart() {
      child.kill('SIGTERM');
      await exited;
    },
  };
}

async function serverPid(logPath: string): Promise<number> {
  let pid = 0;
  await waitFor(async () => {
    pid = (await readLog(logPath)).find((entry) => entry.started)?.pid ?? 0;
    return pid > 0;
  });
  return pid;
}

/** Plays the next server: finds the held turn of `appSessionId` and takes it over. */
async function adopt(appSessionId: string, onFrame?: (frame: Frame) => ProviderPermissionDecision | void) {
  const sessions: HeldChatSession[] = await opencodeRuntime.listHeldSessions();
  const session = sessions.find((entry) => entry.appSessionId === appSessionId);
  assert.ok(session, `a held turn for ${appSessionId} is listed`);
  const frames: Frame[] = [];
  const writer = {
    userId: null,
    send(message: unknown) {
      const frame = message as Frame;
      frames.push(frame);
      const decision = onFrame?.(frame);
      if (decision && frame.kind === 'permission_request') {
        setImmediate(() => opencodeRuntime.permissions.resolve(frame.requestId, decision));
      }
    },
  };
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async (_sessionId, requestedModel) => requestedModel || undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
    normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };
  const done = opencodeRuntime.adopt(session, writer, context).then(() => null, (error: unknown) => error as Error);
  return { session, frames, done };
}

const texts = (frames: Frame[]) => frames.filter((frame) => frame.kind === 'text').map((frame) => frame.content);

test('a held turn outlives its server; the next one asks the waiting prompt again and finishes it', async () => {
  const first = startFirstServer('chat-1', {
    newSessionId: 'ses_take_1',
    steps: [
      { type: 'text', text: 'before the restart' },
      { type: 'permission', id: 'per_1', permission: 'bash', patterns: ['ls'], always: ['ls *'], metadata: { command: 'ls' } },
      { type: 'text', text: 'after the restart' },
    ],
  });
  await waitFor(() => first.frames.some((frame) => frame.kind === 'permission_request'));
  assert.deepEqual(texts(first.frames), ['before the restart']);
  const pid = await serverPid(first.logPath);
  await first.restart();

  // The server is still running, in the holder, with nobody attached.
  assert.ok(isProcessAlive(pid));
  const { processes } = await listHeldProcesses(socketPath);
  const entry = processes.find((candidate) => candidate.meta.appSessionId === 'chat-1');
  assert.equal(entry?.attached, false);
  assert.equal(entry?.meta.provider, 'opencode');
  assert.equal(entry?.meta.providerSessionId, 'ses_take_1');

  const adopted = await adopt('chat-1', (frame) => (frame.kind === 'permission_request' ? { allow: true } : undefined));
  assert.equal(adopted.session.providerSessionId, 'ses_take_1');
  assert.equal(await adopted.done, null);

  const kinds = adopted.frames.map((frame) => frame.kind);
  const asked = adopted.frames.find((frame) => frame.kind === 'permission_request');
  assert.equal(asked?.requestId, 'per_1');
  assert.equal(asked?.sessionId, 'chat-1');
  assert.ok(!kinds.includes('session_created'));
  // The part the first server already sent is not sent again.
  assert.deepEqual(texts(adopted.frames), ['after the restart']);
  assert.equal(adopted.frames.at(-1)?.kind, 'complete');
  assert.equal(adopted.frames.at(-1)?.exitCode, 0);

  const reply = (await readLog(first.logPath)).find((request) => request.method === 'POST' && request.path === '/permission/per_1/reply');
  assert.equal(reply?.body.reply, 'once');
  await waitFor(() => !isProcessAlive(pid));
});

test('Stop ends a taken-over turn and its server', async () => {
  const first = startFirstServer('chat-2', {
    newSessionId: 'ses_take_2',
    steps: [{ type: 'permission', id: 'per_2', permission: 'bash', patterns: ['rm x'], always: ['rm *'] }],
  });
  await waitFor(() => first.frames.some((frame) => frame.kind === 'permission_request'));
  const pid = await serverPid(first.logPath);
  await first.restart();

  const adopted = await adopt('chat-2');
  await waitFor(() => adopted.frames.some((frame) => frame.kind === 'permission_request'));
  assert.equal(await opencodeRuntime.abort('chat-2'), true);
  assert.equal(await adopted.done, null);

  assert.ok(adopted.frames.some((frame) => frame.kind === 'permission_cancelled' && frame.requestId === 'per_2'));
  assert.ok(!adopted.frames.some((frame) => frame.kind === 'complete'), 'the abort handler sends the terminal complete');
  assert.ok((await readLog(first.logPath)).some((request) => request.method === 'POST' && request.path === '/session/ses_take_2/abort'));
  await waitFor(() => !isProcessAlive(pid));
});

test('a turn that ended while no server was connected is finished from its messages', async () => {
  const first = startFirstServer('chat-3', {
    newSessionId: 'ses_take_3',
    steps: [{ type: 'sleep', ms: 600 }, { type: 'text', text: 'written during the gap' }],
  });
  await waitFor(() => first.frames.some((frame) => frame.kind === 'session_created'));
  const pid = await serverPid(first.logPath);
  await first.restart();
  await waitFor(async () => (await readLog(first.logPath)).some((entry) => entry.slept));
  await new Promise((resolve) => { setTimeout(resolve, 200); });

  const adopted = await adopt('chat-3');
  assert.equal(await adopted.done, null);
  assert.deepEqual(texts(adopted.frames), ['written during the gap']);
  assert.equal(adopted.frames.at(-1)?.kind, 'complete');
  assert.equal(adopted.frames.at(-1)?.exitCode, 0);
  await waitFor(() => !isProcessAlive(pid));
});

test('a new turn ends a held server that no server took over for its chat', async () => {
  const first = startFirstServer('chat-4', {
    newSessionId: 'ses_take_4',
    steps: [{ type: 'permission', id: 'per_4', permission: 'bash', patterns: ['ls'], always: ['ls *'] }],
  });
  await waitFor(() => first.frames.some((frame) => frame.kind === 'permission_request'));
  const stalePid = await serverPid(first.logPath);
  await first.restart();
  assert.ok(isProcessAlive(stalePid));

  setEnv('FAKE_OPENCODE_SCENARIO', JSON.stringify({ newSessionId: 'ses_take_4b', steps: [{ type: 'text', text: 'fresh turn' }] }));
  setEnv('FAKE_OPENCODE_LOG', path.join(tempRoot, `requests-${++logCounter}.jsonl`));
  const frames: Frame[] = [];
  await opencodeRuntime.run('Hi again', { sessionId: 'chat-4', cwd: projectDir }, {
    userId: null,
    send: (message: unknown) => frames.push(message as Frame),
  }, {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
    normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  });
  assert.deepEqual(texts(frames), ['fresh turn']);
  await waitFor(() => !isProcessAlive(stalePid));
  // The new turn's own server was held too, and is gone with its turn.
  await waitFor(async () => !(await listHeldProcesses(socketPath)).processes.some((entry) => entry.meta.appSessionId === 'chat-4' && !entry.exited));
});
