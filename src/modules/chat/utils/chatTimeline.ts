import type { ChatMessage, ChatTimelineEntry, TranscriptMessageTarget } from '@/shared/types';
import { isOwnPromptMessage } from '@/modules/chat/hooks/useOwnMessageJump';
import { splitUserTurn } from '@/modules/chat/utils/peerMessages';

/** A user turn as `GET /api/providers/sessions/:id/prompts` lists it. */
export type SessionUserPrompt = {
  index: number;
  timestamp: string;
  anchorId?: string;
  /** Absent from servers older than the inter-chat marks; the client then tells the two apart itself. */
  kind?: 'own' | 'peer';
  sender?: string;
  text: string;
  truncated: boolean;
};

/** The whole response: every user turn, and the transcript length their indexes count against. */
export type SessionUserPrompts = {
  total: number;
  prompts: SessionUserPrompt[];
};

const PREVIEW_LENGTH = 280;

const oneLine = (content: string) => {
  const text = content.trim().replace(/\s+/g, ' ');
  return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}…` : text;
};

/** The user's own words in a turn, without the notes other chats queued onto it. */
function ownPreview(content: string): string {
  const { peerParts, ownText } = splitUserTurn(content);
  return oneLine(peerParts.length > 0 ? ownText : content);
}

const sameMessage = (message: ChatMessage, target: Pick<TranscriptMessageTarget, 'timestamp' | 'anchorId'>) => (
  target.anchorId && message.transcriptAnchorId
    ? message.transcriptAnchorId === target.anchorId
    : String(message.timestamp) === target.timestamp
);

/** Index of the user message `target` names among loaded messages, or -1. */
export function findTranscriptMessageIndex(
  messages: ChatMessage[],
  target: Pick<TranscriptMessageTarget, 'timestamp' | 'anchorId'>,
): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.type === 'user' && sameMessage(message, target)) {
      return index;
    }
  }
  return -1;
}

/** The timeline's entries for the server's list of user turns, oldest first: the user's messages and notes from other chats. */
export function entriesFromPrompts(listed: SessionUserPrompts | null): ChatTimelineEntry[] {
  if (!listed) return [];
  const total = Math.max(listed.total, 1);
  const entries: ChatTimelineEntry[] = [];
  for (const prompt of listed.prompts) {
    const source = prompt.kind
      ?? (isOwnPromptMessage({ type: 'user', content: prompt.text, timestamp: prompt.timestamp }) ? 'own' : 'peer');
    entries.push({
      key: prompt.anchorId ?? `${prompt.timestamp}#${prompt.index}`,
      index: prompt.index,
      total,
      timestamp: prompt.timestamp,
      anchorId: prompt.anchorId,
      source,
      ...(prompt.sender ? { sender: prompt.sender } : {}),
      text: source === 'own' ? ownPreview(prompt.text) : oneLine(prompt.text),
      position: Math.min(prompt.index / total, 1),
    });
  }
  return entries;
}

/**
 * Adds the user's loaded messages the server's list does not have yet (sent
 * since it was fetched) at the end. `ownMessages` holds only messages that
 * pass `isOwnPromptMessage`. Returns `entries` itself when nothing is added.
 */
export function withUnlistedMessages(
  entries: ChatTimelineEntry[],
  listed: SessionUserPrompts | null,
  ownMessages: ChatMessage[],
): ChatTimelineEntry[] {
  const total = Math.max(listed?.total ?? 0, 1);
  const listedAnchors = new Set<string>();
  const listedTimestamps = new Set<string>();
  let newestListed = -Infinity;
  for (const prompt of listed?.prompts ?? []) {
    if (prompt.anchorId) listedAnchors.add(prompt.anchorId);
    listedTimestamps.add(prompt.timestamp);
    newestListed = Math.max(newestListed, Date.parse(prompt.timestamp) || -Infinity);
  }

  const added: ChatTimelineEntry[] = [];
  for (const message of ownMessages) {
    const timestamp = String(message.timestamp);
    if (message.transcriptAnchorId ? listedAnchors.has(message.transcriptAnchorId) : listedTimestamps.has(timestamp)) continue;
    // Older ones are on the list, or were left out of it on purpose.
    if (new Date(message.timestamp).getTime() <= newestListed) continue;
    added.push({
      key: message.transcriptAnchorId ?? `live#${timestamp}`,
      index: total,
      total,
      timestamp,
      anchorId: message.transcriptAnchorId,
      source: 'own',
      text: ownPreview(String(message.content)),
      position: 1,
    });
  }
  return added.length > 0 ? [...entries, ...added] : entries;
}

/** A point where a pixel offset in the scrolled transcript is known to sit at a timeline position. */
export type TimelineAnchor = { offset: number; position: number };

/**
 * The timeline position of a pixel offset in the transcript, interpolated
 * between the anchors around it. Anchors must be sorted by offset; one whose
 * position runs backwards is skipped so the result never decreases.
 */
export function positionAtOffset(anchors: TimelineAnchor[], offset: number): number {
  if (anchors.length === 0) return 0;
  let previous = anchors[0];
  if (offset <= previous.offset) return previous.position;
  for (let i = 1; i < anchors.length; i += 1) {
    const next = anchors[i];
    if (next.position < previous.position) continue;
    if (offset <= next.offset) {
      const span = next.offset - previous.offset;
      const ratio = span > 0 ? (offset - previous.offset) / span : 1;
      return previous.position + ratio * (next.position - previous.position);
    }
    previous = next;
  }
  return previous.position;
}

