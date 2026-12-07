/**
 * Client of the process holder (scripts/holder/cloudcli-holder.mjs).
 *
 * With CLOUDCLI_HOLDER_SOCKET set, a chat's CLI process (Claude Code, `codex
 * exec`, `opencode serve`) is started by the holder, a separate service,
 * instead of as a child of this server. The runtime talks to it through a
 * socket-backed stand-in for the child process, so the process keeps running
 * when the server stops, and the next server attaches to it again.
 */

import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough, Writable } from 'node:stream';

import type { SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';

import type { AnyRecord, HeldProcessSummary } from '@/shared/types.js';

/** Protocol version this server speaks; the holder refuses any other. */
const HOLDER_PROTOCOL_VERSION = 1;

/** How long a `list` request may take before the holder counts as down. */
const HOLDER_LIST_TIMEOUT_MS = 2000;

// Set as this server exits. The SDK kills every process it spawned from its
// own `exit` handler; for a held process that must only drop the connection,
// or a restart would end every chat. Registered when this module loads, which
// is before the SDK spawns anything, so it runs before the SDK's handler.
let serverExiting = false;
process.once('exit', () => {
  serverExiting = true;
});

/**
 * The holder socket from CLOUDCLI_HOLDER_SOCKET, or null when the holder is off.
 * Used by the Claude, Codex and OpenCode runtimes for every chat run and at startup.
 */
export function readHolderSocketPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.CLOUDCLI_HOLDER_SOCKET?.trim();
  return value ? value : null;
}

/**
 * Asks the holder for every process it holds. Rejects when the holder cannot
 * be reached or answers with another protocol version. Used by the runtimes
 * to adopt held processes at startup and to check the holder is up before a
 * run spawns through it. `features` lists the optional protocol parts the
 * holder knows (`input`); a holder older than 1.1.0 reports none.
 */
