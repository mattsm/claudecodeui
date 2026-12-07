import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ListOrdered, Loader2, X } from 'lucide-react';

import type { ChatTimelineEntry } from '@/shared/types';
import { bucketMarks, nearestEntryIndex, positionAtOffset } from '@/modules/chat/utils/chatTimeline';
import type { TimelineAnchor } from '@/modules/chat/utils/chatTimeline';
import { formatMessageTimestamp } from '@/modules/chat/utils/messageTimestamp';

/** How close the pointer must be to a mark, in pixels, for its preview to show. */
const HOVER_DISTANCE_PX = 10;
const PREVIEW_HALF_HEIGHT_PX = 40;
/**
 * The quick-settings tab is fixed to the window's right edge, about 38px wide,
 * and can be dragged to any height; the rail and the list keep out of that strip.
 */
const WINDOW_EDGE_TAB_CLEARANCE_PX = 40;

type ChatTimelineProps = {
  entries: ChatTimelineEntry[];
  scrollContainerRef: RefObject<HTMLDivElement>;
  /** Timeline position of the oldest loaded message: 0 once the whole transcript is loaded. */
  loadedStartPosition: number;
  /** The list of the user's messages is open. */
  listOpen: boolean;
  onListOpenChange: (open: boolean) => void;
  /** Scrolls the transcript to an entry, loading older history first when needed. */
  onSelect: (entry: ChatTimelineEntry) => Promise<boolean>;
};

const isNarrowScreen = () => typeof window !== 'undefined' && window.matchMedia?.('(max-width: 639px)').matches;

/**
 * Rendered by chat's ChatMessagesPane at the right edge of the transcript:
 * one mark per message the user sent, placed at its point in the whole
 * conversation, with the part on screen shaded. A mark previews its message on
 * hover and scrolls to it on click; the list opens from the button above it.
 * Phones get only the list, opened from a button next to the export menu.
 */
