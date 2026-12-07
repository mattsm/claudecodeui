import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { adoptHeldChatRuns, handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import type { HeldChatSession, ProviderRuntimeWriter } from '@/shared/types.js';

/**
 * At startup the gateway takes over the chats whose provider process outlived
 * the previous server. Each gets a run, so a tab that reconnects sees the turn
 * go on, and the run ends like any other when the provider is done with it.
 */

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

function heldSession(appSessionId: string, turnActive: boolean): HeldChatSession {
  return {
    provider: 'claude',
    appSessionId,
    providerSessionId: `native-${appSessionId}`,
    userId: 1,
    turnActive,
    process: {
      id: `process-${appSessionId}`,
      pid: 1234,
      meta: { provider: 'claude', appSessionId, turnActive },
      startedAt: Date.now(),
      nextSeq: 10,
      buffered: 0,
      lost: 0,
      attached: false,
      stdinEnded: false,
      exited: null,
    },
  };
}

type Adoption = { session: HeldChatSession; writer: ProviderRuntimeWriter; finish: () => void };

async function withGateway(
  held: HeldChatSession[],
  runTest: (context: { adoptions: Adoption[]; dependencies: { runtime: never } }) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-takeover-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const adoptions: Adoption[] = [];
  const runtime = {
    hasRuntime: (provider: string) => provider === 'claude',
    hasBackgroundWork: () => false,
    hasLiveSession: () => true,
    getPendingApprovalsForSession: () => [],
    listHeldSessions: async () => held,
    adopt: (session: HeldChatSession, writer: ProviderRuntimeWriter) => new Promise<void>((resolve) => {
      adoptions.push({ session, writer, finish: resolve });
    }),
  } as never;

  try {
    sessionsDb.createAppSession('chat-in-turn', 'claude', tempDirectory);
    sessionsDb.createAppSession('chat-holding-work', 'claude', tempDirectory);
    await runTest({ adoptions, dependencies: { runtime } });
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

const settle = () => new Promise((resolve) => { setImmediate(resolve); });

test('each held chat gets a run: in a turn it is processing, holding work it is not', async () => {
  const held = [heldSession('chat-in-turn', true), heldSession('chat-holding-work', false), heldSession('chat-elsewhere', false)];
  await withGateway(held, async ({ adoptions, dependencies }) => {
    const before = Date.now();
    assert.equal(await adoptHeldChatRuns(dependencies), 2);

    // A chat this database does not know is left alone.
    assert.deepEqual(adoptions.map((adoption) => adoption.session.appSessionId), ['chat-in-turn', 'chat-holding-work']);
    assert.equal(chatRunRegistry.getRun('chat-elsewhere'), undefined);

    assert.equal(chatRunRegistry.isProcessing('chat-in-turn'), true);
    assert.equal(chatRunRegistry.getRun('chat-holding-work')?.status, 'completed');
    // Numbered past anything the previous server sent.
    assert.ok((chatRunRegistry.getRun('chat-in-turn')?.lastSeq ?? 0) >= before);
  });
});

test('a tab that reconnects with the old server\'s seq gets what the new run sent', async () => {
  await withGateway([heldSession('chat-in-turn', true)], async ({ adoptions, dependencies }) => {
    await adoptHeldChatRuns(dependencies);
    const [adoption] = adoptions;
    adoption.writer.send({ kind: 'text', role: 'assistant', content: 'during the gap', sessionId: 'native-chat-in-turn', provider: 'claude' } as never);

    const tab = createFakeSocket();
    handleChatConnection(tab as never, { user: { id: 1 } } as never, dependencies);
    tab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: 'chat-in-turn', lastSeq: 480 }] }));
    await settle();
    assert.deepEqual(tab.frames.map((frame) => [frame.kind, frame.content ?? frame.isProcessing]), [
      ['chat_subscribed', true],
      ['text', 'during the gap'],
    ]);

    // Live from here on, and the run's own `complete` ends it.
    adoption.writer.send({ kind: 'complete', exitCode: 0, sessionId: 'native-chat-in-turn', provider: 'claude' } as never);
    assert.equal(tab.frames.at(-1)?.kind, 'complete');
    assert.equal(chatRunRegistry.isProcessing('chat-in-turn'), false);
  });
});

test('a takeover that ends without a complete still ends the run', async () => {
  await withGateway([heldSession('chat-in-turn', true)], async ({ adoptions, dependencies }) => {
    await adoptHeldChatRuns(dependencies);
    adoptions[0].finish();
    await settle();
    await settle();
    assert.equal(chatRunRegistry.isProcessing('chat-in-turn'), false);
  });
});

test('a session that already has a run here is not taken over again', async () => {
  await withGateway([heldSession('chat-in-turn', true)], async ({ adoptions, dependencies }) => {
    chatRunRegistry.startRun({
      appSessionId: 'chat-in-turn', provider: 'claude', providerSessionId: null, connection: null, userId: 1,
    });
    assert.equal(await adoptHeldChatRuns(dependencies), 0);
    assert.equal(adoptions.length, 0);
  });
});

test('a session\'s next run keeps counting from its last seq, so a reconnect still replays it', async () => {
  await withGateway([heldSession('chat-holding-work', false)], async ({ adoptions, dependencies }) => {
    await adoptHeldChatRuns(dependencies);
    const adopted = chatRunRegistry.getRun('chat-holding-work');
    assert.ok(adopted);
    adoptions[0].writer.send({ kind: 'text', role: 'assistant', content: 'agent reported', sessionId: 'native', provider: 'claude' } as never);
    const seenByTab = adopted.lastSeq;

    // The next turn is an ordinary run; the tab still holds the adopted run's seq.
    const next = chatRunRegistry.startRun({
      appSessionId: 'chat-holding-work', provider: 'claude', providerSessionId: null, connection: null, userId: 1,
    });
    assert.ok(next);
    next.writer.send({ kind: 'text', role: 'assistant', content: 'next turn', sessionId: 'native', provider: 'claude' } as never);
    assert.ok(next.lastSeq > seenByTab);
    assert.deepEqual(
      chatRunRegistry.replayEvents('chat-holding-work', seenByTab).map((event) => event.content),
      ['next turn'],
    );
  });
});

test('the next run counts past a taken-over run even when that run sent nothing', async () => {
  await withGateway([heldSession('chat-holding-work', false)], async ({ dependencies }) => {
    const before = Date.now();
    await adoptHeldChatRuns(dependencies);
    const next = chatRunRegistry.startRun({
      appSessionId: 'chat-holding-work', provider: 'claude', providerSessionId: null, connection: null, userId: 1,
    });
    assert.ok(next);
    next.writer.send({ kind: 'text', role: 'assistant', content: 'first event', sessionId: 'native', provider: 'claude' } as never);
    assert.ok((next.events[0]?.seq ?? 0) > before);
  });
});
