import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { ChatTimelineEntry } from '@/shared/types';
import ChatTimeline from '@/modules/chat/transcript/ChatTimeline';

/**
 * The rail's zoom and the list's size: what the wheel, a pinch and the
 * buttons do, and that the user's choices are kept per browser.
 */

const STORAGE_KEY = 'chat-timeline-view';
const entries: ChatTimelineEntry[] = Array.from({ length: 200 }, (_, i) => ({
  key: `k${i}`,
  index: i * 5,
  total: 1000,
  timestamp: new Date(Date.UTC(2026, 11, 7, 15, 0, i)).toISOString(),
  source: 'own',
  text: `message ${i}`,
  position: (i * 5) / 1000,
}));

const rect = (box: Partial<DOMRect>): DOMRect => ({
  x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}), ...box,
}) as DOMRect;

beforeEach(() => {
  window.localStorage.clear();
  // The band follows the chat only after the rail has been left alone; tests drive the rail directly.
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  // jsdom has no layout, so no scrolling into view.
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom has no PointerEvent; without one a pointer event carries no coordinates.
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
});

// The rail keeps a view per chat for the life of the page, so every render gets a chat of its own.
let chatCounter = 0;

const renderTimeline = (listOpen = false) => {
  const scrollContainerRef = createRef<HTMLDivElement>() as { current: HTMLDivElement | null };
  const pane = document.createElement('div');
  pane.getBoundingClientRect = () => rect({ left: 0, right: 1200, width: 1200, height: 800, bottom: 800 });
  scrollContainerRef.current = pane;
  const onListOpenChange = vi.fn();
  const view = render(
    <ChatTimeline
      entries={entries}
      sessionKey={`chat-${(chatCounter += 1)}`}
      scrollContainerRef={scrollContainerRef as never}
      loadedStartPosition={0}
      listOpen={listOpen}
      onListOpenChange={onListOpenChange}
      onSelect={vi.fn(async () => true)}
    />,
  );
  const column = screen.getByTestId('chat-timeline');
  const track = screen.getByTestId('chat-timeline-track');
  track.getBoundingClientRect = () => rect({ top: 100, bottom: 600, height: 500, width: 12 });
  return { ...view, column, track, onListOpenChange };
};

const zoomOf = (column: HTMLElement) => Number(column.getAttribute('data-zoom'));
const startOf = (column: HTMLElement) => Number(column.getAttribute('data-view-start'));
const stored = () => JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}');

const wheel = (target: HTMLElement, init: WheelEventInit) => {
  const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, clientY: 350, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};

test('the rail starts on the whole conversation', () => {
  const { column } = renderTimeline();
  assert.equal(zoomOf(column), 1);
  assert.equal((screen.getByRole('button', { name: 'Zoom out' }) as HTMLButtonElement).disabled, true);
  assert.equal((screen.getByRole('button', { name: 'Show the whole conversation' }) as HTMLButtonElement).disabled, true);
});

test('a wheel up over the whole-conversation rail zooms in, and the page does not scroll', () => {
  const { column, track } = renderTimeline();
  const event = wheel(track, { deltaY: -200 });
  assert.ok(zoomOf(column) > 1, `zoom ${zoomOf(column)}`);
  assert.equal(event.defaultPrevented, true);
  // The zoom belongs to the chat, not to the browser.
  assert.equal(stored().railZoom, undefined);
});

test('a wheel down over the whole-conversation rail leaves it as it is', () => {
  const { column, track } = renderTimeline();
  wheel(track, { deltaY: 200 });
  assert.equal(zoomOf(column), 1);
});

test('a plain wheel scrolls a zoomed rail without changing the zoom', () => {
  const { column, track } = renderTimeline();
  wheel(track, { deltaY: -200 });
  const zoom = zoomOf(column);
  const start = startOf(column);
  wheel(track, { deltaY: 100 });
  assert.equal(zoomOf(column), zoom);
  assert.ok(startOf(column) > start, `start ${start} -> ${startOf(column)}`);
});

