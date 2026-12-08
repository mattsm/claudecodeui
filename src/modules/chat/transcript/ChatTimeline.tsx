import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronsUpDown, ListOrdered, Loader2, Minus, Plus, X } from 'lucide-react';

import type { ChatTimelineEntry } from '@/shared/types';
import {
  FIT_TIMELINE_VIEW,
  MAX_TIMELINE_ZOOM,
  bucketMarks,
  defaultTimelineView,
  labelledMarks,
  nearestEntryIndex,
  panTimelineView,
  positionAtOffset,
  positionAtRailFraction,
  railFraction,
  viewShowingBand,
  zoomTimelineView,
} from '@/modules/chat/utils/chatTimeline';
import type { TimelineAnchor, TimelineView } from '@/modules/chat/utils/chatTimeline';
import { formatMessageTimestamp } from '@/modules/chat/utils/messageTimestamp';

/** How close the pointer must be to a mark, in pixels, for its preview to show. */
const HOVER_DISTANCE_PX = 10;
const PREVIEW_HALF_HEIGHT_PX = 40;
/**
 * The quick-settings tab is fixed to the window's right edge, about 38px wide,
 * and can be dragged to any height; the rail and the list keep out of that strip.
 */
const WINDOW_EDGE_TAB_CLEARANCE_PX = 40;
/** One press of + or -. */
const ZOOM_BUTTON_STEP = 2;
/** Labels are one line of 11px text. */
const LABEL_MIN_GAP_PX = 18;
const LABELS_WIDTH_PX = 232;
/** After the user moves the rail, it stops following the chat's scroll for this long. */
const RAIL_INTERACTION_HOLD_MS = 1500;
const LIST_MIN_WIDTH_PX = 280;
const LIST_DEFAULT_WIDTH_PX = 320;
const LIST_MAX_WIDTH_PX = 900;
/** The list's text sizes, in pixels; A- and A+ step through them. */
const LIST_TEXT_SIZES = [12, 13, 14, 16, 18];
const LIST_DEFAULT_TEXT_SIZE = 12;
const SETTINGS_STORAGE_KEY = 'chat-timeline-view';

/** How the user left the list, kept per browser. */
type TimelineSettings = { listWidth: number; listTextSize: number };

/**
 * The rail's view of each chat the user zoomed or moved in this page, so
 * coming back to a chat finds the rail as it was left. A reload forgets them,
 * and a chat opens on its default view.
 */
const viewByChat = new Map<string, TimelineView>();

function readTimelineSettings(): TimelineSettings {
  const fallback = { listWidth: LIST_DEFAULT_WIDTH_PX, listTextSize: LIST_DEFAULT_TEXT_SIZE };
  try {
    const stored = JSON.parse(window.localStorage.getItem(SETTINGS_STORAGE_KEY) ?? '{}') as Partial<TimelineSettings>;
    return {
      listWidth: Math.min(Math.max(Number(stored.listWidth) || fallback.listWidth, LIST_MIN_WIDTH_PX), LIST_MAX_WIDTH_PX),
      listTextSize: LIST_TEXT_SIZES.includes(Number(stored.listTextSize)) ? Number(stored.listTextSize) : fallback.listTextSize,
    };
  } catch {
    return fallback;
  }
}

function writeTimelineSettings(settings: TimelineSettings) {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Without storage the choice lasts until the page reloads.
  }
}

type ChatTimelineProps = {
  entries: ChatTimelineEntry[];
  /** The chat shown; the rail keeps a view per chat while the page is open. */
  sessionKey: string | null;
  scrollContainerRef: RefObject<HTMLDivElement>;
  /** Timeline position of the oldest loaded message: 0 once the whole transcript is loaded. */
  loadedStartPosition: number;
  /** The list of the user's messages is open. */
  listOpen: boolean;
  onListOpenChange: (open: boolean) => void;
  /** Scrolls the transcript to an entry, loading older history first when needed. */
  onSelect: (entry: ChatTimelineEntry) => Promise<boolean>;
};

/** Notes from other chats are amber, apart from the blue of the user's own marks and the grey band. */
const PEER_TEXT_CLASS = 'text-amber-700 dark:text-amber-300';

