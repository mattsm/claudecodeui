import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { AgentPin, ServerEvent } from '@/shared/types';

// Returns the default text with its values filled in, as the app's English does.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, unknown>) => {
      if (typeof options === 'string') {
        return options;
      }
      const template = typeof options?.defaultValue === 'string' ? options.defaultValue : key;
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
    },
  }),
}));

// The server's pin list, and the ids the top bar asked it to remove.
const server = vi.hoisted(() => ({ pins: [] as unknown[], removed: [] as number[], listCalls: 0 }));
vi.mock('@/shared/api', () => ({
  api: {
    agentPins: {
      list: async () => {
        server.listCalls += 1;
        return { ok: true, json: async () => ({ success: true, data: server.pins }) };
      },
      remove: async (id: number) => {
        server.removed.push(id);
        server.pins = server.pins.filter((pin) => (pin as AgentPin).id !== id);
        return { ok: true, json: async () => ({ success: true }) };
      },
    },
  },
}));

const { AgentPinsProvider, TopBarPins } = await import('@/modules/agent-pins');

const CHIP_WIDTH = 100;
let stripWidth = 1000;

const pin = (id: number, overrides: Partial<AgentPin> = {}): AgentPin => {
  const updatedAt = new Date(Date.now() - 60_000).toISOString();
  return {
    id,
    key: `lab-${id}`,
    sessionId: 'lab-chat',
    sessionTitle: 'Wireless lab',
    title: `lab ${id}`,
    detail: null,
    state: 'running',
    link: null,
    expiresAfterMinutes: 240,
    createdAt: updatedAt,
    updatedAt,
    staleAt: new Date(Date.parse(updatedAt) + 240 * 60_000).toISOString(),
    ...overrides,
  };
};

/** A pin whose last update was `minutes` ago, with a one-hour expiry. */
const agedPin = (id: number, minutes: number, overrides: Partial<AgentPin> = {}): AgentPin => {
  const updatedAt = new Date(Date.now() - minutes * 60_000).toISOString();
  return pin(id, {
    expiresAfterMinutes: 60,
    updatedAt,
    staleAt: new Date(Date.parse(updatedAt) + 60 * 60_000).toISOString(),
    ...overrides,
  });
};

let listeners: Array<(event: ServerEvent) => void> = [];
const subscribe = (listener: (event: ServerEvent) => void) => {
  listeners.push(listener);
  return () => { listeners = listeners.filter((item) => item !== listener); };
};

function renderTopBar(compact = false) {
  const onOpenChat = vi.fn();
  const onOpenPath = vi.fn();
  render(
    <AgentPinsProvider subscribe={subscribe}>
      <TopBarPins compact={compact} onOpenChat={onOpenChat} onOpenPath={onOpenPath} />
    </AgentPinsProvider>,
  );
  return { onOpenChat, onOpenPath };
}

/** The chips on screen, not the hidden copies the strip measures. */
const shownChipTitles = () => Array.from(
  screen.getByTestId('agent-pins-strip').querySelectorAll(':scope > [data-testid="agent-pin-chip"]'),
  (chip) => chip.textContent,
);