test('a pinch (a wheel with Ctrl held) zooms in and out', () => {
  const { column, track } = renderTimeline();
  wheel(track, { deltaY: -100, ctrlKey: true });
  const zoomedIn = zoomOf(column);
  assert.ok(zoomedIn > 1);
  wheel(track, { deltaY: 50, ctrlKey: true });
  assert.ok(zoomOf(column) < zoomedIn);
  wheel(track, { deltaY: 1000, metaKey: true });
  assert.equal(zoomOf(column), 1);
});

test('the buttons zoom in by two, out by two, and back to the whole conversation', () => {
  const { column } = renderTimeline();
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  assert.equal(zoomOf(column), 4);
  fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
  assert.equal(zoomOf(column), 2);
  fireEvent.click(screen.getByRole('button', { name: 'Show the whole conversation' }));
  assert.equal(zoomOf(column), 1);
});

test('a wheel over the open list scrolls the list, not the rail', () => {
  const { column } = renderTimeline(true);
  const event = wheel(screen.getByTestId('chat-timeline-list'), { deltaY: -200 });
  assert.equal(zoomOf(column), 1);
  assert.equal(event.defaultPrevented, false);
});

test('the stored list width and text size come back; a zoom an older build stored is ignored', () => {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ railZoom: 4, listWidth: 500, listTextSize: 16 }));
  const { column } = renderTimeline(true);
  assert.equal(zoomOf(column), 1);
  assert.equal(screen.getByTestId('chat-timeline-list').style.width, '500px');
  assert.equal((screen.getByTestId('chat-timeline-list').querySelector('ul') as HTMLElement).style.fontSize, '16px');
});

test('stored values out of range fall back to the defaults', () => {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ railZoom: 'x', listWidth: 99999, listTextSize: 15 }));
  const { column } = renderTimeline(true);
  assert.equal(zoomOf(column), 1);
  assert.equal(screen.getByTestId('chat-timeline-list').style.width, '900px');
  assert.equal((screen.getByTestId('chat-timeline-list').querySelector('ul') as HTMLElement).style.fontSize, '12px');
});

test('A+ and A- step the list text size and keep it', () => {
  renderTimeline(true);
  const list = () => screen.getByTestId('chat-timeline-list').querySelector('ul') as HTMLElement;
  assert.equal((screen.getByRole('button', { name: 'Smaller text' }) as HTMLButtonElement).disabled, true);
  fireEvent.click(screen.getByRole('button', { name: 'Larger text' }));
  fireEvent.click(screen.getByRole('button', { name: 'Larger text' }));
  assert.equal(list().style.fontSize, '14px');
  fireEvent.click(screen.getByRole('button', { name: 'Smaller text' }));
  assert.equal(list().style.fontSize, '13px');
  assert.equal(stored().listTextSize, 13);
});

test('dragging the list\'s left edge widens it, within the chat, and keeps the width', () => {
  renderTimeline(true);
  const panel = screen.getByTestId('chat-timeline-list');
  panel.getBoundingClientRect = () => rect({ left: 860, right: 1180, width: 320 });
  const handle = screen.getByTestId('chat-timeline-list-resize');
  fireEvent.pointerDown(handle, { clientX: 860 });
  act(() => { window.dispatchEvent(new MouseEvent('pointermove', { clientX: 660 })); });
  assert.equal(panel.style.width, '520px');
  act(() => { window.dispatchEvent(new MouseEvent('pointermove', { clientX: -500 })); });
  // The pane starts at 0 and the panel ends at 1180: 16px stay free on the left.
  assert.equal(panel.style.width, '900px');
  act(() => { window.dispatchEvent(new MouseEvent('pointermove', { clientX: 2000 })); });
  assert.equal(panel.style.width, '280px');
  act(() => { window.dispatchEvent(new MouseEvent('pointerup')); });
  assert.equal(stored().listWidth, 280);
});
