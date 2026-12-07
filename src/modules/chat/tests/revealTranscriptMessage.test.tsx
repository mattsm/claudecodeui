import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { NormalizedMessage, Project, ProjectSession } from '@/shared/types';

/**
 * A timeline click on a message whose page is not loaded fetches the older
 * history up to it in one request, then scrolls to its row.
 */

vi.mock('@/shared/api', () => ({
  api: { providers: { sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }) } },
}));

const project: Project = { projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'Repo', isStarred: false };
const session: ProjectSession = { id: 'session-a', summary: 'A', lastActivity: '2026-01-01T00:00:00.000Z', messageCount: 1 } as ProjectSession;

const TOTAL = 200;
const normalized = (index: number): NormalizedMessage => ({
  id: `m${index}`,
  sessionId: 'session-a',
  timestamp: new Date(Date.UTC(2026, 11, 7, 15, 0, index)).toISOString(),
  provider: 'claude',
  kind: 'text',
  role: index % 2 === 0 ? 'user' : 'assistant',
  content: `message ${index}`,
  transcriptAnchorId: `row-${index}`,
});
const all = Array.from({ length: TOTAL }, (_, index) => normalized(index));

let loaded = all.slice(-20);
const slot = { fetchedAt: 1, status: 'idle' as const, total: TOTAL, hasMore: true, offset: 20 };
const store = {
  fetchFromServer: vi.fn(async () => slot),
  fetchMore: vi.fn(async (_sessionId: string, { limit }: { limit: number }) => {
    const before = loaded.length;
    loaded = all.slice(-Math.min(TOTAL, before + limit));
    Object.assign(slot, { offset: loaded.length, hasMore: loaded.length < TOTAL });
    return { slot, prependedCount: loaded.length - before };
  }),
  appendRealtime: vi.fn(),
  refreshLatestFromServer: vi.fn(),
  setActiveSession: vi.fn(),
  isStale: vi.fn(() => false),
  updateStreaming: vi.fn(),
  finalizeStreaming: vi.fn(),
  getMessages: vi.fn(() => loaded),
  getSessionSlot: vi.fn(() => slot),
};

const frames: FrameRequestCallback[] = [];

beforeEach(() => {
  loaded = all.slice(-20);
  Object.assign(slot, { offset: 20, hasMore: true });
  store.fetchMore.mockClear();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});

afterEach(() => {
  frames.length = 0;
  vi.unstubAllGlobals();
  vi.resetModules();
});

const renderSessionState = async () => {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const hook = renderHook(() =>
    useChatSessionState({
      isActive: true,
      selectedProject: project,
      selectedSession: session,
      ws: null,
      sendMessage: vi.fn(),
      resetStreamingState: vi.fn(),
      statusCheckSentAtRef: { current: new Map() },
      lastSeqRef: { current: new Map() },
      sessionStore: store as never,
    }),
  );
  await waitFor(() => assert.equal(hook.result.current.hasMoreMessages, true));
  const container = document.createElement('div');
  (hook.result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container;
  return { hook, container };
};

const row = (timestamp: string) => {
  const element = document.createElement('div');
  element.setAttribute('data-message-timestamp', timestamp);
  element.scrollIntoView = vi.fn();
  return element;
};

test('an unloaded message is fetched with the history up to it, then scrolled to', async () => {
  const { hook, container } = await renderSessionState();
  const target = all[10];

  let reveal: Promise<boolean> | null = null;
  await act(async () => {
    reveal = hook.result.current.revealTranscriptMessage({
      index: 10, total: TOTAL, timestamp: target.timestamp, anchorId: 'row-10'
    });
    await Promise.resolve();
  });

  // One request reaches back past the target, with some rows above it.
  await waitFor(() => assert.equal(store.fetchMore.mock.calls.length, 1));
  const { limit } = store.fetchMore.mock.calls[0][1] as { limit: number };
  assert.ok(20 + limit >= TOTAL - 10, `limit ${limit} does not reach the target`);

  // The row is committed a frame later, the way React adds it.
  await waitFor(() => assert.ok(frames.length > 0));
  await act(async () => { frames.shift()?.(0); });
  const targetRow = row(target.timestamp);
  container.appendChild(targetRow);
  while (frames.length > 0) {
    await act(async () => { frames.shift()?.(0); });
  }

  assert.equal(await reveal, true);
  assert.equal((targetRow.scrollIntoView as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.equal(hook.result.current.isUserScrolledUp, true, 'the follow-the-tail scroll must not pull the view back down');
});

test('a loaded message is scrolled to without a request', async () => {
  const { hook, container } = await renderSessionState();
  const target = all[TOTAL - 2];
  const targetRow = row(target.timestamp);
  container.appendChild(targetRow);

  let reveal: Promise<boolean> | null = null;
  await act(async () => {
    reveal = hook.result.current.revealTranscriptMessage({
      index: TOTAL - 2, total: TOTAL, timestamp: target.timestamp, anchorId: target.transcriptAnchorId
    });
    await Promise.resolve();
  });
  await waitFor(() => assert.ok(frames.length > 0));
  while (frames.length > 0) {
    await act(async () => { frames.shift()?.(0); });
  }

  assert.equal(await reveal, true);
  assert.equal(store.fetchMore.mock.calls.length, 0);
  assert.equal((targetRow.scrollIntoView as ReturnType<typeof vi.fn>).mock.calls.length, 1);
});

test('a message that is not in the transcript resolves false and scrolls nowhere', async () => {
  const { hook } = await renderSessionState();
  let result: boolean | null = null;
  await act(async () => {
    result = await hook.result.current.revealTranscriptMessage({
      index: TOTAL - 1, total: TOTAL, timestamp: '2020-01-01T00:00:00.000Z', anchorId: 'gone'
    });
  });
  assert.equal(result, false);
});
