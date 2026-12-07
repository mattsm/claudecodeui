#!/usr/bin/env node
// cloudcli-holder: owns chat processes (Claude Code, Codex, OpenCode) for
// CloudCLI so they outlive a server restart. It runs as its own service; the server connects to its Unix
// socket, and a server that starts later attaches to the processes again.
//
// Keep this file small and free of dependencies. Every running chat lives in
// this process, so changing it means restarting the holder, and that ends the
// chats. Bump HOLDER_VERSION with every change and PROTOCOL_VERSION with every
// change a server must know about.
//
// Usage: node cloudcli-holder.mjs [SOCKET]   (default: $CLOUDCLI_HOLDER_SOCKET)
//
// Protocol (every frame is one line):
//   The client's first line is a JSON request:
//     {"op":"spawn","v":1,"id":ID,"command":..,"args":[..],"cwd":..,"env":{..},"meta":{..},"input":..}
//       `input` (optional, feature "input"): written to stdin, which is then
//       closed. The process is not released by that, unlike with "end".
//     {"op":"attach","v":1,"id":ID}
//     {"op":"list","v":1}
//     {"op":"kill","v":1,"id":ID,"signal":"SIGTERM"}
//   Holder to client:
//     "N LINE"   line N of the process's stdout (N counts from 1)
//     "#JSON"    {"t":"hello"|"exit"|"error"|"list"|"stderr", ...}
//                hello and list carry "features": the optional parts of the
//                protocol this holder knows.
//   Client to holder, after the request:
//     ">LINE"    one line for the process's stdin
//     "#JSON"    {"t":"ack","n":N} | {"t":"end"} | {"t":"kill","signal":S} | {"t":"meta","meta":{..}}
//
// Stdout lines stay buffered until the client acks them, so a client that dies
// loses nothing: the next one to attach gets every line after the last ack.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const PROTOCOL_VERSION = 1;
const HOLDER_VERSION = '1.1.0';
const FEATURES = ['input'];

const SOCKET_PATH = process.argv[2] || process.env.CLOUDCLI_HOLDER_SOCKET;
// A process nobody attaches to for this long is killed; a server that does not
// come back must not leave its chats running forever.
const ORPHAN_MS = readNumber('CLOUDCLI_HOLDER_ORPHAN_MS', 30 * 60 * 1000);
// A process whose stdin the server closed is on its way out; if the server is
// gone too, nothing else will stop it.
const RELEASED_GRACE_MS = readNumber('CLOUDCLI_HOLDER_RELEASED_GRACE_MS', 30 * 1000);
// Unacked stdout kept per process. Past this the oldest lines are dropped and
// counted in `lost`.
const BUFFER_BYTES = readNumber('CLOUDCLI_HOLDER_BUFFER_BYTES', 64 * 1024 * 1024);
// How long an exited process waits for a client to collect its exit.
const EXITED_KEEP_MS = 10 * 60 * 1000;

function readNumber(name, fallback) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function log(...parts) {
  console.error(`[holder] ${parts.join(' ')}`);
}

if (!SOCKET_PATH) {
  log('no socket path: pass one or set CLOUDCLI_HOLDER_SOCKET');
  process.exit(2);
}

/** @type {Map<string, Held>} */
const held = new Map();

/**
 * @typedef {object} Held
 * @property {string} id
 * @property {import('node:child_process').ChildProcess} child
 * @property {Record<string, unknown>} meta
 * @property {number} startedAt
 * @property {number} nextSeq        number of the next stdout line
 * @property {Array<{n: number, line: string}>} buffer  unacked lines
 * @property {number} bufferBytes
 * @property {number} lost           lines dropped unacked
 * @property {net.Socket | null} client
 * @property {boolean} stdinEnded     the server released the process
 * @property {boolean} stdinClosed    stdin is closed (released, or `input` sent)
 * @property {{code: number | null, signal: string | null} | null} exited
 * @property {NodeJS.Timeout | null} timer
 */

function frame(socket, object) {
  if (socket && !socket.destroyed) {
    socket.write(`#${JSON.stringify(object)}\n`);
  }
}

function summary(entry) {
  return {
    id: entry.id,
    pid: entry.child.pid ?? null,
    meta: entry.meta,
    startedAt: entry.startedAt,
    nextSeq: entry.nextSeq,
    buffered: entry.buffer.length,
    lost: entry.lost,
    attached: Boolean(entry.client),
    stdinEnded: entry.stdinEnded,
    exited: entry.exited,
  };
}

function clearTimer(entry) {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

// Arms the one timer a process without a client has: collect an exit, end a
// released process, or end an orphan.
function armDetachedTimer(entry) {
  clearTimer(entry);
  if (entry.client) {
    return;
  }
  if (entry.exited) {
    entry.timer = setTimeout(() => forget(entry, 'exit never collected'), EXITED_KEEP_MS);
    return;
  }
  const ms = entry.stdinEnded ? RELEASED_GRACE_MS : ORPHAN_MS;
  if (ms === 0 && !entry.stdinEnded) {
    return;
  }
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (!entry.client && !entry.exited) {
      log(entry.id, entry.stdinEnded ? 'released and unattended; killing' : 'orphaned; killing');
      killChild(entry, 'SIGTERM');
    }
  }, ms);
}

