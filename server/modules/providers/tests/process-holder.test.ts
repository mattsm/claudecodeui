import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createHeldProcess,
  listHeldProcesses,
  type HeldProcess,
} from '@/modules/providers/shared/process-holder/process-holder.client.js';

/**
 * The process holder keeps a Claude Code process running while the server
 * that started it goes away, and hands it to the next server. These run the
 * real holder script against a stand-in CLI and check the protocol: numbered
 * output, replay from the last ack, stdin, kill, metadata and the timers that
 * end processes nobody comes back for.
 */

const HOLDER_SCRIPT = path.resolve('scripts/holder/cloudcli-holder.mjs');

// Answers each stdin line with `{"echo": LINE}`; "burst N" prints N numbered
// lines; "emit X" prints X; after "stubborn" it no longer exits when stdin ends.
const FAKE_CLI = `
let buffered = '';
let stubborn = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let nl;
  while ((nl = buffered.indexOf('\\n')) >= 0) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    const burst = /^burst (\\d+)$/.exec(line);
    const later = /^exit-later (\\d+)$/.exec(line);
    const emitLater = /^emit-later (\\d+) (.*)$/.exec(line);
    if (emitLater) {
      setTimeout(() => process.stdout.write(emitLater[2] + '\\n'), Number(emitLater[1]));
    } else if (line.startsWith('emit ')) {
      process.stdout.write(line.slice(5) + '\\n');
    } else if (later) {
      process.stderr.write('exiting soon\\n');
      setTimeout(() => { process.stdout.write('{"bye":true}\\n'); process.exit(0); }, Number(later[1]));
    } else if (line === 'stubborn') {
      stubborn = true;
    } else if (burst) {
      for (let i = 1; i <= Number(burst[1]); i += 1) process.stdout.write(JSON.stringify({ n: i }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ echo: line }) + '\\n');
      process.stderr.write('saw ' + line + '\\n');
    }
  }
});
process.stdin.on('end', () => { if (!stubborn) process.exit(0); });
setInterval(() => {}, 1000);
`;

type Harness = {
  dir: string;
  socket: string;
  cli: string;
  holder: ChildProcess;
};

async function withHolder(env: NodeJS.ProcessEnv, runTest: (harness: Harness) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'holder-test-'));
  const socket = path.join(dir, 'run', 'holder.sock');
  const cli = path.join(dir, 'fake-cli.cjs');
  await writeFile(cli, FAKE_CLI);
  const holder = spawn(process.execPath, [HOLDER_SCRIPT, socket], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    await waitFor(async () => {
      try {
        await listHeldProcesses(socket, 500);
        return true;
      } catch {
        return false;
      }
    });
    await runTest({ dir, socket, cli, holder });
  } finally {
    holder.kill('SIGTERM');
    await new Promise((resolve) => { holder.once('exit', resolve); setTimeout(resolve, 5000); });
    await rm(dir, { recursive: true, force: true });
  }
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

function collectStdout(process: HeldProcess): string[] {
  const lines: string[] = [];
  let partial = '';
  process.stdout.setEncoding('utf8');
  process.stdout.on('data', (chunk: string) => {
    partial += chunk;
    let newline = partial.indexOf('\n');
    while (newline >= 0) {
      lines.push(partial.slice(0, newline));
      partial = partial.slice(newline + 1);
      newline = partial.indexOf('\n');
    }
  });
  return lines;
}

function spawnFake(harness: Harness, id: string, meta: Record<string, unknown> = {}, onStderr?: (data: string) => void) {
  return createHeldProcess(harness.socket, {
    op: 'spawn',
    id,
    spawn: {
      command: process.execPath,
      args: [harness.cli],
      cwd: harness.dir,
      env: { PATH: process.env.PATH },
      signal: new AbortController().signal,
    },
    meta,
  }, { onStderr });
}

/** Drops the connection the way a dying server does: no kill, no stdin end. */
function dropConnection(held: HeldProcess): void {
  (held as unknown as { socket: { destroy(): void } }).socket.destroy();
}

