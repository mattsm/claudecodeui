import { Pin } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useAgentPins } from '@/modules/agent-pins/context/AgentPinsContext';
import PinCard, { PinChip, PinStateDot } from '@/modules/agent-pins/PinCard';
import type { AgentPin } from '@/shared/types';
import { cn } from '@/shared/utils';

const POPOVER_WIDTH_PX = 320;
const VIEWPORT_MARGIN_PX = 8;
/** Room kept for the "+N" button when not every pin fits. */
const OVERFLOW_BUTTON_RESERVE_PX = 40;
const CHIP_GAP_PX = 4;

type PopoverProps = {
  anchorRef: RefObject<HTMLElement>;
  align: 'left' | 'right';
  onClose: () => void;
  label: string;
  children: ReactNode;
};

/**
 * A panel under its anchor, in a portal: the pin strip clips its overflow, so
 * a panel inside it would be cut off.
 */
function Popover({ anchorRef, align, onClose, label, children }: PopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Where the panel sits, read from the anchor once it is on screen.
  const [position, setPosition] = useState<{ top: number; left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(POPOVER_WIDTH_PX, window.innerWidth - 2 * VIEWPORT_MARGIN_PX);
    const wanted = align === 'left' ? rect.left : rect.right - width;
    const left = Math.min(Math.max(VIEWPORT_MARGIN_PX, wanted), window.innerWidth - width - VIEWPORT_MARGIN_PX);
    setPosition({ top: rect.bottom + 6, left, width });
  }, [anchorRef, align]);

  useEffect(() => {
    const handlePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panelRef.current?.contains(target) && !anchorRef.current?.contains(target)) {
        onClose();
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', handlePointer);
    document.addEventListener('keydown', handleKey);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('pointerdown', handlePointer);
      document.removeEventListener('keydown', handleKey);
      window.removeEventListener('resize', onClose);
    };
  }, [anchorRef, onClose]);

  if (!position) return null;
  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      data-testid="agent-pins-popover"
      style={{ top: position.top, left: position.left, width: position.width }}
      className="fixed z-50 max-h-[70vh] overflow-y-auto rounded-lg border border-border bg-popover py-1 text-popover-foreground shadow-lg"
    >
      {children}
    </div>,
    document.body,
  );
}

type TopBarPinsProps = {
  /** Phone: one button with a count instead of the strip. */
  compact: boolean;
  onOpenChat: (sessionId: string) => void;
  /** Opens a local path the way chat links do, in the editor side panel. */
  onOpenPath: (path: string) => void;
};

