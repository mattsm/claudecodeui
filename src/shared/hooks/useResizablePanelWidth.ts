import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

export const PANEL_WIDTH_KEYBOARD_STEP = 16;

type Options = {
  storageKey: string;
  defaultWidth: number;
  minWidth: number;
  /** The width the neighbouring content keeps; the panel never takes it. */
  minRestWidth: number;
};

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(Math.round(value), min), Math.max(min, max));

const readStored = (key: string, fallback: number): number => {
  try {
    const raw = window.localStorage.getItem(key);
    const value = raw !== null && raw.trim() !== '' ? Number(raw) : Number.NaN;
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
};

/**
 * Width of a side panel that the user drags by its inner (left) edge, kept per browser.
 * Used by the agent-asks panel. The panel is the first child of a flex row; the
 * row's other content keeps at least `minRestWidth`.
 */
export function useResizablePanelWidth({ storageKey, defaultWidth, minWidth, minRestWidth }: Options) {
  const [width, setWidthState] = useState(defaultWidth);
  const panelRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<{ pointerX: number; width: number } | null>(null);
  const widthRef = useRef(width);
  widthRef.current = width;

  // Read after mount so server rendering and hydration agree.
  useEffect(() => {
    setWidthState(Math.max(readStored(storageKey, defaultWidth), minWidth));
  }, [storageKey, defaultWidth, minWidth]);

  const maxWidth = useCallback(() => {
    const row = panelRef.current?.parentElement;
    const available = row?.getBoundingClientRect().width || window.innerWidth;
    return Math.min(available, window.innerWidth) - minRestWidth;
  }, [minRestWidth]);

  const setWidth = useCallback((value: number, persist: boolean) => {
    const next = clamp(value, minWidth, maxWidth());
    setWidthState(next);
    if (!persist) return;
    try {
      window.localStorage.setItem(storageKey, String(next));
    } catch {
      // Without storage the width lasts until the page reloads.
    }
  }, [maxWidth, minWidth, storageKey]);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { pointerX: event.clientX, width: widthRef.current };
  }, []);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag) setWidth(drag.width + drag.pointerX - event.clientX, false);
  }, [setWidth]);

  const endDrag = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setWidth(widthRef.current, true);
  }, [setWidth]);

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    const step = event.shiftKey ? PANEL_WIDTH_KEYBOARD_STEP * 4 : PANEL_WIDTH_KEYBOARD_STEP;
    // The handle is on the panel's left edge: left grows the panel, right shrinks it.
    if (event.key === 'ArrowLeft') setWidth(widthRef.current + step, true);
    else if (event.key === 'ArrowRight') setWidth(widthRef.current - step, true);
    else if (event.key === 'Home') setWidth(minWidth, true);
    else if (event.key === 'End') setWidth(maxWidth(), true);
    else return;
    event.preventDefault();
  }, [maxWidth, minWidth, setWidth]);

  const reset = useCallback(() => setWidth(defaultWidth, true), [defaultWidth, setWidth]);

  return {
    width,
    panelRef,
    /** Keeps the panel inside the row when the window gets narrower than the stored width. */
    maxWidthStyle: `max(${minWidth}px, calc(100% - ${minRestWidth}px))`,
    maxWidth,
    handleProps: { onPointerDown, onPointerMove, onPointerUp: endDrag, onPointerCancel: endDrag, onKeyDown, onDoubleClick: reset },
  };
}