function markColour(entry: ChatTimelineEntry, onScreen: boolean): string {
  if (entry.source === 'peer') return onScreen ? 'bg-amber-500 dark:bg-amber-400' : 'bg-amber-500/60 dark:bg-amber-400/60';
  return onScreen ? 'bg-primary' : 'bg-primary/50 dark:bg-primary/60';
}

const isNarrowScreen = () => typeof window !== 'undefined' && window.matchMedia?.('(max-width: 639px)').matches;

/**
 * Rendered by chat's ChatMessagesPane at the right edge of the transcript:
 * one mark per message the user sent, placed at its point in the whole
 * conversation, with the part on screen shaded. A mark previews its message on
 * hover and scrolls to it on click; the list opens from the button above it.
 * The rail zooms (wheel over it, a pinch, or its buttons), and while zoomed
 * its marks carry labels. Phones get only the list, opened from a button next
 * to the export menu.
 */
function ChatTimeline({
  entries,
  sessionKey,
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
  const lastRailInteractionRef = useRef(0);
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
  // List width and text size, as the user last left them.
  const [settings, setSettings] = useState(readTimelineSettings);
  // The part of the conversation the rail shows: the chat's default view until the user zooms or moves the rail.
  const [view, setView] = useState<TimelineView>(() => (sessionKey && viewByChat.get(sessionKey)) || FIT_TIMELINE_VIEW);
  const userMovedRailRef = useRef(Boolean(sessionKey && viewByChat.has(sessionKey)));
  const bandRef = useRef({ top: 0, bottom: 1 });
  // The pointer is over the rail or its labels; labels show only then, so they never sit over the chat for good.
  const [railHovered, setRailHovered] = useState(false);

  const zoomed = view.zoom > 1.001;

  const updateSettings = useCallback((patch: Partial<TimelineSettings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch };
      writeTimelineSettings(next);
      return next;
    });
  }, []);

  const changeView = useCallback((next: TimelineView) => {
    lastRailInteractionRef.current = Date.now();
    userMovedRailRef.current = true;
    setView(next);
  }, []);

  // Another chat opens on the view it was left with in this page, or on its default.
  const previousSessionKeyRef = useRef(sessionKey);
  useEffect(() => {
    if (previousSessionKeyRef.current === sessionKey) return;
    previousSessionKeyRef.current = sessionKey;
    const saved = sessionKey ? viewByChat.get(sessionKey) : undefined;
    userMovedRailRef.current = Boolean(saved);
    setView(saved ?? FIT_TIMELINE_VIEW);
  }, [sessionKey]);

  useEffect(() => {
    if (userMovedRailRef.current && sessionKey) viewByChat.set(sessionKey, view);
  }, [sessionKey, view]);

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

  // A zoomed rail follows the chat: when the part on screen scrolls out of the
  // rail's window, the window moves to it, unless the user just moved the rail.
  useEffect(() => {
    bandRef.current = band;
    if (Date.now() - lastRailInteractionRef.current < RAIL_INTERACTION_HOLD_MS) return;
    setView((current) => viewShowingBand(current, band));
  }, [band]);

  // Until the user zooms, the rail shows the newest messages with room between
  // their marks. Small changes (a new message) keep the current view.
  const defaultView = useMemo(() => defaultTimelineView(entries, trackHeight), [entries, trackHeight]);
  useEffect(() => {
    if (userMovedRailRef.current) return;
    setView((current) => (
      Math.abs(current.zoom - defaultView.zoom) / defaultView.zoom < 0.05
        ? current
        : viewShowingBand(defaultView, bandRef.current)
    ));
  }, [defaultView]);

  // The wheel zooms and pans the rail. React's wheel handler is passive and
  // cannot stop the page from scrolling, so the listener is attached here.
  useEffect(() => {
    const column = columnRef.current;
    if (!column) return undefined;
    const onWheel = (event: WheelEvent) => {
      const track = trackRef.current;
      if (!track || panelRef.current?.contains(event.target as Node)) return;
      const rect = track.getBoundingClientRect();
      if (rect.height <= 0) return;
      const fraction = Math.min(Math.max((event.clientY - rect.top) / rect.height, 0), 1);
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      lastRailInteractionRef.current = Date.now();
      setView((current) => {
        let next = current;
        if (event.ctrlKey || event.metaKey) {
          // A touchpad pinch arrives as a wheel event with Ctrl held.
          next = zoomTimelineView(current, current.zoom * Math.exp(-delta * 0.01), fraction);
        } else if (current.zoom <= 1.001) {
          // On the whole conversation, scrolling up zooms into the part under the pointer.
          if (delta < 0) next = zoomTimelineView(current, current.zoom * Math.exp(-delta * 0.006), fraction);
        } else {
          next = panTimelineView(current, delta / rect.height);
        }
        if (next !== current) userMovedRailRef.current = true;
        return next;
      });
      event.preventDefault();
    };
    column.addEventListener('wheel', onWheel, { passive: false });
    return () => column.removeEventListener('wheel', onWheel);
  }, []);

  const marks = useMemo(() => bucketMarks(entries, trackHeight, view), [entries, trackHeight, view]);
  const labels = useMemo(
    () => (zoomed ? labelledMarks(marks.slice().sort((a, b) => a.top - b.top), LABEL_MIN_GAP_PX) : []),
    [marks, zoomed],
  );
  const showLabels = zoomed && railHovered && !listOpen && labels.length > 0;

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
    const index = nearestEntryIndex(entries, positionAtRailFraction(view, y / rect.height));
    const entry = index >= 0 ? entries[index] : null;
    return { entry, distance: entry ? Math.abs(railFraction(view, entry.position) * rect.height - y) : Infinity };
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

  // The buttons zoom around the part on screen, so it stays on the rail.
  const zoomByButton = (factor: number) => {
    const bandMiddle = (band.top + band.bottom) / 2;
    const fraction = Math.min(Math.max(railFraction(view, bandMiddle), 0), 1);
    changeView(zoomTimelineView(view, view.zoom * factor, fraction));
  };

  const startListResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = settings.listWidth;
    const paneLeft = scrollContainerRef.current?.getBoundingClientRect().left ?? 0;
    const panelRight = panelRef.current?.getBoundingClientRect().right ?? window.innerWidth;
    const maxWidth = Math.max(LIST_MIN_WIDTH_PX, Math.min(LIST_MAX_WIDTH_PX, panelRight - paneLeft - 16));
    let width = startWidth;
    const onMove = (moveEvent: PointerEvent) => {
      width = Math.min(Math.max(startWidth + startX - moveEvent.clientX, LIST_MIN_WIDTH_PX), maxWidth);
      setSettings((current) => ({ ...current, listWidth: width }));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      updateSettings({ listWidth: width });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const textSizeIndex = LIST_TEXT_SIZES.indexOf(settings.listTextSize);
  const stepTextSize = (step: number) => {
    const next = LIST_TEXT_SIZES[Math.min(Math.max(textSizeIndex + step, 0), LIST_TEXT_SIZES.length - 1)];
    updateSettings({ listTextSize: next });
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
  const previewY = previewEntry ? railFraction(view, previewEntry.position) * trackHeight : 0;
  const previewTop = Math.min(Math.max(previewY, PREVIEW_HALF_HEIGHT_PX), Math.max(trackHeight - PREVIEW_HALF_HEIGHT_PX, PREVIEW_HALF_HEIGHT_PX));
  const previewTime = previewEntry ? formatMessageTimestamp(previewEntry.timestamp)?.short : null;
  const peerCount = entries.reduce((count, entry) => count + (entry.source === 'peer' ? 1 : 0), 0);
  const ownCount = entries.length - peerCount;
  const senderLabel = (entry: ChatTimelineEntry) => (
    entry.sender ? t('timeline.fromChat', { name: entry.sender }) : t('timeline.fromAnotherChat')
  );
  const trackTop = trackRef.current?.offsetTop ?? 0;
  const bandTop = railFraction(view, band.top) * trackHeight;
  const bandHeight = Math.max(6, (band.bottom - band.top) * view.zoom * trackHeight);
  const railButtonClass = 'mx-auto hidden h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40 sm:flex';

  return (
    <div
      ref={columnRef}
      className="relative z-20 flex w-0 flex-shrink-0 flex-col sm:w-5"
      style={edgeClearance.rail ? { marginRight: edgeClearance.rail } : undefined}
      onPointerEnter={(event) => { if (event.pointerType !== 'touch') setRailHovered(true); }}
      onPointerLeave={() => setRailHovered(false)}
      data-testid="chat-timeline"
      data-zoom={view.zoom.toFixed(2)}
      data-view-start={view.start.toFixed(4)}
    >
      <button
        type="button"
        data-chat-timeline-toggle
        onClick={() => onListOpenChange(!listOpen)}
        aria-label={t('timeline.open')}
        aria-expanded={listOpen}
        title={t('timeline.open')}
        className={`${railButtonClass} mt-3 ${listOpen ? 'bg-accent text-foreground' : ''}`}
      >
        <ListOrdered className="h-3.5 w-3.5" aria-hidden />
      </button>
      <button
        type="button"
        onClick={() => zoomByButton(ZOOM_BUTTON_STEP)}
        disabled={view.zoom >= MAX_TIMELINE_ZOOM}
        aria-label={t('timeline.zoomIn')}
        title={t('timeline.zoomIn')}
        className={`${railButtonClass} mt-1`}
      >
        <Plus className="h-3.5 w-3.5" aria-hidden />
      </button>
      <button
        type="button"
        onClick={() => zoomByButton(1 / ZOOM_BUTTON_STEP)}
        disabled={!zoomed}
        aria-label={t('timeline.zoomOut')}
        title={t('timeline.zoomOut')}
        className={railButtonClass}
      >
        <Minus className="h-3.5 w-3.5" aria-hidden />
      </button>
      <button
        type="button"
        onClick={() => changeView(FIT_TIMELINE_VIEW)}
        disabled={!zoomed}
        aria-label={t('timeline.zoomFit')}
        title={t('timeline.zoomFit')}
        className={railButtonClass}
      >
        <ChevronsUpDown className="h-3.5 w-3.5" aria-hidden />
      </button>

      <div
        ref={trackRef}
        role="presentation"
        data-testid="chat-timeline-track"
        onPointerDown={(event) => { pointerTypeRef.current = event.pointerType; }}
        onPointerMove={handlePointerMove}
        onPointerLeave={(event) => { if (event.pointerType !== 'touch') setPreviewEntry(null); }}
        onClick={handleClick}
        className="relative mx-auto mb-3 mt-2 hidden w-3 flex-1 cursor-pointer overflow-hidden rounded-full bg-muted/60 dark:bg-muted/40 sm:block"
      >
        <div
          className="pointer-events-none absolute inset-x-0 rounded-full bg-foreground/15 dark:bg-foreground/20"
          style={{ top: bandTop, height: bandHeight }}
        />
        {marks.map(({ top, entry }) => (
          <div
            key={entry.key}
            data-testid="chat-timeline-mark"
            data-source={entry.source}
            className={`pointer-events-none absolute -inset-x-0.5 h-[3px] -translate-y-1/2 rounded-full ${markColour(entry, isOnScreen(entry))} ${
              entry.key === pendingKey ? 'animate-pulse' : ''
            } ${previewEntry?.key === entry.key ? '-inset-x-1 h-1' : ''}`}
            style={{ top }}
          />
        ))}
      </div>

      {zoomed && trackHeight > 0 && (
        // Where the zoomed rail's window sits in the whole conversation.
        <div
          data-testid="chat-timeline-zoom-window"
          className="pointer-events-none absolute right-0 hidden w-0.5 rounded-full bg-primary/40 sm:block"
          style={{ top: trackTop + view.start * trackHeight, height: Math.max(4, trackHeight / view.zoom) }}
        />
      )}

      {showLabels && (
        <div
          data-testid="chat-timeline-labels"
          className="absolute right-full hidden border-r border-border/60 bg-background/95 backdrop-blur-sm sm:block"
          style={{ top: trackTop, height: trackHeight, width: LABELS_WIDTH_PX }}
        >
          {labels.map(({ top, entry }) => (
            <button
              key={entry.key}
              type="button"
              data-testid="chat-timeline-label"
              onClick={() => { void select(entry); }}
              className={`absolute inset-x-0 flex -translate-y-1/2 items-baseline gap-1.5 truncate px-2 text-left text-[11px] leading-4 hover:bg-accent ${
                isOnScreen(entry) ? 'text-foreground' : 'text-muted-foreground'
              }`}
              style={{ top }}
            >
              <span className="flex-shrink-0 tabular-nums text-muted-foreground/80">{formatMessageTimestamp(entry.timestamp)?.short}</span>
              {entry.source === 'peer' && <span className={`flex-shrink-0 ${PEER_TEXT_CLASS}`}>{senderLabel(entry)}:</span>}
              <span className="truncate">{entry.text}</span>
            </button>
          ))}
        </div>
      )}

      {previewEntry && (
        <div
          data-testid="chat-timeline-preview"
          className="pointer-events-none absolute right-full mr-1 w-72 -translate-y-1/2 rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg"
          style={{ top: trackTop + previewTop, marginRight: showLabels ? LABELS_WIDTH_PX + 8 : undefined }}
        >
          <div className="mb-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            {previewEntry.source === 'peer' && <span className={`font-medium ${PEER_TEXT_CLASS}`}>{senderLabel(previewEntry)}</span>}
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
          className="absolute right-full top-12 mr-2 flex max-h-[min(40rem,calc(100%-5rem))] max-w-[calc(100vw-4rem)] flex-col rounded-xl border border-border bg-popover text-popover-foreground shadow-xl sm:top-2"
          style={{ width: settings.listWidth, ...(edgeClearance.list ? { marginRight: 8 + edgeClearance.list } : {}) }}
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('timeline.resize')}
            title={t('timeline.resize')}
            data-testid="chat-timeline-list-resize"
            onPointerDown={startListResize}
            className="absolute inset-y-0 -left-1 z-10 hidden w-2 cursor-ew-resize rounded-l-xl hover:bg-primary/20 sm:block"
          />
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <span className="min-w-0 truncate text-xs font-medium">
              {t('timeline.heading')}
              <span className="ml-1.5 text-muted-foreground">{ownCount}</span>
              {peerCount > 0 && (
                <span className={`ml-1.5 font-normal ${PEER_TEXT_CLASS}`}>{t('timeline.peerCount', { count: peerCount })}</span>
              )}
            </span>
            <span className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => stepTextSize(-1)}
                disabled={textSizeIndex <= 0}
                aria-label={t('timeline.textSmaller')}
                title={t('timeline.textSmaller')}
                className="flex h-6 min-w-6 items-center justify-center rounded px-1 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                A−
              </button>
              <button
                type="button"
                onClick={() => stepTextSize(1)}
                disabled={textSizeIndex >= LIST_TEXT_SIZES.length - 1}
                aria-label={t('timeline.textLarger')}
                title={t('timeline.textLarger')}
                className="flex h-6 min-w-6 items-center justify-center rounded px-1 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                A+
              </button>
              <button
                type="button"
                onClick={() => onListOpenChange(false)}
                aria-label={t('timeline.close')}
                className="ml-1 flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </span>
          </div>
          {entries.length === 0 ? (
            <p className="px-3 py-4 text-xs text-muted-foreground">{t('timeline.empty')}</p>
          ) : (
            <ul ref={listRef} className="min-h-0 flex-1 overflow-y-auto py-1" style={{ fontSize: settings.listTextSize }}>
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
                      className={`flex w-full gap-2 px-3 py-1.5 text-left leading-snug hover:bg-accent ${onScreen ? 'bg-accent/60' : ''}`}
                    >
                      <span
                        data-source={entry.source}
                        className={`mt-[0.5em] h-1.5 w-1.5 flex-shrink-0 rounded-full ${markColour(entry, onScreen)}`}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-[0.9em] text-muted-foreground">
                          {entry.source === 'peer' && <span className={`font-medium ${PEER_TEXT_CLASS}`}>{senderLabel(entry)}</span>}
                          {formatMessageTimestamp(entry.timestamp)?.short}
                          {pendingKey === entry.key && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
                        </span>
                        <span className={`line-clamp-2 break-words ${entry.source === 'peer' ? 'text-muted-foreground' : ''}`}>{entry.text}</span>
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