/** The entry nearest to a timeline position; entries are sorted by position. */
export function nearestEntryIndex(entries: Pick<ChatTimelineEntry, 'position'>[], position: number): number {
  if (entries.length === 0) return -1;
  let low = 0;
  let high = entries.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (entries[middle].position < position) low = middle + 1;
    else high = middle;
  }
  if (low > 0 && position - entries[low - 1].position <= entries[low].position - position) {
    return low - 1;
  }
  return low;
}

/**
 * The part of the conversation the rail shows: from `start`, one `1 / zoom`
 * of it. Zoom 1 is the whole conversation.
 */
export type TimelineView = { start: number; zoom: number };

/** The whole conversation on the rail. */
export const FIT_TIMELINE_VIEW: TimelineView = { start: 0, zoom: 1 };

/** Past this, a chat of tens of thousands of messages still has room between marks. */
export const MAX_TIMELINE_ZOOM = 64;

/** Keeps a view's zoom within bounds and its window inside the conversation. */
export function clampTimelineView({ start, zoom }: TimelineView): TimelineView {
  const nextZoom = Math.min(Math.max(Number.isFinite(zoom) ? zoom : 1, 1), MAX_TIMELINE_ZOOM);
  const maxStart = 1 - 1 / nextZoom;
  return { zoom: nextZoom, start: Math.min(Math.max(Number.isFinite(start) ? start : 0, 0), maxStart) };
}

/** Where a timeline position falls on the rail, 0 at its top and 1 at its bottom; outside 0..1 is off the rail. */
export function railFraction(view: TimelineView, position: number): number {
  return (position - view.start) * view.zoom;
}

/** The timeline position at a point of the rail, 0 at its top and 1 at its bottom. */
export function positionAtRailFraction(view: TimelineView, fraction: number): number {
  return view.start + fraction / view.zoom;
}

/** Zooms so the position at `fraction` of the rail stays under the pointer. */
export function zoomTimelineView(view: TimelineView, nextZoom: number, fraction: number): TimelineView {
  const anchor = positionAtRailFraction(view, fraction);
  const zoom = Math.min(Math.max(nextZoom, 1), MAX_TIMELINE_ZOOM);
  return clampTimelineView({ zoom, start: anchor - fraction / zoom });
}

/** Space the default zoom leaves between neighbouring marks. */
const DEFAULT_MARK_SPACING_PX = 20;

/**
 * The view a chat opens on: its newest messages, zoomed so their marks are
 * at least about `spacingPx` apart. Marks are spaced by transcript rows, not
 * evenly, so the zoom also makes the typical (median) gap among the newest
 * marks that wide. A chat whose marks already have room stays on the whole
 * conversation. Entries are oldest first.
 */
export function defaultTimelineView(
  entries: Pick<ChatTimelineEntry, 'position'>[],
  trackHeight: number,
  spacingPx = DEFAULT_MARK_SPACING_PX,
): TimelineView {
  const fits = Math.floor(trackHeight / spacingPx);
  if (trackHeight <= 0 || entries.length <= fits || fits < 2) return FIT_TIMELINE_VIEW;
  const newest = entries.slice(-fits);
  // The newest `fits` marks, plus a margin above the oldest of them so it does not sit on the rail's edge.
  const spanZoom = 1 / (Math.max(1 - newest[0].position, 1e-6) * (fits / (fits - 1)));
  const gaps = newest.slice(1).map((entry, i) => entry.position - newest[i].position).sort((a, b) => a - b);
  const medianGap = gaps[Math.floor(gaps.length / 2)];
  const gapZoom = medianGap > 0 ? spacingPx / (medianGap * trackHeight) : spanZoom;
  return clampTimelineView({ zoom: Math.max(spanZoom, gapZoom), start: 1 });
}

/** Moves a zoomed view by `railFractions` rail heights; positive is toward the newest messages. */
export function panTimelineView(view: TimelineView, railFractions: number): TimelineView {
  return clampTimelineView({ zoom: view.zoom, start: view.start + railFractions / view.zoom });
}

/** A zoomed view that shows the band, unchanged when it already does. */
export function viewShowingBand(view: TimelineView, band: { top: number; bottom: number }): TimelineView {
  const end = view.start + 1 / view.zoom;
  if (view.zoom <= 1 || (band.top >= view.start && band.bottom <= end)) return view;
  return clampTimelineView({ zoom: view.zoom, start: (band.top + band.bottom) / 2 - 0.5 / view.zoom });
}

/**
 * One mark per pixel bucket of the rail, for the entries inside the view, so a
 * chat with thousands of messages draws a few hundred elements. Each mark
 * keeps the newest entry of its bucket.
 */
export function bucketMarks(
  entries: ChatTimelineEntry[],
  trackHeight: number,
  view: TimelineView = FIT_TIMELINE_VIEW,
  bucketPx = 3,
): { top: number; entry: ChatTimelineEntry }[] {
  const marks = new Map<number, { top: number; entry: ChatTimelineEntry }>();
  if (trackHeight <= 0) return [];
  for (const entry of entries) {
    const fraction = railFraction(view, entry.position);
    if (fraction < 0 || fraction > 1) continue;
    const top = fraction * trackHeight;
    marks.set(Math.round(top / bucketPx), { top, entry });
  }
  return [...marks.values()];
}

/**
 * The marks that get a label, oldest first: each at least `minGapPx` below the
 * last labelled one, so labels never overlap.
 */
export function labelledMarks<T extends { top: number }>(marks: T[], minGapPx: number): T[] {
  const labelled: T[] = [];
  for (const mark of marks) {
    const previous = labelled[labelled.length - 1];
    if (!previous || mark.top - previous.top >= minGapPx) labelled.push(mark);
  }
  return labelled;
}