test('a held process answers on stdin and stdout, and forwards stderr', async () => {
  await withHolder({}, async (harness) => {
    const stderr: string[] = [];
    const held = spawnFake(harness, 'p1', { appSessionId: 'chat-1' }, (data) => stderr.push(data));
    const lines = collectStdout(held);
    held.stdin.write('{"hello":1}\n');
    await waitFor(() => lines.length === 1);
    assert.deepEqual(JSON.parse(lines[0]), { echo: '{"hello":1}' });
    await waitFor(() => stderr.join('').includes('saw {"hello":1}'));
    assert.ok(held.pid && held.pid > 0);

    const { processes } = await listHeldProcesses(harness.socket);
    assert.equal(processes.length, 1);
    assert.equal(processes[0].id, 'p1');
    assert.equal(processes[0].attached, true);
    assert.deepEqual(processes[0].meta, { appSessionId: 'chat-1' });

    const exited = new Promise<[number | null, string | null]>((resolve) => held.once('exit', (code, signal) => resolve([code, signal])));
    held.stdin.end();
    assert.deepEqual(await exited, [0, null]);
    await waitFor(async () => (await listHeldProcesses(harness.socket)).processes.length === 0);
  });
});

test('a new client gets every line the last one did not ack, once and in order', async () => {
  await withHolder({}, async (harness) => {
    const first = spawnFake(harness, 'p2', { turnActive: true });
    const firstLines = collectStdout(first);
    first.stdin.write('burst 3\n');
    await waitFor(() => firstLines.length === 3);
    // Give the acks for the first three lines time to reach the holder.
    await waitFor(async () => (await listHeldProcesses(harness.socket)).processes[0]?.buffered === 0);

    first.updateMeta({ turnActive: false, tasks: [{ taskId: 't1' }] });
    // The server dies; the process keeps writing while nobody is attached.
    dropConnection(first);
    await waitFor(async () => (await listHeldProcesses(harness.socket)).processes[0]?.attached === false);
    const { processes: [summary] } = await listHeldProcesses(harness.socket);
    assert.deepEqual(summary.meta, { turnActive: false, tasks: [{ taskId: 't1' }] });

    const second = createHeldProcess(harness.socket, { op: 'attach', id: 'p2' });
    const secondLines = collectStdout(second);
    second.stdin.write('burst 2000\n');
    await waitFor(() => secondLines.length === 2000);
    // Dies again with lines in flight; the third client still sees each line once.
    dropConnection(second);
    await waitFor(async () => (await listHeldProcesses(harness.socket)).processes[0]?.attached === false);
    const { processes: [afterSecond] } = await listHeldProcesses(harness.socket);
    assert.equal(afterSecond.nextSeq, 2004);

    const third = createHeldProcess(harness.socket, { op: 'attach', id: 'p2' });
    const thirdLines = collectStdout(third);
    third.stdin.write('after\n');
    await waitFor(() => thirdLines.some((line) => line.includes('"echo":"after"')));
    const numbers = [...secondLines, ...thirdLines]
      .map((line) => JSON.parse(line) as { n?: number })
      .filter((line) => typeof line.n === 'number')
      .map((line) => line.n);
    // Lines the second client received but never acked are sent again, so the
    // union holds every line; none of the third client's lines repeat.
    assert.equal(new Set(numbers).size, 2000);
    const thirdNumbers = thirdLines.map((line) => JSON.parse(line) as { n?: number }).filter((line) => typeof line.n === 'number');
    assert.equal(new Set(thirdNumbers.map((line) => line.n)).size, thirdNumbers.length);

    const exited = new Promise((resolve) => third.once('exit', resolve));
    assert.equal(third.kill('SIGTERM'), true);
    await exited;
    assert.equal(third.killed, true);
  });
});

test('output written while no server is attached is sent to the next one', async () => {
  await withHolder({}, async (harness) => {
    const first = spawnFake(harness, 'p3');
    const firstLines = collectStdout(first);
    first.stdin.write('ping\n');
    await waitFor(() => firstLines.length === 1);
    // Queue a burst and drop the connection before the output can arrive.
    first.stdin.write('burst 50\n');
    dropConnection(first);
    await waitFor(async () => ((await listHeldProcesses(harness.socket)).processes[0]?.buffered ?? 0) >= 50);

    const second = createHeldProcess(harness.socket, { op: 'attach', id: 'p3' });
    const secondLines = collectStdout(second);
    await waitFor(() => secondLines.length >= 50);
    assert.deepEqual(JSON.parse(secondLines.at(-1)!), { n: 50 });
    second.stdin.end();
    await new Promise((resolve) => second.once('exit', resolve));
  });
});

