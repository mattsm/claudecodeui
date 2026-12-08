import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import express, { type NextFunction, type Request, type Response } from 'express';

import { agentAsksService } from '@/modules/agent-asks/agent-asks.service.js';
import agentAsksMcpRoutes from '@/modules/agent-asks/agent-asks-mcp.routes.js';
import { agentPinsService } from '@/modules/agent-asks/agent-pins.service.js';
import agentPinsRoutes from '@/modules/agent-asks/agent-pins.routes.js';
import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { connectedClients } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

const SESSION_ID = 'lab-session';
const PROVIDER_SESSION_ID = 'provider-lab-1';
const MCP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent-asks-mcp.ts');

/** Runs a test on an empty database and returns the frames broadcast to clients. */
async function withIsolatedDatabase(runTest: (frames: Array<Record<string, unknown>>) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'agent-pins-'));
  const frames: Array<Record<string, unknown>> = [];

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  connectedClients.add({
    readyState: 1,
    send: (frame: string) => { frames.push(JSON.parse(frame) as Record<string, unknown>); },
  } as never);

  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'Wireless lab');
    sessionsDb.assignProviderSessionId(SESSION_ID, PROVIDER_SESSION_ID);
    await runTest(frames);
  } finally {
    connectedClients.clear();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

function expectAppError(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => error instanceof AppError && error.code === code);
}

/** Moves a pin's last update into the past, as if no agent had touched it since. */
function agePin(key: string, minutes: number): void {
  getConnection()
    .prepare(`UPDATE agent_pins SET updated_at = datetime('now', ?) WHERE pin_key = ?`)
    .run(`-${minutes} minutes`, key);
}

const claude = { providerSessionId: PROVIDER_SESSION_ID };

test('a pin is created, announced, and updated in place by its key', async () => {
  await withIsolatedDatabase((frames) => {
    const created = agentPinsService.pin({
      key: 'lab-3',
      title: 'lab 3: mesh-12',
      detail: 'up 2h',
      state: 'running',
      link: 'https://example.com/labs/3',
      origin: claude,
    });
    assert.equal(created.sessionId, SESSION_ID);
    assert.equal(created.sessionTitle, 'Wireless lab');
    assert.equal(created.expiresAfterMinutes, 240);
    assert.equal(Date.parse(created.staleAt) - Date.parse(created.updatedAt), 240 * 60_000);
    assert.equal(frames.at(-1)?.kind, 'agent_pins_changed');
    assert.equal('title' in (frames.at(-1) ?? {}), false, 'the frame carries no pin text');

    const updated = agentPinsService.pin({ key: 'lab-3', state: 'warning', detail: 'node-3\nlost its uplink', origin: claude });
    assert.equal(updated.id, created.id);
    assert.equal(updated.title, 'lab 3: mesh-12', 'an omitted field keeps its value');
    assert.equal(updated.link, 'https://example.com/labs/3');
    assert.equal(updated.state, 'warning');
    assert.equal(updated.detail, 'node-3 lost its uplink', 'detail is one line');

    const cleared = agentPinsService.pin({ key: 'lab-3', detail: '', link: '', state: '', origin: claude });
    assert.equal(cleared.detail, null);
    assert.equal(cleared.link, null);
    assert.equal(cleared.state, null);
    assert.equal(agentPinsService.list().length, 1);
  });
});

test('pin input is checked', async () => {
  await withIsolatedDatabase(() => {
    expectAppError(() => agentPinsService.pin({ key: 'new', origin: claude }), 'INVALID_REQUEST_BODY');
    expectAppError(() => agentPinsService.pin({ key: 'bad key', title: 't', origin: claude }), 'INVALID_REQUEST_BODY');
    expectAppError(() => agentPinsService.pin({ key: '-x', title: 't', origin: claude }), 'INVALID_REQUEST_BODY');
    expectAppError(() => agentPinsService.pin({ key: 'k', title: 'x'.repeat(81), origin: claude }), 'INVALID_REQUEST_BODY');
    expectAppError(() => agentPinsService.pin({ key: 'k', title: 't', state: 'busy', origin: claude }), 'INVALID_REQUEST_BODY');
    expectAppError(() => agentPinsService.pin({ key: 'k', title: 't', link: 'relative/path', origin: claude }), 'INVALID_REQUEST_BODY');
    expectAppError(() => agentPinsService.pin({ key: 'k', title: 't', expiresInMinutes: 0, origin: claude }), 'INVALID_REQUEST_BODY');
    expectAppError(() => agentPinsService.pin({ key: 'k', title: 't', expiresInMinutes: 10_081, origin: claude }), 'INVALID_REQUEST_BODY');
    expectAppError(() => agentPinsService.pin({ key: 'k', title: 't', expiresInMinutes: 1.5, origin: claude }), 'INVALID_REQUEST_BODY');

    assert.equal(agentPinsService.pin({ key: 'a', title: 't', link: '~/lab.log', origin: claude }).link, `${os.homedir()}/lab.log`);
    assert.equal(agentPinsService.pin({ key: 'b', title: 't', link: 'file:///tmp/lab%201.log', origin: claude }).link, '/tmp/lab 1.log');
    assert.equal(agentPinsService.list().length, 2);
  });
});