function ChatTimeline({
  entries,
  scrollContainerRef,
  loadedStartPosition,
  listOpen,
  onListOpenChange,
  onSelect,
}: ChatTimelineProps) {
  const { t } = useTranslation('chat');
  const columnRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const anchorsRef = useRef<TimelineAnchor[]>([]);
  // The track's height in pixels; marks are bucketed and placed by it.
  const [trackHeight, setTrackHeight] = useState(0);
  // The part of the conversation on screen, as timeline positions.
  const [band, setBand] = useState({ top: 0, bottom: 1 });
  // The entry previewed beside the rail: the one under the pointer, or the one tapped once on a touch screen.
  const [previewEntry, setPreviewEntry] = useState<ChatTimelineEntry | null>(null);
  // The entry whose jump is still loading older history, shown with a spinner.
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  // Room kept free for the quick-settings tab when the chat reaches the window's
  // right edge: beside the rail on wider screens, beside the list on a phone.
  const [edgeClearance, setEdgeClearance] = useState({ rail: 0, list: 0 });

  const updateEdgeClearance = useCallback(() => {
    const column = columnRef.current;
    if (!column) return;
    // Measured without the clearance already applied, so applying it does not undo it.
    const freeEdge = column.getBoundingClientRect().right + (parseFloat(getComputedStyle(column).marginRight) || 0);
    const clearance = window.innerWidth - freeEdge < WINDOW_EDGE_TAB_CLEARANCE_PX ? WINDOW_EDGE_TAB_CLEARANCE_PX : 0;
    const next = isNarrowScreen() ? { rail: 0, list: clearance } : { rail: clearance, list: 0 };
    setEdgeClearance((current) => (current.rail === next.rail && current.list === next.list ? current : next));
  }, []);

  const updateBand = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const anchors = anchorsRef.current;
    setBand({
      top: positionAtOffset(anchors, container.scrollTop),
      bottom: positionAtOffset(anchors, container.scrollTop + container.clientHeight),
    });
  }, [scrollContainerRef]);

  // Pixel offsets of the user's rendered messages pin the timeline to the
  // transcript, so a message on screen always falls inside the shaded band.
  const measure = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const rowTops = new Map<string, number>();
    let firstRowTop: number | null = null;
    for (const row of container.querySelectorAll<HTMLElement>('[data-message-timestamp]')) {
      const timestamp = row.dataset.messageTimestamp;
      if (firstRowTop === null) firstRowTop = row.offsetTop;
      if (timestamp && !rowTops.has(timestamp)) rowTops.set(timestamp, row.offsetTop);
    }
    const anchors: TimelineAnchor[] = [{ offset: firstRowTop ?? 0, position: loadedStartPosition }];
    for (const entry of entries) {
      const top = rowTops.get(entry.timestamp);
      if (top !== undefined) anchors.push({ offset: top, position: entry.position });
    }
    anchors.push({ offset: container.scrollHeight, position: 1 });
    anchors.sort((a, b) => a.offset - b.offset);
    anchorsRef.current = anchors;
    updateEdgeClearance();
    setTrackHeight(trackRef.current?.clientHeight ?? 0);
    updateBand();
  }, [entries, loadedStartPosition, scrollContainerRef, updateBand, updateEdgeClearance]);

  useLayoutEffect(() => {
    measure();
  }, [measure]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return undefined;
    let frame = 0;
    const schedule = (work: () => void) => () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        work();
      });
    };
    const onScroll = schedule(updateBand);
    container.addEventListener('scroll', onScroll, { passive: true });
    const onWindowResize = schedule(measure);
    window.addEventListener('resize', onWindowResize);
    // Rows change height as they mount, stream and load older pages.
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule(measure));
    if (resizeObserver) {
      resizeObserver.observe(container);
      for (const child of container.children) resizeObserver.observe(child);
      if (trackRef.current) resizeObserver.observe(trackRef.current);
    }
    return () => {
      container.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onWindowResize);
      resizeObserver?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [measure, scrollContainerRef, updateBand]);

  const marks = useMemo(() => bucketMarks(entries, trackHeight), [entries, trackHeight]);

  const select = useCallback(async (entry: ChatTimelineEntry) => {
    setPendingKey(entry.key);
    try {
      await onSelect(entry);
    } finally {
      setPendingKey((current) => (current === entry.key ? null : current));
    }
  }, [onSelect]);

  // Clicks carry no pointer type in React; the press before one does.
  const pointerTypeRef = useRef('mouse');

  const entryAtPointer = (event: ReactMouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return { entry: null, distance: Infinity };
    const y = event.clientY - rect.top;
    const index = nearestEntryIndex(entries, y / rect.height);
    const entry = index >= 0 ? entries[index] : null;
    return { entry, distance: entry ? Math.abs(entry.position * rect.height - y) : Infinity };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    const { entry, distance } = entryAtPointer(event);
    setPreviewEntry(entry && distance <= HOVER_DISTANCE_PX ? entry : null);
  };

  const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    // A click anywhere on the rail goes to the nearest message, like a scrollbar.
    const { entry } = entryAtPointer(event);
    if (!entry) return;
    // A touch screen has no hover: the first tap previews, a second tap on the same mark goes.
    if (pointerTypeRef.current === 'touch' && previewEntry?.key !== entry.key) {
      setPreviewEntry(entry);
      return;
    }
    setPreviewEntry(null);
    void select(entry);
  };

  // The list opens at its newest message, with what is on screen highlighted.
  useLayoutEffect(() => {
    if (!listOpen || !listRef.current) return;
    const current = listRef.current.querySelector<HTMLElement>('[data-on-screen="true"]');
    if (current) {
      current.scrollIntoView({ block: 'nearest' });
    } else {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
    // Only on opening; following the band while the user browses would yank the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listOpen]);

  useEffect(() => {
    if (!listOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onListOpenChange(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || panelRef.current?.contains(target) || target.closest('[data-chat-timeline-toggle]')) return;
      onListOpenChange(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [listOpen, onListOpenChange]);

  const isOnScreen = (entry: ChatTimelineEntry) => entry.position >= band.top - 1e-6 && entry.position <= band.bottom + 1e-6;
  const previewTop = previewEntry
    ? Math.min(Math.max(previewEntry.position * trackHeight, PREVIEW_HALF_HEIGHT_PX), Math.max(trackHeight - PREVIEW_HALF_HEIGHT_PX, PREVIEW_HALF_HEIGHT_PX))
    : 0;
  const previewTime = previewEntry ? formatMessageTimestamp(previewEntry.timestamp)?.short : null;

  return (
    <div
      ref={columnRef}
      className="relative z-20 flex w-0 flex-shrink-0 flex-col sm:w-5"
      style={edgeClearance.rail ? { marginRight: edgeClearance.rail } : undefined}
      data-testid="chat-timeline"
    >
      <button
        type="button"
        data-chat-timeline-toggle
        onClick={() => onListOpenChange(!listOpen)}
        aria-label={t('timeline.open')}
        aria-expanded={listOpen}
        title={t('timeline.open')}
        className={`mx-auto mt-3 hidden h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground sm:flex ${listOpen ? 'bg-accent text-foreground' : ''}`}
      >
        <ListOrdered className="h-3.5 w-3.5" aria-hidden />
      </button>

      <div
        ref={trackRef}
        role="presentation"
        data-testid="chat-timeline-track"
        onPointerDown={(event) => { pointerTypeRef.current = event.pointerType; }}
        onPointerMove={handlePointerMove}
        onPointerLeave={(event) => { if (event.pointerType !== 'touch') setPreviewEntry(null); }}
        onClick={handleClick}
        className="relative mx-auto mb-3 mt-2 hidden w-3 flex-1 cursor-pointer rounded-full bg-muted/60 dark:bg-muted/40 sm:block"
      >
        <div
          className="pointer-events-none absolute inset-x-0 rounded-full bg-foreground/15 dark:bg-foreground/20"
          style={{ top: `${band.top * 100}%`, height: `max(6px, ${(band.bottom - band.top) * 100}%)` }}
        />
        {marks.map(({ top, entry }) => (
          <div
            key={entry.key}
            data-testid="chat-timeline-mark"
            className={`pointer-events-none absolute -inset-x-0.5 h-[3px] -translate-y-1/2 rounded-full ${
              entry.key === pendingKey ? 'animate-pulse bg-primary' : isOnScreen(entry) ? 'bg-primary' : 'bg-primary/50 dark:bg-primary/60'
            } ${previewEntry?.key === entry.key ? '-inset-x-1 h-1 bg-primary' : ''}`}
            style={{ top }}
          />
        ))}
      </div>

      {previewEntry && (
        <div
          data-testid="chat-timeline-preview"
          className="pointer-events-none absolute right-full mr-1 w-72 -translate-y-1/2 rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg"
          style={{ top: (trackRef.current?.offsetTop ?? 0) + previewTop }}
        >
          <div className="mb-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            {previewTime}
            {pendingKey === previewEntry.key && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
          </div>
          <div className="line-clamp-3 break-words">{previewEntry.text}</div>
        </div>
      )}

      {listOpen && (
        <div
          ref={panelRef}
          data-testid="chat-timeline-list"
          className="absolute right-full top-12 mr-2 flex max-h-[min(32rem,calc(100%-5rem))] w-80 max-w-[calc(100vw-4rem)] flex-col rounded-xl border border-border bg-popover text-popover-foreground shadow-xl sm:top-2"
          style={edgeClearance.list ? { marginRight: 8 + edgeClearance.list } : undefined}
        >
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <span className="text-xs font-medium">
              {t('timeline.heading')}
              <span className="ml-1.5 text-muted-foreground">{entries.length}</span>
            </span>
            <button
              type="button"
              onClick={() => onListOpenChange(false)}
              aria-label={t('timeline.close')}
              className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
          {entries.length === 0 ? (
            <p className="px-3 py-4 text-xs text-muted-foreground">{t('timeline.empty')}</p>
          ) : (
            <ul ref={listRef} className="min-h-0 flex-1 overflow-y-auto py-1">
              {entries.map((entry) => {
                const onScreen = isOnScreen(entry);
                return (
                  <li key={entry.key}>
                    <button
                      type="button"
                      data-on-screen={onScreen}
                      onClick={() => {
                        if (isNarrowScreen()) onListOpenChange(false);
                        void select(entry);
                      }}
                      className={`flex w-full gap-2 px-3 py-1.5 text-left text-xs hover:bg-accent ${onScreen ? 'bg-accent/60' : ''}`}
                    >
                      <span className={`mt-1.5 h-1.5 w-1.5 flex-shrink-0 rounded-full ${onScreen ? 'bg-primary' : 'bg-muted-foreground/40'}`} />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          {formatMessageTimestamp(entry.timestamp)?.short}
                          {pendingKey === entry.key && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
                        </span>
                        <span className="line-clamp-2 break-words">{entry.text}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Rendered by chat's ChatMessagesPane next to the export menu on phones,
 * where the timeline's rail does not fit, to open the list of the user's messages.
 */
export function ChatTimelinePhoneToggle({ listOpen, onListOpenChange }: Pick<ChatTimelineProps, 'listOpen' | 'onListOpenChange'>) {
  const { t } = useTranslation('chat');
  return (
    <button
      type="button"
      data-chat-timeline-toggle
      onClick={() => onListOpenChange(!listOpen)}
      aria-label={t('timeline.open')}
      aria-expanded={listOpen}
      className={`flex h-8 w-8 items-center justify-center rounded-lg border border-border/50 bg-background text-muted-foreground hover:bg-accent hover:text-foreground sm:hidden ${listOpen ? 'bg-accent text-foreground' : ''}`}
    >
      <ListOrdered className="h-4 w-4" aria-hidden />
    </button>
  );
}

export default memo(ChatTimeline);
