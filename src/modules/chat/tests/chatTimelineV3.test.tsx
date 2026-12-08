import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { ChatTimelineEntry } from '@/shared/types';

/**
 * Notes from other chats on the timeline, the zoom a chat opens on, and the
 * zoom the rail keeps per chat while the page is open.
 */

const TRACK_HEIGHT = 500;

const entry = (i: number, count: number, source: 'own' | 'peer' = 'own', sender?: string): ChatTimelineEntry => ({
  key: `k${i}`,
  index: i,
  total: count,
  timestamp: new Date(Date.UTC(2026, 11, 7, 15, 0, i)).toISOString(),
  source,
  ...(sender ? { sender } : {}),
  text: source === 'peer' ? `note ${i}` : `message ${i}`,
  position: i / count,
});

const rect = (box: Partial<DOMRect>): DOMRect => ({
  x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}), ...box,
}) as DOMRect;

const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom has no layout; the rail's track gets a height so marks are drawn and the default zoom applies.
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.dataset.testid === 'chat-timeline-track' ? TRACK_HEIGHT : 0; },
  });
  if (typeof window.PointerEvent === 'undefined') {
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerType = init.pointerType ?? 'mouse';
      }
    });
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (clientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeight);
  vi.resetModules();
});

const loadTimeline = async () => (await import('@/modules/chat/transcript/ChatTimeline')).default;

const props = (entries: ChatTimelineEntry[], sessionKey: string, listOpen = false) => {
  const scrollContainerRef = createRef<HTMLDivElement>() as { current: HTMLDivElement | null };
  // A chat scrolled to its newest message, as one opens.
  const pane = document.createElement('div');
  Object.defineProperties(pane, {
    scrollHeight: { value: 1000 },
    clientHeight: { value: 100 },
    scrollTop: { value: 900, writable: true },
  });
  scrollContainerRef.current = pane;
  return {
    entries,
    sessionKey,
    scrollContainerRef: scrollContainerRef as never,
    loadedStartPosition: 0,
    listOpen,
    onListOpenChange: vi.fn(),
    onSelect: vi.fn(async () => true),
  };
};

const zoomOf = () => Number(screen.getByTestId('chat-timeline').getAttribute('data-zoom'));
const startOf = () => Number(screen.getByTestId('chat-timeline').getAttribute('data-view-start'));

test('a long chat opens zoomed to its newest messages; a short one on the whole conversation', async () => {
  const ChatTimeline = await loadTimeline();
  const long = Array.from({ length: 200 }, (_, i) => entry(i, 200));
  const view = render(<ChatTimeline {...props(long, 'long')} />);
  assert.ok(zoomOf() > 1, `zoom ${zoomOf()}`);
  assert.ok(Math.abs(startOf() - (1 - 1 / zoomOf())) < 1e-3, 'anchored at the newest message');
  view.unmount();

  const short = Array.from({ length: 12 }, (_, i) => entry(i, 12));
  render(<ChatTimeline {...props(short, 'short')} />);
  assert.equal(zoomOf(), 1);
});

test('after the user picks the whole conversation, a new message does not zoom the rail again', async () => {
  const ChatTimeline = await loadTimeline();
  const long = Array.from({ length: 200 }, (_, i) => entry(i, 201));
  const view = render(<ChatTimeline {...props(long, 'long')} />);
  fireEvent.click(screen.getByRole('button', { name: 'Show the whole conversation' }));
  assert.equal(zoomOf(), 1);
  view.rerender(<ChatTimeline {...props([...long, entry(200, 201)], 'long')} />);
  assert.equal(zoomOf(), 1);
});