test('Codex and OpenCode name their chat; without a name the call is refused', async () => {
  await withIsolatedDatabase(() => {
    assert.equal(agentPinsService.pin({ key: 'by-title', title: 't', origin: { chat: 'wireless lab' } }).sessionId, SESSION_ID);
    assert.equal(agentPinsService.pin({ key: 'by-id', title: 't', origin: { chat: SESSION_ID } }).sessionId, SESSION_ID);
    expectAppError(() => agentPinsService.pin({ key: 'none', title: 't', origin: {} }), 'AGENT_ASK_CHAT_REQUIRED');
    expectAppError(() => agentPinsService.pin({ key: 'none', title: 't', origin: { chat: 'No such chat' } }), 'AGENT_ASK_CHAT_NOT_FOUND');
  });
});

test('keys are shared: another chat updates the pin, which moves to that chat', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('runner', 'codex', '/tmp', 'Lab runner');
    agentPinsService.pin({ key: 'lab-1', title: 'lab 1', origin: claude });
    const moved = agentPinsService.pin({ key: 'lab-1', state: 'error', origin: { chat: 'Lab runner' } });
    assert.equal(moved.sessionId, 'runner');
    assert.equal(moved.sessionTitle, 'Lab runner');

    assert.deepEqual(agentPinsService.unpin('lab-1'), { removed: true, key: 'lab-1' });
    assert.deepEqual(agentPinsService.unpin('lab-1'), { removed: false, key: 'lab-1' });
  });
});

test('a pin with no update fades at its expiry and is removed at twice that', async () => {
  await withIsolatedDatabase(() => {
    agentPinsService.pin({ key: 'fresh', title: 'fresh', origin: claude });
    agentPinsService.pin({ key: 'stale', title: 'stale', expiresInMinutes: 60, origin: claude });
    agentPinsService.pin({ key: 'gone', title: 'gone', expiresInMinutes: 60, origin: claude });
    agePin('stale', 90);
    agePin('gone', 121);

    const listed = agentPinsService.list();
    assert.deepEqual(listed.map((pin) => pin.key), ['fresh', 'stale']);
    const stale = listed.find((pin) => pin.key === 'stale');
    assert.ok(stale && Date.parse(stale.staleAt) < Date.now(), 'the stale pin is past its fade time');
    assert.equal((getConnection().prepare('SELECT COUNT(*) AS count FROM agent_pins').get() as { count: number }).count, 2);

    // An update makes a stale pin fresh again.
    const renewed = agentPinsService.pin({ key: 'stale', state: 'running', origin: claude });
    assert.ok(Date.parse(renewed.staleAt) > Date.now());
  });
});

test('at most 50 pins, but an existing pin can still be updated', async () => {
  await withIsolatedDatabase(() => {
    for (let index = 0; index < 50; index += 1) {
      agentPinsService.pin({ key: `pin-${index}`, title: `pin ${index}`, origin: claude });
    }
    expectAppError(() => agentPinsService.pin({ key: 'pin-50', title: 'one too many', origin: claude }), 'AGENT_PIN_LIMIT');
    assert.equal(agentPinsService.pin({ key: 'pin-7', state: 'ok', origin: claude }).state, 'ok');

    // Expired pins do not count against the limit.
    agePin('pin-0', 481);
    assert.equal(agentPinsService.pin({ key: 'pin-50', title: 'fits now', origin: claude }).key, 'pin-50');
  });
});

test('the user unpins by id; a pin of a deleted chat is listed without a chat', async () => {
  await withIsolatedDatabase((frames) => {
    sessionsDb.createAppSession('short-lived', 'claude', '/tmp', 'Short-lived');
    const orphan = agentPinsService.pin({ key: 'orphan', title: 'orphan', origin: { chat: 'short-lived' } });
    sessionsDb.deleteSessionById('short-lived');
    assert.equal(agentPinsService.list()[0].sessionId, null);

    frames.length = 0;
    assert.equal(agentPinsService.removeById(String(orphan.id)).key, 'orphan');
    assert.equal(frames.at(-1)?.kind, 'agent_pins_changed');
    expectAppError(() => agentPinsService.removeById(orphan.id), 'AGENT_PIN_NOT_FOUND');
    expectAppError(() => agentPinsService.removeById('x'), 'INVALID_REQUEST_BODY');
  });
});

