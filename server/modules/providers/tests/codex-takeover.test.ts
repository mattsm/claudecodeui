import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { HeldChatSession, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * A Codex turn whose `codex exec` runs in the process holder goes on when the
 * CloudCLI server that started it exits: the next server lists the held
 * process, reads the output the old server never read and finishes the turn.
 * The first server is a child process (fixtures/takeover-first-server.ts);
 * this test process plays the next one. Both talk to the real holder script
 * and a fake `codex` (fixtures/fake-codex-exec.mjs) found on PATH.
 */

const { codexRuntime } = await import('@/modules/providers/list/codex/codex-runtime.provider.js');
const { CodexSessionsProvider } = await import('@/modules/providers/list/codex/codex-sessions.provider.js');
const { listHeldProcesses } = await import('@/modules/providers/shared/process-holder/process-holder.client.js');

type Frame = Record<string, any>;

const HOLDER_SCRIPT = path.resolve('scripts/holder/cloudcli-holder.mjs');
const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex-exec.mjs', import.meta.url));
const FIRST_SERVER = fileURLToPath(new URL('./fixtures/takeover-first-server.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');
const sessionsProvider = new CodexSessionsProvider();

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
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-takeover-'));
  const binDir = path.join(tempRoot, 'bin');
  projectDir = path.join(tempRoot, 'project');
  await Promise.all([mkdir(binDir), mkdir(projectDir)]);
  const wrapper = path.join(binDir, 'codex');
  await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX}" "$@"\n`);
  await chmod(wrapper, 0o755);
  setEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH || ''}`);
  setEnv('HOME', tempRoot);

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

const context: ProviderRuntimeContext = {
  resolveProviderSessionId: () => null,
  resolveResumeModel: async (_sessionId, requestedModel) => requestedModel || undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
  normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
  isProviderInstalled: async () => true,
};

/** Starts a turn in a first server, a child process the test can stop like a restart does. */
function startFirstServer(appSessionId: string, scenario: Record<string, unknown>) {
  const logPath = path.join(tempRoot, `codex-${++logCounter}.jsonl`);
  const child = spawn(process.execPath, ['--import', TSX_LOADER, FIRST_SERVER], {
    env: {
      ...process.env,
      FIRST_SERVER_PROVIDER: 'codex',
      FIRST_SERVER_SESSION: appSessionId,
      FIRST_SERVER_CWD: projectDir,
      FIRST_SERVER_COMMAND: 'first prompt',
      FAKE_CODEX_SCENARIO: JSON.stringify(scenario),
      FAKE_CODEX_LOG: logPath,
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
    async restart() {
      child.kill('SIGTERM');
      await exited;
    },
  };
}

async function codexPid(logPath: string): Promise<number> {
  let pid = 0;
  await waitFor(async () => {
    pid = (await readLog(logPath)).find((entry) => entry.args)?.pid ?? 0;
    return pid > 0;
  });
  return pid;
}

async function adopt(appSessionId: string) {
  const sessions: HeldChatSession[] = await codexRuntime.listHeldSessions();
  const session = sessions.find((entry) => entry.appSessionId === appSessionId);
  assert.ok(session, `a held turn for ${appSessionId} is listed`);
  const frames: Frame[] = [];
  const writer = { userId: null, isWebSocketWriter: true, send: (message: unknown) => frames.push(message as Frame) };
  const done = codexRuntime.adopt(session, writer, context).then(() => null, (error: unknown) => error as Error);
  return { session, frames, done };
}

/** The run's terminal `complete`; the normalizer sends one of its own for the turn first. */
const terminal = (frames: Frame[]) => frames.filter((frame) => frame.kind === 'complete').at(-1);
const texts = (frames: Frame[]) => frames.filter((frame) => frame.kind === 'text').map((frame) => frame.content);

test('a held Codex turn outlives its server and the next one reads the rest of it', async () => {
  const first = startFirstServer('codex-chat-1', { threadId: 'thread-take-1', sleepMs: 1500 });
  await waitFor(() => texts(first.frames).length === 1);
  assert.deepEqual(texts(first.frames), ['before: first prompt']);
  assert.ok(first.frames.some((frame) => frame.kind === 'session_created' && frame.newSessionId === 'thread-take-1'));
  const pid = await codexPid(first.logPath);
  await first.restart();

  assert.ok(isProcessAlive(pid), 'codex exec keeps running in the holder');
  const { processes } = await listHeldProcesses(socketPath);
  const entry = processes.find((candidate) => candidate.meta.appSessionId === 'codex-chat-1');
  assert.equal(entry?.meta.provider, 'codex');
  assert.equal(entry?.meta.providerSessionId, 'thread-take-1');
  assert.equal(entry?.stdinEnded, false);

  const adopted = await adopt('codex-chat-1');
  assert.equal(adopted.session.providerSessionId, 'thread-take-1');
  assert.equal(await adopted.done, null);
  // Only what the first server never read.
  assert.deepEqual(texts(adopted.frames), ['after the command']);
  assert.ok(!adopted.frames.some((frame) => frame.kind === 'session_created'));
  const complete = terminal(adopted.frames);
  assert.equal(complete?.exitCode, 0);
  assert.equal(complete?.actualSessionId, 'thread-take-1');
  assert.ok(!adopted.frames.some((frame) => frame.kind === 'error'));

  // A new message resumes the same thread, again through the holder.
  setEnv('FAKE_CODEX_LOG', first.logPath);
  const frames: Frame[] = [];
  await codexRuntime.run('second prompt', { sessionId: 'codex-chat-1', cwd: projectDir }, {
    userId: null,
    isWebSocketWriter: true,
    send: (message: unknown) => frames.push(message as Frame),
  }, { ...context, resolveProviderSessionId: () => 'thread-take-1' });
  assert.deepEqual(texts(frames), ['before: second prompt', 'after the command']);
  const runs = (await readLog(first.logPath)).filter((logged) => logged.args);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[1].args.slice(-2), ['resume', 'thread-take-1']);
  assert.equal(runs[1].prompt, 'second prompt');
});

test('Stop ends a taken-over Codex turn', async () => {
  const first = startFirstServer('codex-chat-2', { threadId: 'thread-take-2', sleepMs: 60_000 });
  await waitFor(() => texts(first.frames).length === 1);
  const pid = await codexPid(first.logPath);
  await first.restart();

  const adopted = await adopt('codex-chat-2');
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  assert.equal(codexRuntime.abort('codex-chat-2'), true);
  assert.equal(await adopted.done, null);
  await waitFor(() => !isProcessAlive(pid));
  assert.ok((await readLog(first.logPath)).some((entry) => entry.terminated));
  assert.ok(!adopted.frames.some((frame) => frame.kind === 'complete' && 'exitCode' in frame), 'the abort handler sends the terminal complete');
  assert.ok(!adopted.frames.some((frame) => frame.kind === 'error'));
});

test('a Codex turn that ended while no server was connected is finished from its output', async () => {
  const first = startFirstServer('codex-chat-3', { threadId: 'thread-take-3', sleepMs: 500 });
  await waitFor(() => texts(first.frames).length === 1);
  await first.restart();
  await waitFor(async () => (await readLog(first.logPath)).some((entry) => entry.done));
  await waitFor(async () => (await listHeldProcesses(socketPath)).processes
    .some((entry) => entry.meta.appSessionId === 'codex-chat-3' && entry.exited !== null));

  const adopted = await adopt('codex-chat-3');
  assert.equal(await adopted.done, null);
  assert.deepEqual(texts(adopted.frames), ['after the command']);
  assert.equal(terminal(adopted.frames)?.exitCode, 0);
  // Collected: the holder no longer lists it.
  await waitFor(async () => !(await listHeldProcesses(socketPath)).processes
    .some((entry) => entry.meta.appSessionId === 'codex-chat-3'));
});
