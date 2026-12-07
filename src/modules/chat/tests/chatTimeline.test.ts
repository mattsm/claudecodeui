import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { ChatMessage, ChatTimelineEntry } from '@/shared/types';
import {
  bucketMarks,
  entriesFromPrompts,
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

test('marks sit at each message\'s place in the whole transcript, without notes from other chats', () => {
  const entries = entriesFromPrompts(listed);
  assert.deepEqual(entries.map((entry) => entry.index), [0, 100, 150]);
  assert.deepEqual(entries.map((entry) => entry.position), [0, 0.5, 0.75]);
  // A typed message with a note queued onto it shows only the typed part.
  assert.equal(entries[1].text, 'check the queue');
  assert.equal(entries[2].text, 'several lines of text');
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
  assert.equal(merged.length, 4);
  assert.equal(merged[3].text, 'just sent');
  assert.equal(merged[3].position, 1);
  assert.equal(merged[3].index, 200);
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
