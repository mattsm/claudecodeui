import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { ChatMessage, ChatTimelineEntry } from '@/shared/types';
import {
  FIT_TIMELINE_VIEW,
  MAX_TIMELINE_ZOOM,
  bucketMarks,
  clampTimelineView,
  defaultTimelineView,
  entriesFromPrompts,
  labelledMarks,
  panTimelineView,
  positionAtRailFraction,
  railFraction,
  viewShowingBand,
  zoomTimelineView,
  findTranscriptMessageIndex,
  nearestEntryIndex,
  positionAtOffset,
  withUnlistedMessages,
} from '@/modules/chat/utils/chatTimeline';
import type { SessionUserPrompts } from '@/modules/chat/utils/chatTimeline';

const prompt = (index: number, text: string, anchorId?: string) => ({
  index,
  timestamp: new Date(Date.UTC(2026, 11, 7, 15, 0, index)).toISOString(),
  ...(anchorId ? { anchorId } : {}),
  text,
  truncated: false,
});

const listed: SessionUserPrompts = {
  total: 200,
  prompts: [
    prompt(0, 'first question', 'a0'),
    prompt(50, 'From the wireless lab master: gate passed.', 'a50'),
    prompt(100, 'From the wireless lab master: main moved.\n\n---\n\ncheck the queue', 'a100'),
    prompt(150, '  several\n\nlines   of text ', 'a150'),
  ],
};

test('marks sit at each message\'s place in the whole transcript, notes from other chats among them', () => {
  // This list comes without kinds, as from an older server: the client tells the two apart.
  const entries = entriesFromPrompts(listed);
  assert.deepEqual(entries.map((entry) => entry.index), [0, 50, 100, 150]);
  assert.deepEqual(entries.map((entry) => entry.position), [0, 0.25, 0.5, 0.75]);
  assert.deepEqual(entries.map((entry) => entry.source), ['own', 'peer', 'own', 'own']);
  // A typed message with a note queued onto it is the user's, and shows only the typed part.
  assert.equal(entries[2].text, 'check the queue');
  assert.equal(entries[3].text, 'several lines of text');
  assert.equal(entries[0].key, 'a0');
});

test('no list yet means no marks from the server', () => {
  assert.deepEqual(entriesFromPrompts(null), []);
});

test('a message sent after the list was fetched goes at the end until the next refresh', () => {
  const entries = entriesFromPrompts(listed);
  const own = (content: string, timestamp: string, transcriptAnchorId?: string): ChatMessage => ({ type: 'user', content, timestamp, transcriptAnchorId });
  const loaded = [
    own('several lines of text', listed.prompts[3].timestamp, 'a150'),
    own('just sent', '2026-12-07T16:00:00.000Z'),
  ];
  const merged = withUnlistedMessages(entries, listed, loaded);
  assert.equal(merged.length, 5);
  assert.equal(merged[4].text, 'just sent');
  assert.equal(merged[4].source, 'own');
  assert.equal(merged[4].position, 1);
  assert.equal(merged[4].index, 200);
  // Nothing new keeps the same array, so the rail does not redraw.
  assert.equal(withUnlistedMessages(entries, listed, loaded.slice(0, 1)), entries);
});

test('an older loaded message the list left out stays out', () => {
  const entries = entriesFromPrompts(listed);
  const older: ChatMessage = { type: 'user', content: 'not on the list', timestamp: '2026-12-07T15:00:30.000Z' };
  assert.equal(withUnlistedMessages(entries, listed, [older]), entries);
});

test('the on-screen band interpolates between rendered messages', () => {
  const anchors = [
    { offset: 0, position: 0.5 },
    { offset: 1000, position: 0.75 },
    { offset: 3000, position: 1 },
  ];
  assert.equal(positionAtOffset(anchors, -10), 0.5);
  assert.equal(positionAtOffset(anchors, 500), 0.625);
  assert.equal(positionAtOffset(anchors, 2000), 0.875);
  assert.equal(positionAtOffset(anchors, 5000), 1);
  assert.equal(positionAtOffset([], 10), 0);
});