test('the rail keeps each chat\'s zoom while the page is open, and a new page starts on the default', async () => {
  let ChatTimeline = await loadTimeline();
  const a = Array.from({ length: 12 }, (_, i) => entry(i, 12));
  const b = Array.from({ length: 10 }, (_, i) => ({ ...entry(i, 10), key: `b${i}` }));
  const view = render(<ChatTimeline {...props(a, 'chat-a')} />);
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  assert.equal(zoomOf(), 4);
  view.rerender(<ChatTimeline {...props(b, 'chat-b')} />);
  assert.equal(zoomOf(), 1, 'another chat opens on its own view');
  view.rerender(<ChatTimeline {...props(a, 'chat-a')} />);
  assert.equal(zoomOf(), 4, 'coming back finds the rail as it was left');
  view.unmount();
  // The rail comes back after an unmount too, as when the chat reloads its messages.
  render(<ChatTimeline {...props(a, 'chat-a')} />);
  assert.equal(zoomOf(), 4);
  assert.equal(window.localStorage.getItem('chat-timeline-view'), null, 'nothing is stored per browser for the zoom');

  vi.resetModules();
  ChatTimeline = await loadTimeline();
  render(<ChatTimeline {...props(a, 'chat-a')} />);
  assert.equal(screen.getAllByTestId('chat-timeline').map((el) => el.getAttribute('data-zoom')).pop(), '1.00');
});

const mixed = () => [
  entry(0, 10),
  entry(2, 10),
  entry(5, 10, 'peer', 'MASTER'),
  entry(7, 10, 'peer'),
  entry(9, 10),
];

test('notes from other chats have amber marks; the user\'s own stay blue', async () => {
  const ChatTimeline = await loadTimeline();
  render(<ChatTimeline {...props(mixed(), 'mixed')} />);
  const marks = screen.getAllByTestId('chat-timeline-mark');
  const peer = marks.filter((mark) => mark.dataset.source === 'peer');
  const own = marks.filter((mark) => mark.dataset.source === 'own');
  assert.equal(peer.length, 2);
  assert.equal(own.length, 3);
  for (const mark of peer) assert.match(mark.className, /bg-amber-500/);
  for (const mark of own) assert.match(mark.className, /bg-primary/);
});

test('the preview names the chat a note came from, or says another chat', async () => {
  const ChatTimeline = await loadTimeline();
  render(<ChatTimeline {...props(mixed(), 'preview')} />);
  const track = screen.getByTestId('chat-timeline-track');
  track.getBoundingClientRect = () => rect({ top: 100, bottom: 100 + TRACK_HEIGHT, height: TRACK_HEIGHT, width: 12 });
  fireEvent.pointerMove(track, { clientY: 100 + 0.5 * TRACK_HEIGHT, pointerType: 'mouse' });
  assert.match(screen.getByTestId('chat-timeline-preview').textContent ?? '', /From MASTER.*note 5/);
  fireEvent.pointerMove(track, { clientY: 100 + 0.7 * TRACK_HEIGHT, pointerType: 'mouse' });
  assert.match(screen.getByTestId('chat-timeline-preview').textContent ?? '', /From another chat.*note 7/);
});

test('a zoomed rail labels notes with their sender', async () => {
  const ChatTimeline = await loadTimeline();
  render(<ChatTimeline {...props(mixed(), 'labels')} />);
  fireEvent.click(screen.getByRole('button', { name: 'Show the whole conversation' }));
  act(() => { screen.getByTestId('chat-timeline').dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })); });
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  fireEvent.pointerEnter(screen.getByTestId('chat-timeline'), { pointerType: 'mouse' });
  const labels = screen.getAllByTestId('chat-timeline-label').map((label) => label.textContent ?? '');
  assert.ok(labels.some((text) => /From MASTER:note 5/.test(text)), JSON.stringify(labels));
});

test('the list marks notes in amber, names their sender and counts them apart', async () => {
  const ChatTimeline = await loadTimeline();
  render(<ChatTimeline {...props(mixed(), 'list', true)} />);
  const list = screen.getByTestId('chat-timeline-list');
  assert.match(list.textContent ?? '', /Your messages\s*3\s*\+ 2 from chats/);
  const rows = [...list.querySelectorAll('li')];
  assert.equal(rows.length, 5);
  const note = rows[2];
  assert.match(note.textContent ?? '', /From MASTER/);
  assert.match(note.querySelector('[data-source]')?.className ?? '', /bg-amber/);
  assert.match(rows[3].textContent ?? '', /From another chat/);
  assert.doesNotMatch(rows[0].textContent ?? '', /From/);
});