function forget(entry, why) {
  clearTimer(entry);
  if (held.get(entry.id) === entry) {
    held.delete(entry.id);
    log(entry.id, 'forgotten:', why);
  }
}

function killChild(entry, signal) {
  if (entry.exited) {
    return;
  }
  try {
    entry.child.kill(signal || 'SIGTERM');
  } catch (error) {
    log(entry.id, 'kill failed', error.message);
  }
  // A CLI that ignores SIGTERM is not left behind.
  const pid = entry.child.pid;
  setTimeout(() => {
    if (!entry.exited && pid) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  }, 5000).unref();
}

function pushLine(entry, line) {
  const n = entry.nextSeq;
  entry.nextSeq += 1;
  entry.buffer.push({ n, line });
  entry.bufferBytes += line.length;
  while (entry.bufferBytes > BUFFER_BYTES && entry.buffer.length > 1) {
    const dropped = entry.buffer.shift();
    entry.bufferBytes -= dropped.line.length;
    entry.lost += 1;
  }
  if (entry.client && !entry.client.destroyed) {
    entry.client.write(`${n} ${line}\n`);
  }
}

function ack(entry, n) {
  while (entry.buffer.length > 0 && entry.buffer[0].n <= n) {
    entry.bufferBytes -= entry.buffer.shift().line.length;
  }
}

function attachClient(entry, socket) {
  if (entry.client && entry.client !== socket) {
    log(entry.id, 'replacing client');
    entry.client.destroy();
  }
  entry.client = socket;
  clearTimer(entry);
  frame(socket, {
    t: 'hello', v: PROTOCOL_VERSION, holder: HOLDER_VERSION, features: FEATURES, ...summary(entry),
  });
  for (const { n, line } of entry.buffer) {
    socket.write(`${n} ${line}\n`);
  }
  if (entry.exited) {
    frame(socket, { t: 'exit', ...entry.exited });
    socket.end();
    forget(entry, 'exit collected');
  }
}