test('an anchor that runs backwards is skipped, so the band never shrinks upward', () => {
  const anchors = [
    { offset: 0, position: 0.5 },
    { offset: 100, position: 0.4 },
    { offset: 200, position: 0.7 },
  ];
  assert.ok(Math.abs(positionAtOffset(anchors, 100) - 0.6) < 1e-9);
});

test('the nearest entry is found by position', () => {
  const entries = [{ position: 0 }, { position: 0.5 }, { position: 0.75 }];
  assert.equal(nearestEntryIndex(entries, 0.2), 0);
  assert.equal(nearestEntryIndex(entries, 0.3), 1);
  assert.equal(nearestEntryIndex(entries, 0.7), 2);
  assert.equal(nearestEntryIndex(entries, 2), 2);
  assert.equal(nearestEntryIndex([], 0.5), -1);
});

test('marks closer than a few pixels share one element', () => {
  const entries = Array.from({ length: 1000 }, (_, i) => ({ key: `k${i}`, position: i / 1000 }) as ChatTimelineEntry);
  const marks = bucketMarks(entries, 300);
  assert.ok(marks.length <= 101, `${marks.length} marks`);
  assert.equal(marks[marks.length - 1].entry.key, 'k999');
  assert.deepEqual(bucketMarks(entries, 0), []);
});

test('a listed message is found among loaded ones by its row id, else by its time', () => {
  const messages: ChatMessage[] = [
    { type: 'user', content: 'a', timestamp: 't1', transcriptAnchorId: 'x1' },
    { type: 'assistant', content: 'b', timestamp: 't2' },
    { type: 'user', content: 'c', timestamp: 't2' },
  ];
  assert.equal(findTranscriptMessageIndex(messages, { timestamp: 'other', anchorId: 'x1' }), 0);
  assert.equal(findTranscriptMessageIndex(messages, { timestamp: 't2' }), 2);
  assert.equal(findTranscriptMessageIndex(messages, { timestamp: 't9' }), -1);
});

test('zooming keeps the position under the pointer in place', () => {
  const view = zoomTimelineView(FIT_TIMELINE_VIEW, 4, 0.5);
  assert.equal(view.zoom, 4);
  assert.ok(Math.abs(positionAtRailFraction(view, 0.5) - 0.5) < 1e-9);
  const again = zoomTimelineView(view, 8, 0.25);
  assert.ok(Math.abs(positionAtRailFraction(again, 0.25) - positionAtRailFraction(view, 0.25)) < 1e-9);
  assert.ok(Math.abs(railFraction(again, positionAtRailFraction(again, 0.7)) - 0.7) < 1e-9);
});

test('a view stays inside the conversation and within the zoom limits', () => {
  assert.deepEqual(clampTimelineView({ start: 0.9, zoom: 4 }), { start: 0.75, zoom: 4 });
  assert.deepEqual(clampTimelineView({ start: -1, zoom: 0.5 }), { start: 0, zoom: 1 });
  assert.equal(clampTimelineView({ start: 0, zoom: 1000 }).zoom, MAX_TIMELINE_ZOOM);
  assert.deepEqual(clampTimelineView({ start: Number.NaN, zoom: Number.NaN }), { start: 0, zoom: 1 });
  // Zooming out at the edge of a zoomed view cannot push it past the end.
  const out = zoomTimelineView({ start: 0.75, zoom: 4 }, 2, 1);
  assert.deepEqual(out, { start: 0.5, zoom: 2 });
});

test('a zoomed view pans by rail heights and stops at the ends', () => {
  const view = { start: 0.5, zoom: 4 };
  assert.deepEqual(panTimelineView(view, 0.5), { start: 0.625, zoom: 4 });
  assert.deepEqual(panTimelineView(view, 10), { start: 0.75, zoom: 4 });
  assert.deepEqual(panTimelineView(view, -10), { start: 0, zoom: 4 });
  assert.deepEqual(panTimelineView(FIT_TIMELINE_VIEW, 1), FIT_TIMELINE_VIEW);
});

