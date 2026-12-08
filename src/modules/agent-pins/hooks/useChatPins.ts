import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { AgentPin } from '@/shared/types';

/** How often stale pins are re-checked, so a pin fades and goes without a reload. */
const CLOCK_TICK_MS = 30_000;

/** The open chat's pins, the clock they fade by, and the hand unpin. Used by the top bar. */
export function useChatPins(sessionId: string | null) {
  const { subscribe } = useWebSocket();
  // The open chat's pins as the server last sent them.
  const [loadedPins, setLoadedPins] = useState<{ sessionId: string; pins: AgentPin[] } | null>(null);
  // A clock that ticks, so pins fade and go on time with no server event.
  const [now, setNow] = useState(() => Date.now());
  // Numbers each request so that an older answer, or one for the previous chat, is ignored.
  const latestRequestRef = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latestRequestRef.current;
    if (!sessionId) {
      return;
    }
    try {
      const response = await api.agentPins.list(sessionId);
      const payload = await response.json();
      if (request === latestRequestRef.current && Array.isArray(payload?.data)) {
        setLoadedPins({ sessionId, pins: payload.data });
        setNow(Date.now());
      }
    } catch (error) {
      console.error('Failed to load top bar pins:', error);
    }
  }, [sessionId]);

  useEffect(() => {
    void refresh();
    // A change announced while the socket was down is lost, so a reconnect reads the list again.
    return subscribe((event) => {
      const forThisChat = !event.sessionId || event.sessionId === sessionId;
      if ((event.kind === 'agent_pins_changed' && forThisChat) || event.kind === 'websocket_reconnected') {
        void refresh();
      }
    });
  }, [refresh, sessionId, subscribe]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const remove = useCallback(async (id: number) => {
    setLoadedPins((current) => current && { ...current, pins: current.pins.filter((pin) => pin.id !== id) });
    try {
      await api.agentPins.remove(id);
    } finally {
      void refresh();
    }
  }, [refresh]);

  // Pins of a chat that is no longer open never show, even before the new chat's list arrives.
  const pins = useMemo(
    () => (loadedPins && loadedPins.sessionId === sessionId ? loadedPins.pins : [])
      .filter((pin) => Date.parse(pin.updatedAt) + 2 * pin.expiresAfterMinutes * 60_000 > now),
    [loadedPins, now, sessionId],
  );

  return { pins, now, remove };
}