/** Rendered by the project-workspace module in the workspace header: the pins agents set, from every chat. */
export default function TopBarPins({ compact, onOpenChat, onOpenPath }: TopBarPinsProps) {
  const { t } = useTranslation();
  const { pins, now, remove } = useAgentPins();
  const stripRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const overflowButtonRef = useRef<HTMLButtonElement>(null);
  const openChipRef = useRef<HTMLButtonElement>(null);
  // How many pins fit in the strip beside the tabs; the rest go to the "+N" list.
  const [fitCount, setFitCount] = useState(pins.length);
  // The pin whose panel is open, or 'overflow' for the list of pins that did not fit.
  const [openTarget, setOpenTarget] = useState<number | 'overflow' | null>(null);

  const measure = useCallback(() => {
    const strip = stripRef.current;
    const chips = measureRef.current?.children;
    if (!strip || !chips) return;
    const available = strip.clientWidth;
    const widths = Array.from(chips, (chip) => (chip as HTMLElement).offsetWidth);
    const total = widths.reduce((sum, width, index) => sum + width + (index ? CHIP_GAP_PX : 0), 0);
    if (total <= available) {
      setFitCount(widths.length);
      return;
    }
    let used = 0;
    let count = 0;
    for (const width of widths) {
      const next = used + (count ? CHIP_GAP_PX : 0) + width;
      if (next > available - OVERFLOW_BUTTON_RESERVE_PX) break;
      used = next;
      count += 1;
    }
    setFitCount(count);
  }, []);

  useLayoutEffect(() => {
    if (!compact) measure();
  }, [compact, measure, pins, now]);

  useEffect(() => {
    const strip = stripRef.current;
    if (compact || !strip) return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [compact, measure]);

  const close = useCallback(() => setOpenTarget(null), []);

  const openPath = useCallback((path: string) => {
    setOpenTarget(null);
    onOpenPath(path);
  }, [onOpenPath]);

  const openChat = useCallback((sessionId: string) => {
    setOpenTarget(null);
    onOpenChat(sessionId);
  }, [onOpenChat]);

  const unpin = useCallback((id: number) => {
    void remove(id);
  }, [remove]);

  const renderCards = (list: AgentPin[]) => list.map((pin, index) => (
    <div key={pin.id} className={cn(index > 0 && 'border-t border-border/60')}>
      <PinCard pin={pin} now={now} onOpenChat={openChat} onOpenPath={openPath} onUnpin={unpin} />
    </div>
  ));

  const listLabel = t('agentPins.listLabel', { defaultValue: 'Pinned by agents' });

  if (compact) {
    if (pins.length === 0) return null;
    const attention = pins.some((pin) => pin.state === 'error')
      ? 'error'
      : pins.some((pin) => pin.state === 'warning') ? 'warning' : null;
    return (
      <>
        <button
          ref={overflowButtonRef}
          type="button"
          onClick={() => setOpenTarget(openTarget === 'overflow' ? null : 'overflow')}
          aria-expanded={openTarget === 'overflow'}
          aria-label={t('agentPins.compactLabel', { defaultValue: '{{count}} pinned by agents', count: pins.length })}
          data-testid="agent-pins-compact"
          className="relative flex h-7 flex-shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Pin className="h-4 w-4" />
          <span className="font-medium tabular-nums text-foreground">{pins.length}</span>
          {attention && (
            <span className="absolute right-0.5 top-0.5">
              <PinStateDot state={attention} />
            </span>
          )}
        </button>
        {openTarget === 'overflow' && (
          <Popover anchorRef={overflowButtonRef} align="right" onClose={close} label={listLabel}>
            {renderCards(pins)}
          </Popover>
        )}
      </>
    );
  }

  const shown = pins.slice(0, fitCount);
  const hidden = pins.slice(fitCount);
  const openPin = typeof openTarget === 'number' ? pins.find((pin) => pin.id === openTarget) ?? null : null;

  return (
    <div ref={stripRef} data-testid="agent-pins-strip" className="relative flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
      {/* Off-screen copies of every chip, so the strip knows each width before it picks what fits. */}
      <div ref={measureRef} aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 flex gap-1">
        {pins.map((pin) => <PinChip key={pin.id} pin={pin} now={now} />)}
      </div>
      {shown.map((pin) => (
        <PinChip
          key={pin.id}
          pin={pin}
          now={now}
          isOpen={openTarget === pin.id}
          chipRef={openTarget === pin.id ? openChipRef : undefined}
          onClick={() => setOpenTarget(openTarget === pin.id ? null : pin.id)}
        />
      ))}
      {hidden.length > 0 && (
        <button
          ref={overflowButtonRef}
          type="button"
          onClick={() => setOpenTarget(openTarget === 'overflow' ? null : 'overflow')}
          aria-expanded={openTarget === 'overflow'}
          aria-label={t('agentPins.moreLabel', { defaultValue: '{{count}} more pinned by agents', count: hidden.length })}
          data-testid="agent-pins-more"
          className={cn(
            'flex h-7 flex-shrink-0 items-center gap-1 rounded-md border border-border/60 px-1.5 text-xs font-medium tabular-nums transition-colors',
            openTarget === 'overflow' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground',
          )}
        >
          {shown.length === 0 && <Pin className="h-3.5 w-3.5" />}
          {shown.length === 0 ? hidden.length : `+${hidden.length}`}
        </button>
      )}
      {openPin && (
        <Popover anchorRef={openChipRef} align="left" onClose={close} label={openPin.title}>
          {renderCards([openPin])}
        </Popover>
      )}
      {openTarget === 'overflow' && hidden.length > 0 && (
        <Popover anchorRef={overflowButtonRef} align="right" onClose={close} label={listLabel}>
          {renderCards(hidden)}
        </Popover>
      )}
    </div>
  );
}
