import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { deliverQueuedTurnToHeldSession, handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * A queued turn for a session whose turn has ended, but whose provider process
 * is still held open for background work, is written to that process instead
 * of starting a run. These cover the gateway's side: when it hands the turn
 * over, what it passes, and that an open tab sees the turn.
 */

const SESSION_ID = 'held-session';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Array<Record<string, unknown>>;
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  return socket;
}

type DeliveryCall = { provider: string; sessionId: string; command: string; options: Record<string, unknown> };

async function withGateway(
  heldProcess: boolean,
  runTest: (context: {
    dependencies: { runtime: never };
    deliveries: DeliveryCall[];
    tempDirectory: string;
  }) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-held-delivery-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const deliveries: DeliveryCall[] = [];
  const runtime = {
    hasRuntime: (provider: string) => provider === 'claude',
    // No task on record: a tab that subscribes now is not put on the held run.
    hasBackgroundWork: () => false,
    hasLiveSession: () => heldProcess,
    getPendingApprovalsForSession: () => [],
    deliverToHeldSession: async (provider: string, sessionId: string, command: string, options: Record<string, unknown>) => {
      deliveries.push({ provider, sessionId, command, options });
      return heldProcess;
    },
  } as never;

  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    await runTest({ dependencies: { runtime }, deliveries, tempDirectory });
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** A run whose turn has ended: completed, and kept because its process is held. */
function endTurn() {
  const run = chatRunRegistry.startRun({
    appSessionId: SESSION_ID,
    provider: 'claude',
    providerSessionId: null,
    connection: null,
    userId: 1,
  });
  assert.ok(run);
  run.writer.sendComplete({ exitCode: 0 });
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  return run;
}

test('a queued turn is handed to the session\'s provider with an id of its own', async () => {
  await withGateway(true, async ({ dependencies, deliveries }) => {
    endTurn();

    assert.equal(
      await deliverQueuedTurnToHeldSession({ sessionId: SESSION_ID, content: 'yes, both days' }, dependencies),
      true,
    );
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].provider, 'claude');
    assert.equal(deliveries[0].sessionId, SESSION_ID);
    assert.equal(deliveries[0].command, 'yes, both days');
    assert.match(String(deliveries[0].options.messageId), /^[0-9a-f]{8}-[0-9a-f-]{27}$/);
    assert.deepEqual(deliveries[0].options.images, []);
    assert.deepEqual(deliveries[0].options.files, []);
  });
});

test('an attachment outside the upload store does not reach the held process', async () => {
  await withGateway(true, async ({ dependencies, deliveries }) => {
    endTurn();

    await deliverQueuedTurnToHeldSession({
      sessionId: SESSION_ID,
      content: 'look at this',
      options: { attachments: [{ path: '/etc/passwd', name: 'passwd', mimeType: 'text/plain', size: 1 }] },
    }, dependencies);
    assert.deepEqual(deliveries[0].options.images, []);
    assert.deepEqual(deliveries[0].options.files, []);
  });
});

test('nothing is handed over while a turn is in progress', async () => {
  await withGateway(true, async ({ dependencies, deliveries }) => {
    chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId: 1,
    });

    assert.equal(await deliverQueuedTurnToHeldSession({ sessionId: SESSION_ID, content: 'later' }, dependencies), false);
    assert.equal(deliveries.length, 0);
  });
});

test('a session that is gone, or whose provider holds no process, takes nothing', async () => {
  await withGateway(false, async ({ dependencies, deliveries }) => {
    endTurn();

    assert.equal(await deliverQueuedTurnToHeldSession({ sessionId: 'no-such-session', content: 'x' }, dependencies), false);
    assert.equal(deliveries.length, 0);
    assert.equal(await deliverQueuedTurnToHeldSession({ sessionId: SESSION_ID, content: 'x' }, dependencies), false);
    assert.equal(deliveries.length, 1);
  });
});

test('a tab that has the chat open sees the delivered turn, with no run announced', async () => {
  await withGateway(true, async ({ dependencies }) => {
    const run = endTurn();

    // The tab subscribes after the turn ended, with no task on record.
    const tab = createFakeSocket();
    handleChatConnection(tab as never, { user: { id: 1 } } as never, dependencies);
    tab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.deepEqual(tab.frames.map((frame) => [frame.kind, frame.isProcessing]), [['chat_subscribed', false]]);

    // Not on the run's audience yet: this event passes the tab by.
    run.writer.send({ kind: 'text', role: 'assistant', content: 'before', sessionId: 'native', provider: 'claude' } as never);
    assert.equal(tab.frames.length, 1);

    assert.equal(await deliverQueuedTurnToHeldSession({ sessionId: SESSION_ID, content: 'queued' }, dependencies), true);
    // `chat_subscribed` announces a run in progress; this run has completed,
    // and no `complete` would ever follow to end the tab's spinner.
    assert.equal(tab.frames.length, 1);

    run.writer.send({ kind: 'text', role: 'assistant', content: 'on it', sessionId: 'native', provider: 'claude' } as never);
    assert.equal(tab.frames.length, 2);
    assert.equal(tab.frames[1].content, 'on it');
    assert.equal(tab.frames[1].sessionId, SESSION_ID);
  });
});