beforeEach(() => {
  server.pins = [];
  server.removed = [];
  server.listCalls = 0;
  listeners = [];
  stripWidth = 1000;
  // jsdom has no layout: give every chip and the strip a width.
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function width(this: HTMLElement) {
    return this.dataset.testid === 'agent-pin-chip' ? CHIP_WIDTH : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function width(this: HTMLElement) {
    return this.dataset.testid === 'agent-pins-strip' ? stripWidth : 0;
  });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('every pin that fits shows in the strip, and no overflow button', async () => {
  server.pins = [pin(1), pin(2), pin(3)];
  renderTopBar();
  await waitFor(() => assert.deepEqual(shownChipTitles(), ['lab 1', 'lab 2', 'lab 3']));
  assert.equal(screen.queryByTestId('agent-pins-more'), null);
});

test('pins that do not fit go to a "+N" list', async () => {
  // 250 px: two 100 px chips and a gap fit beside the 40 px kept for the button.
  stripWidth = 250;
  server.pins = [pin(1), pin(2), pin(3), pin(4), pin(5)];
  renderTopBar();
  await waitFor(() => assert.deepEqual(shownChipTitles(), ['lab 1', 'lab 2']));
  const more = screen.getByTestId('agent-pins-more');
  assert.equal(more.textContent, '+3');

  fireEvent.click(more);
  const cards = screen.getAllByTestId('agent-pin-card');
  assert.deepEqual(cards.map((card) => card.textContent?.match(/lab \d/)?.[0]), ['lab 3', 'lab 4', 'lab 5']);

  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(screen.queryByTestId('agent-pins-popover'), null);
});

test('with no room at all, the button shows the total', async () => {
  stripWidth = 60;
  server.pins = [pin(1), pin(2)];
  renderTopBar();
  await waitFor(() => assert.equal(screen.getByTestId('agent-pins-more').textContent, '2'));
  assert.deepEqual(shownChipTitles(), []);
});

test('an open pin links to its chat, its file and its web page, and can be unpinned', async () => {
  server.pins = [
    pin(1, { detail: 'up 2h', link: '/home/lab/lab-1.log' }),
    pin(2, { link: 'https://example.com/labs/2', sessionId: null }),
  ];
  const { onOpenChat, onOpenPath } = renderTopBar();
  await waitFor(() => assert.equal(shownChipTitles().length, 2));

  fireEvent.click(screen.getByRole('button', { name: 'lab 1' }));
  assert.ok(screen.getByText('up 2h'));
  fireEvent.click(screen.getByRole('button', { name: /Open file/ }));
  assert.deepEqual(onOpenPath.mock.calls, [['/home/lab/lab-1.log']]);
  assert.equal(screen.queryByTestId('agent-pins-popover'), null, 'opening the file closes the panel');

  fireEvent.click(screen.getByRole('button', { name: 'lab 1' }));
  fireEvent.click(screen.getByRole('button', { name: /Wireless lab/ }));
  assert.deepEqual(onOpenChat.mock.calls, [['lab-chat']]);

  fireEvent.click(screen.getByRole('button', { name: 'lab 2' }));
  const link = screen.getByRole('link', { name: /Open link/ });
  assert.equal(link.getAttribute('href'), 'https://example.com/labs/2');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.ok(screen.getByText('Chat not found'), 'a pin of a deleted chat has no chat link');

  fireEvent.click(screen.getByRole('button', { name: 'Unpin lab 2' }));
  await waitFor(() => assert.deepEqual(shownChipTitles(), ['lab 1']));
  assert.deepEqual(server.removed, [2]);
});

test('a change the server announces shows without a reload', async () => {
  server.pins = [pin(1)];
  renderTopBar();
  await waitFor(() => assert.deepEqual(shownChipTitles(), ['lab 1']));

  server.pins = [pin(1, { title: 'lab 1: rebooting' }), pin(2)];
  act(() => { listeners.forEach((listener) => listener({ kind: 'agent_pins_changed' })); });
  await waitFor(() => assert.deepEqual(shownChipTitles(), ['lab 1: rebooting', 'lab 2']));

  const calls = server.listCalls;
  act(() => { listeners.forEach((listener) => listener({ kind: 'agent_asks_changed' })); });
  assert.equal(server.listCalls, calls, 'other frames do not read the pins again');
});

test('a pin past its expiry fades, and one past twice its expiry is hidden', async () => {
  server.pins = [pin(1), agedPin(2, 90), agedPin(3, 130)];
  renderTopBar();
  await waitFor(() => assert.deepEqual(shownChipTitles(), ['lab 1', 'lab 2']));
  const [fresh, stale] = screen.getByTestId('agent-pins-strip').querySelectorAll(':scope > [data-testid="agent-pin-chip"]');
  assert.equal(fresh.className.includes('opacity-50'), false);
  assert.equal(stale.className.includes('opacity-50'), true);

  fireEvent.click(stale);
  assert.ok(screen.getByText(/No update for 2h/));
});

test('a phone shows one button with the count, and a dot when a pin has an error', async () => {
  server.pins = [pin(1), pin(2, { state: 'error' }), pin(3)];
  renderTopBar(true);
  const button = await screen.findByTestId('agent-pins-compact');
  assert.equal(button.textContent, '3');
  assert.equal(button.getAttribute('aria-label'), '3 pinned by agents');
  assert.ok(button.querySelector('.bg-red-500'));
  assert.equal(screen.queryByTestId('agent-pins-strip'), null);

  fireEvent.click(button);
  assert.equal(screen.getAllByTestId('agent-pin-card').length, 3);
});

test('no pins, no phone button', async () => {
  renderTopBar(true);
  await waitFor(() => assert.equal(server.listCalls, 1));
  assert.equal(screen.queryByTestId('agent-pins-compact'), null);
});