function startProcess(request, socket) {
  if (typeof request.id !== 'string' || !request.id || held.has(request.id)) {
    frame(socket, { t: 'error', message: 'spawn needs a new id' });
    socket.end();
    return;
  }
  if (typeof request.command !== 'string' || !Array.isArray(request.args)) {
    frame(socket, { t: 'error', message: 'spawn needs command and args' });
    socket.end();
    return;
  }
  let child;
  try {
    child = spawn(request.command, request.args.map(String), {
      cwd: typeof request.cwd === 'string' ? request.cwd : undefined,
      env: request.env && typeof request.env === 'object' ? request.env : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    // E2BIG, ENOMEM, a bad cwd: spawn throws instead of emitting 'error'.
    log(request.id, 'spawn failed', error.message);
    frame(socket, { t: 'error', message: error.message, code: error.code ?? null });
    socket.end();
    return null;
  }
  if (!child.stdin || !child.stdout || !child.stderr) {
    // EMFILE/ENFILE: no pipes, and the error is emitted later.
    child.once('error', (error) => {
      log(request.id, 'spawn failed', error.message);
      frame(socket, { t: 'error', message: error.message, code: error.code ?? null });
      socket.end();
    });
    return null;
  }
  /** @type {Held} */
  const entry = {
    id: request.id,
    child,
    meta: request.meta && typeof request.meta === 'object' ? { ...request.meta } : {},
    startedAt: Date.now(),
    nextSeq: 1,
    buffer: [],
    bufferBytes: 0,
    lost: 0,
    client: null,
    stdinEnded: false,
    stdinClosed: false,
    exited: null,
    timer: null,
  };
  held.set(entry.id, entry);
  log(entry.id, 'spawned pid', child.pid ?? '?');

  let partial = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    partial += chunk;
    let newline = partial.indexOf('\n');
    while (newline >= 0) {
      pushLine(entry, partial.slice(0, newline));
      partial = partial.slice(newline + 1);
      newline = partial.indexOf('\n');
    }
  });
  child.stdout.on('end', () => {
    if (partial) {
      pushLine(entry, partial);
      partial = '';
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => frame(entry.client, { t: 'stderr', d: chunk }));
  child.stdin.on('error', () => { /* the process has exited; its exit is reported */ });
  if (typeof request.input === 'string') {
    entry.stdinClosed = true;
    child.stdin.end(request.input);
  }
  child.on('error', (error) => {
    log(entry.id, 'process error', error.message);
    if (!child.pid) {
      // Never started: there is no exit to wait for.
      frame(entry.client, { t: 'error', message: error.message, code: error.code ?? null });
      entry.exited = { code: null, signal: null };
      entry.client?.end();
      forget(entry, 'spawn failed');
    }
  });
  // `close` comes after stdout has ended, so the exit frame follows the last line.
  child.on('close', (code, signal) => {
    if (entry.exited) {
      return;
    }
    entry.exited = { code, signal };
    log(entry.id, 'exited', code, signal ?? '');
    if (entry.client && !entry.client.destroyed) {
      frame(entry.client, { t: 'exit', code, signal });
      entry.client.end();
      forget(entry, 'exit delivered');
    } else {
      armDetachedTimer(entry);
    }
  });

  attachClient(entry, socket);
  return entry;
}

function handleClientFrame(entry, socket, line) {
  if (entry.client !== socket) {
    return;
  }
  if (line.startsWith('>')) {
    if (!entry.stdinClosed && !entry.exited) {
      entry.child.stdin.write(`${line.slice(1)}\n`);
    }
    return;
  }
  if (!line.startsWith('#')) {
    return;
  }
  let message;
  try {
    message = JSON.parse(line.slice(1));
  } catch {
    return;
  }
  switch (message?.t) {
    case 'ack':
      if (Number.isInteger(message.n)) ack(entry, message.n);
      return;
    case 'end':
      if (!entry.stdinEnded) {
        entry.stdinEnded = true;
        if (!entry.stdinClosed) {
          entry.stdinClosed = true;
          entry.child.stdin.end();
        }
      }
      return;
    case 'kill':
      killChild(entry, typeof message.signal === 'string' ? message.signal : 'SIGTERM');
      return;
    case 'meta':
      if (message.meta && typeof message.meta === 'object') Object.assign(entry.meta, message.meta);
      return;
    default:
  }
}

function handleRequest(request, socket) {
  if (request?.v !== PROTOCOL_VERSION) {
    frame(socket, { t: 'error', message: `protocol ${PROTOCOL_VERSION} only`, v: PROTOCOL_VERSION, holder: HOLDER_VERSION });
    socket.end();
    return null;
  }
  switch (request.op) {
    case 'list':
      frame(socket, {
        t: 'list', v: PROTOCOL_VERSION, holder: HOLDER_VERSION, features: FEATURES, pid: process.pid,
        processes: Array.from(held.values(), summary),
      });
      socket.end();
      return null;
    case 'kill': {
      const entry = held.get(request.id);
      if (entry) killChild(entry, typeof request.signal === 'string' ? request.signal : 'SIGTERM');
      frame(socket, { t: 'killed', found: Boolean(entry) });
      socket.end();
      return null;
    }
    case 'spawn':
      return startProcess(request, socket) ?? null;
    case 'attach': {
      const entry = held.get(request.id);
      if (!entry) {
        frame(socket, { t: 'error', message: `no process ${request.id}` });
        socket.end();
        return null;
      }
      attachClient(entry, socket);
      return entry.exited ? null : entry;
    }
    default:
      frame(socket, { t: 'error', message: `unknown op ${request.op}` });
      socket.end();
      return null;
  }
}

const server = net.createServer((socket) => {
  socket.setEncoding('utf8');
  let pending = '';
  let requestSeen = false;
  let entry = null;
  socket.on('data', (chunk) => {
    pending += chunk;
    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
      if (!requestSeen) {
        requestSeen = true;
        let request = null;
        try { request = JSON.parse(line); } catch { /* answered below */ }
        entry = handleRequest(request, socket);
      } else if (entry) {
        handleClientFrame(entry, socket, line);
      }
    }
  });
  socket.on('close', () => {
    if (entry && entry.client === socket) {
      entry.client = null;
      armDetachedTimer(entry);
    }
  });
  socket.on('error', () => { /* close follows */ });
});

function shutdown(signal) {
  log('stopping on', signal, 'with', held.size, 'process(es)');
  for (const entry of held.values()) killChild(entry, 'SIGTERM');
  server.close();
  setTimeout(() => process.exit(0), held.size ? 3000 : 0).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
// One bad request must not end every chat the holder keeps. Before the holder
// listens there is nothing to keep, and a failed start must exit non-zero so
// systemd restarts it.
process.on('uncaughtException', (error) => {
  log('uncaught exception:', error?.stack ?? String(error));
  if (!server.listening) {
    process.exit(1);
  }
});
process.on('SIGINT', () => shutdown('SIGINT'));

// A live socket means another holder owns it; a stale one is left from a crash.
const probe = net.connect(SOCKET_PATH);
probe.on('connect', () => {
  log('another holder is listening on', SOCKET_PATH);
  process.exit(1);
});
probe.on('error', () => {
  fs.mkdirSync(path.dirname(SOCKET_PATH), { recursive: true, mode: 0o700 });
  try { fs.unlinkSync(SOCKET_PATH); } catch { /* none */ }
  const previousUmask = process.umask(0o177);
  server.listen(SOCKET_PATH, () => {
    process.umask(previousUmask);
    log(`v${HOLDER_VERSION} (protocol ${PROTOCOL_VERSION}) listening on ${SOCKET_PATH}`);
  });
});