test('a zoomed view moves to the part on screen only when that part has left it', () => {
  const view = { start: 0.25, zoom: 4 };
  assert.equal(viewShowingBand(view, { top: 0.3, bottom: 0.4 }), view);
  const moved = viewShowingBand(view, { top: 0.8, bottom: 0.9 });
  assert.equal(moved.zoom, 4);
  assert.ok(Math.abs(moved.start - 0.725) < 1e-9, `start ${moved.start}`);
  assert.equal(viewShowingBand(FIT_TIMELINE_VIEW, { top: 0.8, bottom: 0.9 }), FIT_TIMELINE_VIEW);
});

test('a zoomed rail draws only the marks in its window, spread over the rail', () => {
  const entries = Array.from({ length: 100 }, (_, i) => ({ key: `k${i}`, position: i / 100 }) as ChatTimelineEntry);
  const marks = bucketMarks(entries, 400, { start: 0.5, zoom: 4 });
  // Positions 0.50 to 0.75: the window and both its edges.
  assert.equal(marks.length, 26);
  assert.equal(marks[0].entry.key, 'k50');
  assert.equal(marks[0].top, 0);
  assert.ok(Math.abs(marks[1].top - 16) < 1e-9);
});

test('labels keep one line apart and start from the oldest mark', () => {
  const marks = [0, 5, 20, 30, 39, 60].map((top) => ({ top }));
  assert.deepEqual(labelledMarks(marks, 18).map((mark) => mark.top), [0, 20, 39, 60]);
  assert.deepEqual(labelledMarks([], 18), []);
});

test('the endpoint\'s kinds and senders carry over; a server without them is classified here', () => {
  const entries = entriesFromPrompts({
    total: 100,
    prompts: [
      { ...prompt(10, 'check the lab'), kind: 'own' },
      { ...prompt(20, 'gate passed.'), kind: 'peer', sender: 'wireless lab master' },
      { ...prompt(30, 'tick: idle.'), kind: 'peer' },
    ],
  });
  assert.deepEqual(entries.map((e) => [e.source, e.sender ?? null, e.text]), [
    ['own', null, 'check the lab'],
    ['peer', 'wireless lab master', 'gate passed.'],
    ['peer', null, 'tick: idle.'],
  ]);
  const older = entriesFromPrompts(listed);
  assert.deepEqual(older.map((e) => e.source), ['own', 'peer', 'own', 'own']);
});

test('a long chat opens on its newest messages with room between marks; a short one fits', () => {
  const even = Array.from({ length: 200 }, (_, i) => ({ position: i / 200 }));
  const view = defaultTimelineView(even, 500);
  // 25 marks fit at 20px; the newest 25 of 200 fill the rail.
  assert.ok(view.zoom > 7 && view.zoom < 8.5, `zoom ${view.zoom}`);
  assert.ok(Math.abs(view.start - (1 - 1 / view.zoom)) < 1e-9);
  const gap = railFraction(view, even[199].position) - railFraction(view, even[198].position);
  assert.ok(gap * 500 >= 19.5, `gap ${gap * 500}px`);
  assert.deepEqual(defaultTimelineView(even.slice(0, 20), 500), FIT_TIMELINE_VIEW);
  assert.deepEqual(defaultTimelineView(even, 0), FIT_TIMELINE_VIEW);
});

test('the default zoom widens the typical gap when marks bunch up', () => {
  // Pairs of marks one row apart, pairs far apart: the median gap is the short one.
  const bunched = Array.from({ length: 100 }, (_, i) => ({ position: (Math.floor(i / 2) * 10 + (i % 2)) / 500 }));
  const view = defaultTimelineView(bunched, 500);
  const gaps = bunched.slice(-25).slice(1).map((e, i) => (e.position - bunched.slice(-25)[i].position) * view.zoom * 500).sort((a, b) => a - b);
  assert.ok(gaps[Math.floor(gaps.length / 2)] >= 19.5, `median gap ${gaps[Math.floor(gaps.length / 2)]}px`);
});