export function listHeldProcesses(
  socketPath: string,
  timeoutMs = HOLDER_LIST_TIMEOUT_MS,
): Promise<HeldProcessList> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let received = '';
    let settled = false;
    const finish = (error: Error | null, value?: HeldProcessList) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) {
        reject(error);
      } else {
        resolve(value!);
      }
    };
    const timer = setTimeout(() => finish(new Error('The process holder did not answer.')), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ op: 'list', v: HOLDER_PROTOCOL_VERSION })}\n`);
    });
    socket.on('data', (chunk: string) => {
      received += chunk;
      const newline = received.indexOf('\n');
      if (newline < 0) {
        return;
      }
      const line = received.slice(0, newline);
      try {
        const answer = JSON.parse(line.slice(1)) as AnyRecord;
        if (answer.t !== 'list') {
          finish(new Error(String(answer.message ?? 'The process holder refused the request.')));
          return;
        }
        finish(null, {
          holderVersion: String(answer.holder ?? ''),
          features: Array.isArray(answer.features)
            ? answer.features.filter((feature: unknown): feature is string => typeof feature === 'string')
            : [],
          processes: Array.isArray(answer.processes) ? answer.processes as HeldProcessSummary[] : [],
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.on('error', (error) => finish(error));
    socket.on('close', () => finish(new Error('The process holder closed the connection.')));
  });
}

type HeldProcessList = { holderVersion: string; features: string[]; processes: HeldProcessSummary[] };

/**
 * `listHeldProcesses` for startup adoption: read once, so a busy event loop or
 * a slow holder gets more than one chance; a failure here leaves every held
 * chat without a server.
 */
export async function listHeldProcessesForAdoption(socketPath: string): Promise<HeldProcessSummary[]> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return (await listHeldProcesses(socketPath, 5000)).processes;
    } catch (error) {
      if (attempt >= 3) {
        throw error;
      }
      await new Promise((resolve) => { setTimeout(resolve, attempt * 1000); });
    }
  }
}

/**
 * Asks the holder to end one process (SIGTERM, then SIGKILL after 5 s).
 * Resolves whether the holder had it. Used by the runtimes when a new turn
 * starts for a chat whose held process no server took over.
 */
export function killHeldProcess(socketPath: string, id: string, timeoutMs = HOLDER_LIST_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let received = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('The process holder did not answer.'));
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ op: 'kill', v: HOLDER_PROTOCOL_VERSION, id, signal: 'SIGTERM' })}\n`);
    });
    socket.on('data', (chunk: string) => {
      received += chunk;
      const newline = received.indexOf('\n');
      if (newline < 0) {
        return;
      }
      clearTimeout(timer);
      socket.destroy();
      try {
        resolve(Boolean((JSON.parse(received.slice(1, newline)) as AnyRecord).found));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** What the holder starts. The Claude SDK's `SpawnOptions` has this shape. */
export type HeldSpawnOptions = {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
};

type HeldProcessRequest =
  | {
    op: 'spawn';
    id: string;
    spawn: HeldSpawnOptions;
    meta: AnyRecord;
    /**
     * Written to stdin by the holder, which then closes it, without counting
     * the process as released (holder feature `input`). For a CLI that reads
     * its whole prompt from stdin, such as `codex exec`.
     */
    input?: string;
  }
  | { op: 'attach'; id: string };

type HeldProcessHooks = {
  /** Receives the process's stderr, which the SDK only reads from its own spawn. */
  onStderr?: (data: string) => void;
  /**
   * Elicitation requests the previous server had not answered (its
   * `openElicitations` meta). The SDK does not ask for these again on its
   * own, so they are handed to it first, as if the CLI had just sent them.
   */
  openElicitations?: string[];
};

/** The request id of an MCP elicitation the CLI sends, or null for any other line. */
function readElicitationRequestId(line: string): string | null {
  if (!line.includes('"elicitation"') || !line.includes('"control_request"')) {
    return null;
  }
  try {
    const message = JSON.parse(line) as AnyRecord;
    return message.type === 'control_request' && message.request?.subtype === 'elicitation'
      && typeof message.request_id === 'string'
      ? message.request_id
      : null;
  } catch {
    return null;
  }
}

/** The request id a control response or cancel line settles, or null. */
function readSettledRequestId(line: string): string | null {
  if (!line.includes('"control_response"') && !line.includes('"control_cancel_request"')) {
    return null;
  }
  try {
    const message = JSON.parse(line) as AnyRecord;
    const id = message.type === 'control_response' ? message.response?.request_id
      : message.type === 'control_cancel_request' ? message.request_id
        : null;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

/**
 * A process held by the holder, shaped as the Claude SDK's `SpawnedProcess`.
 * The Claude runtime returns it from the SDK's `spawnClaudeCodeProcess`
 * option; the Codex and OpenCode runtimes read its `stdout` themselves. Either
 * for a new process (`spawn`) or one an earlier server started (`attach`).
 * The elicitation bookkeeping below only ever matches Claude's control lines.
 *
 * The holder numbers each stdout line and keeps it until it is acked, so a
 * server that dies mid-stream loses nothing: the next one is sent every line
 * after the last ack. Lines are acked once they are handed to the SDK.
 */
export class HeldProcess extends EventEmitter implements SpawnedProcess {
  readonly id: string;
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  /** The CLI's pid, once the holder has said it. */
  pid: number | null = null;

  private readonly socket: net.Socket;
  private readonly hooks: HeldProcessHooks;
  private received = '';
  private stdinPartial = '';
  private lastSeq = 0;
  private ackScheduled = false;
  private exited = false;
  // Elicitation requests the CLI sent that nothing has answered yet, by id.
  private readonly openElicitations = new Map<string, string>();
  // Stored ones still to hand to the SDK, once the holder's replay is read:
  // a cancel or an exit in that replay withdraws them first.
  private readonly handover = new Map<string, string>();
  // The last line the holder replays on attach; set by its hello.
  private replayEnd: number | null = null;

  constructor(socketPath: string, request: HeldProcessRequest, hooks: HeldProcessHooks = {}) {
    super();
    this.id = request.id;
    this.hooks = hooks;
    this.socket = net.connect(socketPath);
    this.socket.setEncoding('utf8');
    // Written before the connection is up: net queues it, and the request has
    // to be the first line the holder reads.
    const header = request.op === 'spawn'
      ? {
        op: 'spawn',
        v: HOLDER_PROTOCOL_VERSION,
        id: request.id,
        command: request.spawn.command,
        args: request.spawn.args,
        cwd: request.spawn.cwd,
        env: request.spawn.env,
        meta: request.meta,
        ...(request.input !== undefined ? { input: request.input } : {}),
      }
      : { op: 'attach', v: HOLDER_PROTOCOL_VERSION, id: request.id };
    this.socket.write(`${JSON.stringify(header)}\n`);

    this.stdin = new Writable({
      decodeStrings: false,
      write: (chunk: unknown, _encoding, callback) => {
        this.writeInput(typeof chunk === 'string' ? chunk : String(chunk));
        callback();
      },
      final: (callback) => {
        if (this.stdinPartial) {
          this.writeInput('\n');
        }
        this.sendControl({ t: 'end' });
        callback();
      },
    });

    for (const line of hooks.openElicitations ?? []) {
      const id = readElicitationRequestId(line);
      if (id) {
        this.openElicitations.set(id, line);
        this.handover.set(id, line);
      }
    }
    this.socket.on('data', (chunk: string) => this.readFrames(chunk));
    this.socket.on('error', (error) => {
      if (!this.exited && this.lastSeq === 0 && this.pid === null) {
        this.emit('error', error);
      }
    });
    this.socket.on('close', () => {
      if (!this.exited && !serverExiting) {
        // The holder went away without reporting an exit, and the process with it.
        this.finish(null, 'SIGKILL');
      }
    });
    if (request.op === 'spawn' && request.spawn.signal) {
      request.spawn.signal.addEventListener('abort', () => this.kill('SIGTERM'), { once: true });
    }
  }

  /** Stores state on the holder that the next server reads when it adopts this process. */
  updateMeta(meta: AnyRecord): void {
    this.sendControl({ t: 'meta', meta });
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.exited) {
      return false;
    }
    this.killed = true;
    if (serverExiting) {
      // Leave the process running for the next server.
      this.socket.destroy();
      return true;
    }
    this.sendControl({ t: 'kill', signal });
    return true;
  }

  private writeInput(text: string): void {
    this.stdinPartial += text;
    let newline = this.stdinPartial.indexOf('\n');
    while (newline >= 0) {
      const line = this.stdinPartial.slice(0, newline);
      this.stdinPartial = this.stdinPartial.slice(newline + 1);
      if (!this.socket.destroyed) {
        this.socket.write(`>${line}\n`);
      }
      const settled = readSettledRequestId(line);
      if (settled && this.openElicitations.delete(settled)) {
        this.publishOpenElicitations();
      }
      newline = this.stdinPartial.indexOf('\n');
    }
  }

  private sendControl(message: AnyRecord): void {
    if (!this.socket.destroyed) {
      this.socket.write(`#${JSON.stringify(message)}\n`);
    }
  }

  private readFrames(chunk: string): void {
    this.received += chunk;
    let newline = this.received.indexOf('\n');
    while (newline >= 0) {
      const line = this.received.slice(0, newline);
      this.received = this.received.slice(newline + 1);
      this.readFrame(line);
      newline = this.received.indexOf('\n');
    }
    this.scheduleAck();
  }

  private readFrame(line: string): void {
    if (line.startsWith('#')) {
      let message: AnyRecord;
      try {
        message = JSON.parse(line.slice(1)) as AnyRecord;
      } catch {
        return;
      }
      this.readControl(message);
      return;
    }
    const space = line.indexOf(' ');
    const seq = Number(line.slice(0, space));
    if (space <= 0 || !Number.isInteger(seq)) {
      return;
    }
    // A line this connection already passed on (the holder replays from its last ack).
    if (seq <= this.lastSeq) {
      return;
    }
    this.lastSeq = seq;
    const output = line.slice(space + 1);
    const elicitationId = readElicitationRequestId(output);
    if (elicitationId) {
      if (this.handover.delete(elicitationId)) {
        // The replay brings the request itself; pass it on once, below.
      } else if (this.openElicitations.has(elicitationId)) {
        return;
      } else {
        this.openElicitations.set(elicitationId, output);
        this.publishOpenElicitations();
      }
    } else {
      const cancelled = readSettledRequestId(output);
      if (cancelled) {
        this.handover.delete(cancelled);
        if (this.openElicitations.delete(cancelled)) {
          this.publishOpenElicitations();
        }
      }
    }
    this.stdout.write(`${output}\n`);
    if (this.replayEnd !== null && seq >= this.replayEnd) {
      this.handOver();
    }
  }

  private handOver(): void {
    for (const line of this.handover.values()) {
      this.stdout.write(`${line}\n`);
    }
    this.handover.clear();
    this.replayEnd = null;
  }

  private publishOpenElicitations(): void {
    this.updateMeta({ openElicitations: Array.from(this.openElicitations.values()) });
  }

  private readControl(message: AnyRecord): void {
    switch (message.t) {
      case 'hello':
        this.pid = typeof message.pid === 'number' ? message.pid : null;
        if (message.exited) {
          // Nobody is left to answer them.
          this.handover.clear();
        } else if (this.handover.size > 0) {
          this.replayEnd = typeof message.nextSeq === 'number' ? message.nextSeq - 1 : 0;
          if (!(typeof message.buffered === 'number' && message.buffered > 0)) {
            this.handOver();
          }
        }
        if (typeof message.lost === 'number' && message.lost > 0) {
          console.warn(`[Process holder] ${this.id}: ${message.lost} line(s) of output were dropped before this server attached`);
        }
        return;
      case 'stderr':
        if (typeof message.d === 'string') {
          this.hooks.onStderr?.(message.d);
        }
        return;
      case 'exit':
        this.finish(
          typeof message.code === 'number' ? message.code : null,
          typeof message.signal === 'string' ? message.signal as NodeJS.Signals : null,
        );
        return;
      case 'error':
        this.handover.clear();
        this.emit('error', Object.assign(new Error(String(message.message ?? 'Process holder error')), {
          code: typeof message.code === 'string' ? message.code : undefined,
        }));
        return;
      default:
    }
  }

  private scheduleAck(): void {
    if (this.ackScheduled || this.lastSeq === 0) {
      return;
    }
    this.ackScheduled = true;
    setImmediate(() => {
      this.ackScheduled = false;
      this.sendControl({ t: 'ack', n: this.lastSeq });
    });
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.exitCode = code ?? (signal ? null : 0);
    this.signalCode = signal;
    if (this.lastSeq > 0) {
      this.sendControl({ t: 'ack', n: this.lastSeq });
    }
    this.stdout.end();
    this.socket.end();
    this.emit('exit', code, signal);
  }
}

/**
 * Starts a process in the holder, or attaches to one it already holds. Used by
 * the Claude runtime as the SDK's `spawnClaudeCodeProcess`, and by the Codex
 * and OpenCode runtimes for their chat turns.
 */
export function createHeldProcess(
  socketPath: string,
  request: HeldProcessRequest,
  hooks: HeldProcessHooks = {},
): HeldProcess {
  return new HeldProcess(socketPath, request, hooks);
}