test('a pin set before its session is indexed is adopted when the session appears', async () => {
  await withIsolatedDatabase(() => {
    const early = agentPinsService.pin({ key: 'early', title: 'early', origin: { providerSessionId: 'not-indexed-yet' } });
    assert.equal(early.sessionId, null);
    sessionsDb.createAppSession('late-session', 'claude', '/tmp', 'Late');
    sessionsDb.assignProviderSessionId('late-session', 'not-indexed-yet');
    assert.equal(agentPinsService.list()[0].sessionId, 'late-session');
  });
});

type McpReply = { id: number; result?: { content: Array<{ text: string }>; isError?: boolean; tools?: Array<{ name: string }> } };

/**
 * Starts the real MCP script against a test server and returns a caller for
 * JSON-RPC requests. `sessionId` stands in for the CLAUDE_CODE_SESSION_ID that
 * Claude Code sets; Codex and OpenCode set none.
 */
async function startMcp(baseUrl: string, sessionId: string | null) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLOUDCLI_AGENT_ASKS_API_URL: `${baseUrl}/api/agent-asks-mcp`,
    CLOUDCLI_AGENT_ASKS_MCP_TOKEN: agentAsksService.getMcpToken(),
  };
  delete env.CLAUDE_CODE_SESSION_ID;
  if (sessionId) {
    env.CLAUDE_CODE_SESSION_ID = sessionId;
  }
  const child = spawn(process.execPath, ['--import', 'tsx', MCP_SCRIPT], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map<number, (reply: McpReply) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const reply = JSON.parse(line) as McpReply;
    pending.get(reply.id)?.(reply);
  });
  let nextId = 1;
  const request = (method: string, params: Record<string, unknown> = {}) => new Promise<McpReply>((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await request('tools/call', { name, arguments: args });
    const text = reply.result?.content[0]?.text ?? '';
    return { isError: Boolean(reply.result?.isError), text, data: reply.result?.isError ? null : JSON.parse(text) };
  };
  return { request, call, stop: () => child.kill() };
}

test('the MCP tools pin, update, list and unpin for Claude, Codex and OpenCode', async () => {
  await withIsolatedDatabase(async (frames) => {
    const app = express();
    app.use(express.json());
    app.use('/api/agent-asks-mcp', agentAsksMcpRoutes);
    app.use('/api/agent-pins', agentPinsRoutes);
    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const appError = error instanceof AppError ? error : null;
      res.status(appError?.statusCode ?? 500).json({ success: false, error: { code: appError?.code, message: appError?.message } });
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const claudeMcp = await startMcp(baseUrl, PROVIDER_SESSION_ID);
    const codexMcp = await startMcp(baseUrl, null);
    try {
      const listed = await claudeMcp.request('tools/list');
      const names = listed.result?.tools?.map((tool) => tool.name) ?? [];
      assert.deepEqual(['pin', 'unpin', 'list_pins'].filter((name) => names.includes(name)), ['pin', 'unpin', 'list_pins']);

      const pinned = await claudeMcp.call('pin', { key: 'lab-1', title: 'lab 1: mesh-12', state: 'running', expires_in_minutes: 30 });
      assert.equal(pinned.isError, false, pinned.text);
      assert.equal(pinned.data.sessionId, SESSION_ID);
      assert.equal(pinned.data.expiresAfterMinutes, 30);
      assert.equal(frames.at(-1)?.kind, 'agent_pins_changed');

      // Codex and OpenCode: no session id in the environment, so the call names the chat.
      const refused = await codexMcp.call('pin', { key: 'lab-2', title: 'lab 2' });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /cannot tell which chat this is/);
      const named = await codexMcp.call('pin', { key: 'lab-2', title: 'lab 2', state: 'warning', chat: 'Wireless lab' });
      assert.equal(named.data.sessionId, SESSION_ID);

      const updated = await codexMcp.call('pin', { key: 'lab-1', detail: 'node-7 rebooting', chat: SESSION_ID });
      assert.equal(updated.data.title, 'lab 1: mesh-12');
      assert.equal(updated.data.detail, 'node-7 rebooting');

      const invalid = await claudeMcp.call('pin', { key: 'lab-9', title: 'x', state: 'busy' });
      assert.equal(invalid.isError, true);
      assert.match(invalid.text, /state must be one of/);

      assert.deepEqual((await codexMcp.call('list_pins', {})).data.map((pin: { key: string }) => pin.key), ['lab-1', 'lab-2']);
      assert.deepEqual((await codexMcp.call('unpin', { key: 'lab-2' })).data, { removed: true, key: 'lab-2' });
      assert.deepEqual((await claudeMcp.call('list_pins', {})).data.map((pin: { key: string }) => pin.key), ['lab-1']);

      const noToken = await fetch(`${baseUrl}/api/agent-asks-mcp/tools/list_pins`, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong', 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(noToken.status, 401);
    } finally {
      claudeMcp.stop();
      codexMcp.stop();
      server.close();
    }
  });
});