test('a process that exits while unattended reports its exit to the next client', async () => {
  await withHolder({}, async (harness) => {
    const stderr: string[] = [];
    const first = spawnFake(harness, 'p4', {}, (data) => stderr.push(data));
    const firstLines = collectStdout(first);
    first.stdin.write('burst 1\n');
    await waitFor(() => firstLines.length === 1);
    first.stdin.write('exit-later 300\n');
    await waitFor(() => stderr.join('').includes('exiting soon'));
    dropConnection(first);
    await waitFor(async () => Boolean((await listHeldProcesses(harness.socket)).processes[0]?.exited));

    const second = createHeldProcess(harness.socket, { op: 'attach', id: 'p4' });
    const lines = collectStdout(second);
    const [code] = await new Promise<[number | null]>((resolve) => second.once('exit', (exitCode) => resolve([exitCode])));
    assert.equal(code, 0);
    // Line 1 was acked before the drop; only the line written in the gap comes again.
    assert.deepEqual(lines, ['{"bye":true}']);
    await waitFor(async () => (await listHeldProcesses(harness.socket)).processes.length === 0);
  });
});

test('the holder ends a released process, and an orphan, once nobody is attached', async () => {
  await withHolder({ CLOUDCLI_HOLDER_RELEASED_GRACE_MS: '200', CLOUDCLI_HOLDER_ORPHAN_MS: '400' }, async (harness) => {
    const released = spawnFake(harness, 'released');
    const releasedLines = collectStdout(released);
    released.stdin.write('stubborn\n');
    released.stdin.write('ping\n');
    await waitFor(() => releasedLines.length === 1);
    released.stdin.end();
    await waitFor(async () => Boolean((await listHeldProcesses(harness.socket)).processes.find((entry) => entry.id === 'released')?.stdinEnded));
    dropConnection(released);

    const orphan = spawnFake(harness, 'orphan');
    collectStdout(orphan);
    await waitFor(() => orphan.pid !== null);
    dropConnection(orphan);

    await waitFor(async () => {
      const { processes } = await listHeldProcesses(harness.socket);
      return ['released', 'orphan'].every((id) => processes.find((entry) => entry.id === id)?.exited);
    });
    const { processes } = await listHeldProcesses(harness.socket);
    // SIGTERM, not a clean exit: the holder ended them.
    assert.equal(processes.find((entry) => entry.id === 'released')?.exited?.signal, 'SIGTERM');
    assert.equal(processes.find((entry) => entry.id === 'orphan')?.exited?.signal, 'SIGTERM');
  });
});

test('attaching to a process the holder does not have fails', async () => {
  await withHolder({}, async (harness) => {
    const held = createHeldProcess(harness.socket, { op: 'attach', id: 'missing' });
    const error = await new Promise<Error>((resolve) => held.once('error', resolve));
    assert.match(error.message, /no process missing/);
  });
});

test('a spawn that throws fails only its own request, and the holder keeps the others', async () => {
  await withHolder({}, async (harness) => {
    const survivor = spawnFake(harness, 'survivor');
    const survivorLines = collectStdout(survivor);
    survivor.stdin.write('ping\n');
    await waitFor(() => survivorLines.length === 1);

    // A NUL byte in an argument makes spawn() throw instead of emitting 'error'.
    const broken = createHeldProcess(harness.socket, {
      op: 'spawn',
      id: 'broken',
      spawn: {
        command: process.execPath,
        args: [harness.cli, 'bad\u0000arg'],
        cwd: harness.dir,
        env: { PATH: process.env.PATH },
        signal: new AbortController().signal,
      },
      meta: {},
    });
    const error = await new Promise<Error>((resolve) => broken.once('error', resolve));
    assert.ok(error.message.length > 0);

    const { processes } = await listHeldProcesses(harness.socket);
    assert.deepEqual(processes.map((entry) => entry.id), ['survivor']);
    survivor.stdin.write('still here\n');
    await waitFor(() => survivorLines.length === 2);
    survivor.stdin.end();
    await new Promise((resolve) => survivor.once('exit', resolve));
  });
});

