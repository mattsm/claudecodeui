import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { api } from '@/shared/api';
import type { AgentPin, ServerEvent } from '@/shared/types';

/** How often stale pins are re-checked, so a pin fades and goes without a reload. */
const CLOCK_TICK_MS = 30_000;

type AgentPinsContextValue = {
  /** Pins still within twice their expiry, oldest first. */
  pins: AgentPin[];
  /** The time pin ages and fading are counted from. */
  now: number;
  remove: (id: number) => Promise<void>;
};

const NO_PINS: AgentPinsContextValue = { pins: [], now: 0, remove: async () => {} };

const AgentPinsContext = createContext<AgentPinsContextValue>(NO_PINS);

type AgentPinsProviderProps = {
  /** The websocket context's `subscribe`: the server announces every change to the pins. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  children: ReactNode;
};

/** Mounted by the project-workspace module so the top bar shows the pins of every chat. */
export function AgentPinsProvider({ subscribe, children }: AgentPinsProviderProps) {
  // Every pin from the server. One list, whichever chat is open.
  const [allPins, setAllPins] = useState<AgentPin[]>([]);
  // A clock that ticks, so pins fade and go on time with no server event.
  const [now, setNow] = useState(() => Date.now());
  // Numbers each request so that an older answer arriving last is ignored.
  const latestRequestRef = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latestRequestRef.current;
    try {
      const response = await api.agentPins.list();
      const payload = await response.json();
      if (request === latestRequestRef.current && Array.isArray(payload?.data)) {
        setAllPins(payload.data);
        setNow(Date.now());
      }
    } catch (error) {
      console.error('Failed to load top bar pins:', error);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // A change announced while the socket was down is lost, so a reconnect reads the list again.
    return subscribe((event) => {
      if (event.kind === 'agent_pins_changed' || event.kind === 'websocket_reconnected') {
        void refresh();
      }
    });
  }, [refresh, subscribe]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const remove = useCallback(async (id: number) => {
    setAllPins((current) => current.filter((pin) => pin.id !== id));
    try {
      await api.agentPins.remove(id);
    } finally {
      void refresh();
    }
  }, [refresh]);

  const value = useMemo<AgentPinsContextValue>(() => ({
    pins: allPins.filter((pin) => Date.parse(pin.updatedAt) + 2 * pin.expiresAfterMinutes * 60_000 > now),
    now,
    remove,
  }), [allPins, now, remove]);

  return <AgentPinsContext.Provider value={value}>{children}</AgentPinsContext.Provider>;
}

/** The pins to show, the clock, and the hand unpin; empty outside the provider. Used within this module only. */
export function useAgentPins(): AgentPinsContextValue {
  return useContext(AgentPinsContext);
}
