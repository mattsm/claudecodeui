import { ExternalLink, FileText, MessageSquare, X } from 'lucide-react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentPin, AgentPinState } from '@/shared/types';
import { cn, formatShortAge } from '@/shared/utils';

const DOT_CLASS: Record<AgentPinState, string> = {
  running: 'bg-sky-500 dark:bg-sky-400',
  ok: 'bg-emerald-500 dark:bg-emerald-400',
  warning: 'bg-amber-500 dark:bg-amber-400',
  error: 'bg-red-500 dark:bg-red-400',
  idle: 'bg-zinc-400 dark:bg-zinc-500',
};

/** Used by the card and by the top bar's chips: the pin's state as a coloured dot; a running pin pulses. No state, no dot. */
export function PinStateDot({ state }: { state: AgentPin['state'] }) {
  if (!state) {
    return null;
  }
  return (
    <span aria-hidden="true" className="relative flex h-2 w-2 flex-shrink-0">
      {state === 'running' && (
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-sky-400 opacity-60 motion-reduce:hidden" />
      )}
      <span className={cn('relative inline-flex h-2 w-2 rounded-full', DOT_CLASS[state])} />
    </span>
  );
}

function isPinStale(pin: AgentPin, now: number): boolean {
  return now >= Date.parse(pin.staleAt);
}

function isWebLink(link: string): boolean {
  return /^https?:\/\//i.test(link);
}

type PinChipProps = {
  pin: AgentPin;
  now: number;
  isOpen?: boolean;
  onClick?: () => void;
  chipRef?: RefObject<HTMLButtonElement>;
};

/** Used by the top bar: one pin as a chip in the strip beside the tabs. */
export function PinChip({ pin, now, isOpen = false, onClick, chipRef }: PinChipProps) {
  return (
    <button
      ref={chipRef}
      type="button"
      onClick={onClick}
      title={pin.detail ? `${pin.title}\n${pin.detail}` : pin.title}
      aria-expanded={onClick ? isOpen : undefined}
      data-testid="agent-pin-chip"
      className={cn(
        'flex h-7 max-w-[12rem] flex-shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors',
        isOpen
          ? 'border-border bg-accent text-foreground'
          : 'border-border/60 bg-muted/40 text-foreground/90 hover:bg-accent hover:text-foreground',
        isPinStale(pin, now) && 'opacity-50',
        pin.state === 'error' && 'border-red-500/40 dark:border-red-400/40',
        pin.state === 'warning' && 'border-amber-500/40 dark:border-amber-400/40',
      )}
    >
      <PinStateDot state={pin.state} />
      <span className="truncate">{pin.title}</span>
    </button>
  );
}

type PinCardProps = {
  pin: AgentPin;
  now: number;
  onOpenChat: (sessionId: string) => void;
  /** Opens a local path; a web link opens in a new browser tab. */
  onOpenPath: (path: string) => void;
  onUnpin: (id: number) => void;
};

/** Used by the top bar: one pin in full, in the open pin's panel and in each row of the overflow list. */
export default function PinCard({ pin, now, onOpenChat, onOpenPath, onUnpin }: PinCardProps) {
  const { t } = useTranslation();
  const stale = isPinStale(pin, now);
  const chatName = pin.sessionTitle || t('agentPins.untitledChat', { defaultValue: 'Untitled chat' });
  const stateLabel = pin.state
    ? t(`agentPins.state.${pin.state}`, { defaultValue: pin.state })
    : null;

  return (
    <div data-testid="agent-pin-card" className={cn('flex flex-col gap-1 px-3 py-2 text-xs', stale && 'opacity-60')}>
      <div className="flex min-w-0 items-center gap-2">
        <PinStateDot state={pin.state} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={pin.title}>{pin.title}</span>
        {stateLabel && <span className="flex-shrink-0 text-muted-foreground">{stateLabel}</span>}
        <button
          type="button"
          onClick={() => onUnpin(pin.id)}
          title={t('agentPins.unpin', { defaultValue: 'Unpin' })}
          aria-label={t('agentPins.unpinNamed', { defaultValue: 'Unpin {{title}}', title: pin.title })}
          className="-mr-1 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {pin.detail && <p className="break-words text-muted-foreground">{pin.detail}</p>}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        {pin.sessionId ? (
          <button
            type="button"
            onClick={() => onOpenChat(pin.sessionId as string)}
            title={t('agentPins.openChat', { defaultValue: 'Open the chat that set this pin' })}
            className="flex min-w-0 max-w-full items-center gap-1 hover:text-foreground hover:underline"
          >
            <MessageSquare className="h-3 w-3 flex-shrink-0" />
            <span className="truncate">{chatName}</span>
          </button>
        ) : (
          <span className="flex items-center gap-1">
            <MessageSquare className="h-3 w-3 flex-shrink-0" />
            {t('agentPins.unknownChat', { defaultValue: 'Chat not found' })}
          </span>
        )}
        {pin.link && isWebLink(pin.link) && (
          <a
            href={pin.link}
            target="_blank"
            rel="noopener noreferrer"
            title={pin.link}
            className="flex items-center gap-1 hover:text-foreground hover:underline"
          >
            <ExternalLink className="h-3 w-3" />
            {t('agentPins.openLink', { defaultValue: 'Open link' })}
          </a>
        )}
        {pin.link && !isWebLink(pin.link) && (
          <button
            type="button"
            onClick={() => onOpenPath(pin.link as string)}
            title={pin.link}
            className="flex items-center gap-1 hover:text-foreground hover:underline"
          >
            <FileText className="h-3 w-3" />
            {t('agentPins.openFile', { defaultValue: 'Open file' })}
          </button>
        )}
        <span className="ml-auto tabular-nums">
          {stale
            ? t('agentPins.noUpdateFor', {
              defaultValue: 'No update for {{age}}',
              age: formatShortAge(pin.updatedAt, now),
            })
            : t('agentPins.updated', { defaultValue: 'Updated {{age}}', age: formatShortAge(pin.updatedAt, now) })}
        </span>
      </div>
    </div>
  );
}