test('an elicitation nobody answered is handed to the next server, and an answer clears it', async () => {
  await withHolder({}, async (harness) => {
    const request = JSON.stringify({
      type: 'control_request',
      request_id: 'elicit-1',
      request: { subtype: 'elicitation', mcp_server_name: 'asks', message: 'Pick one' },
    });
    const first = spawnFake(harness, 'p-elicit');
    const firstLines = collectStdout(first);
    first.stdin.write(`emit ${request}\n`);
    await waitFor(() => firstLines.some((line) => line === request));
    await waitFor(async () => {
      const [entry] = (await listHeldProcesses(harness.socket)).processes;
      return Array.isArray(entry?.meta.openElicitations) && entry.meta.openElicitations.length === 1;
    });
    dropConnection(first);
    await waitFor(async () => (await listHeldProcesses(harness.socket)).processes[0]?.attached === false);

    const [entry] = (await listHeldProcesses(harness.socket)).processes;
    const second = createHeldProcess(harness.socket, { op: 'attach', id: 'p-elicit' }, {
      openElicitations: entry.meta.openElicitations as string[],
    });
    const secondLines = collectStdout(second);
    await waitFor(() => secondLines.length >= 1);
    // Handed over once, even though the holder may replay the same line.
    assert.equal(secondLines.filter((line) => line === request).length, 1);

    second.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'elicit-1', response: { action: 'decline' } } })}\n`);
    await waitFor(async () => {
      const [after] = (await listHeldProcesses(harness.socket)).processes;
      return Array.isArray(after?.meta.openElicitations) && after.meta.openElicitations.length === 0;
    });
    second.stdin.end();
    await new Promise((resolve) => second.once('exit', resolve));
  });
});

test('a holder that cannot start exits with an error, so systemd starts it again', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'holder-fail-'));
  try {
    // The socket's directory cannot be made: its parent is a file.
    await writeFile(path.join(dir, 'file'), '');
    const holder = spawn(process.execPath, [HOLDER_SCRIPT, path.join(dir, 'file', 'run', 'holder.sock')], { stdio: 'ignore' });
    const code = await new Promise<number | null>((resolve) => holder.once('exit', (exitCode) => resolve(exitCode)));
    assert.equal(code, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an elicitation the CLI cancelled while no server was attached is not handed over', async () => {
  await withHolder({}, async (harness) => {
    const request = JSON.stringify({
      type: 'control_request',
      request_id: 'elicit-2',
      request: { subtype: 'elicitation', mcp_server_name: 'asks', message: 'Pick one' },
    });
    const cancel = JSON.stringify({ type: 'control_cancel_request', request_id: 'elicit-2' });
    const stderr: string[] = [];
    const first = spawnFake(harness, 'p-cancel', {}, (data) => stderr.push(data));
    const firstLines = collectStdout(first);
    first.stdin.write(`emit ${request}\n`);
    await waitFor(() => firstLines.includes(request));
    first.stdin.write(`emit-later 300 ${cancel}\n`);
    await waitFor(async () => {
      const [entry] = (await listHeldProcesses(harness.socket)).processes;
      return Array.isArray(entry?.meta.openElicitations) && entry.meta.openElicitations.length === 1;
    });
    dropConnection(first);
    // The MCP server gave up while nobody was attached.
    await waitFor(async () => ((await listHeldProcesses(harness.socket)).processes[0]?.buffered ?? 0) >= 1);

    const [entry] = (await listHeldProcesses(harness.socket)).processes;
    const second = createHeldProcess(harness.socket, { op: 'attach', id: 'p-cancel' }, {
      openElicitations: entry.meta.openElicitations as string[],
    });
    const secondLines = collectStdout(second);
    await waitFor(() => secondLines.includes(cancel));
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(secondLines.includes(request), false);
    await waitFor(async () => {
      const [after] = (await listHeldProcesses(harness.socket)).processes;
      return Array.isArray(after?.meta.openElicitations) && after.meta.openElicitations.length === 0;
    });
    second.stdin.end();
    await new Promise((resolve) => second.once('exit', resolve));
  });
});

test('input is written to stdin and closed, without releasing the process', async () => {
  await withHolder({ CLOUDCLI_HOLDER_RELEASED_GRACE_MS: '100' }, async (harness) => {
    const listed = await listHeldProcesses(harness.socket);
    assert.ok(listed.features.includes('input'));

    const first = createHeldProcess(harness.socket, {
      op: 'spawn',
      id: 'p-input',
      spawn: { command: process.execPath, args: [harness.cli], cwd: harness.dir, env: { PATH: process.env.PATH } },
      meta: { provider: 'codex' },
      input: 'stubborn\nemit-later 400 {"late":1}\n',
    });
    collectStdout(first);
    await waitFor(async () => (await listHeldProcesses(harness.socket)).processes[0]?.pid !== null);
    dropConnection(first);

    // Longer than the released grace: a released process would be gone by now.
    await new Promise((resolve) => { setTimeout(resolve, 600); });
    const [entry] = (await listHeldProcesses(harness.socket)).processes;
    assert.equal(entry.stdinEnded, false);
    assert.equal(entry.exited, null);

    const second = createHeldProcess(harness.socket, { op: 'attach', id: 'p-input' });
    const lines = collectStdout(second);
    await waitFor(() => lines.length === 1);
    assert.deepEqual(JSON.parse(lines[0]), { late: 1 });
    second.kill('SIGTERM');
    await new Promise((resolve) => second.once('exit', resolve));
  });
});
