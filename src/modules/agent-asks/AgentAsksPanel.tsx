import { Check, ChevronDown, ChevronRight, CircleHelp, Send, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useOpenAgentAsks } from '@/modules/agent-asks/context/AgentAsksContext';
import { selectGroupAsks } from '@/modules/agent-asks/hooks/useAgentAsksPanel';
import { useSessionAgentAsks } from '@/modules/agent-asks/hooks/useSessionAgentAsks';
import { Markdown } from '@/modules/chat';
import { usePaletteOps } from '@/modules/command-palette';
import type { AgentAsk } from '@/shared/types';
import { useResizablePanelWidth } from '@/shared/hooks/useResizablePanelWidth';
import { cn, formatShortAge } from '@/shared/utils';

const ASKS_PANEL_WIDTH_STORAGE_KEY = 'agent-asks-panel-width';
/** The panel's old fixed width (w-80), also its smallest. */
const ASKS_PANEL_MIN_WIDTH_PX = 320;
const CHAT_MIN_WIDTH_PX = 480;

type AgentAsksPanelProps = {
  sessionId: string;
  /** The chat's title: a master chat ("X master") also lists the items of its group's chats. */
  sessionTitle?: string | null;
  isMobile: boolean;
  onClose: () => void;
  /** Opens another chat that has open items. */
  onNavigateToSession: (sessionId: string) => void;
};

type OpenAskCardProps = {
  ask: AgentAsk;
  /** The time the ages are counted from. */
  now: number;
  onResolve: (ask: AgentAsk, action: 'answer' | 'ack' | 'dismiss', answer?: string) => Promise<void>;
};

function OpenAskCard({ ask, now, onResolve }: OpenAskCardProps) {
  const { t } = useTranslation();
  // The answer or note being typed for this item.
  const [reply, setReply] = useState('');
  // Blocks a second click while the first is on its way to the server.
  const [isSending, setIsSending] = useState(false);
  // Why the server refused, shown under the item.
  const [error, setError] = useState<string | null>(null);
  const isQuestion = ask.kind === 'question';
  const canSend = !isSending && (!isQuestion || reply.trim() !== '');

  const send = async (action: 'answer' | 'ack' | 'dismiss') => {
    setIsSending(true);
    setError(null);
    try {
      await onResolve(ask, action, reply.trim() || undefined);
    } catch (resolveError) {
      setError(resolveError instanceof Error ? resolveError.message : String(resolveError));
      setIsSending(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && canSend) {
      event.preventDefault();
      void send(isQuestion ? 'answer' : 'ack');
    }
  };

  return (
    <li
      data-testid="agent-ask-open"
      className={cn(
        'rounded-lg border bg-card p-2.5 text-sm shadow-sm',
        isQuestion ? 'border-amber-500/40' : 'border-sky-500/40',
      )}
    >
      <div className="mb-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <span
          className={cn(
            'rounded px-1.5 py-0.5 font-medium',
            isQuestion
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
              : 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
          )}
        >
          {isQuestion ? t('agentAsks.question', 'Question') : t('agentAsks.ack', 'Needs your ack')}
        </span>
        <span className="tabular-nums">#{ask.id}</span>
        <time className="ml-auto tabular-nums" dateTime={ask.createdAt}>{formatShortAge(ask.createdAt, now)}</time>
        <button
          type="button"
          onClick={() => void send('dismiss')}
          disabled={isSending}
          title={t('agentAsks.dismissHint', 'Close without a reply to the agent')}
          aria-label={t('agentAsks.dismiss', 'Dismiss')}
          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <p className="break-words font-medium leading-snug text-foreground">{ask.title}</p>
      {ask.details && (
        <Markdown className="prose prose-sm mt-1.5 max-h-64 max-w-none overflow-y-auto break-words text-[13px] dark:prose-invert">
          {ask.details}
        </Markdown>
      )}

      {ask.options.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {ask.options.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setReply(option)}
              className={cn(
                'max-w-full truncate rounded-md border px-2 py-1 text-xs transition-colors',
                reply === option
                  ? 'border-primary bg-primary/10 text-foreground'
                  : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              {option}
            </button>
          ))}
        </div>
      )}

      <textarea
        value={reply}
        onChange={(event) => setReply(event.target.value)}
        onKeyDown={handleKeyDown}
        rows={isQuestion ? 2 : 1}
        placeholder={isQuestion
          ? t('agentAsks.answerPlaceholder', 'Your answer')
          : t('agentAsks.notePlaceholder', 'Note (optional)')}
        aria-label={isQuestion ? t('agentAsks.answerPlaceholder', 'Your answer') : t('agentAsks.notePlaceholder', 'Note (optional)')}
        className="mt-2 w-full resize-y rounded-md border border-border bg-background px-2 py-1.5 text-[13px] text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
      />

      <div className="mt-1.5 flex items-center justify-end">
        <button
          type="button"
          onClick={() => void send(isQuestion ? 'answer' : 'ack')}
          disabled={!canSend}
          className="flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity disabled:opacity-40"
        >
          {isQuestion ? <Send className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
          {isQuestion ? t('agentAsks.sendAnswer', 'Send answer') : t('agentAsks.acknowledge', 'Acknowledge')}
        </button>
      </div>
      {error && <p role="alert" className="mt-1.5 text-xs text-red-600 dark:text-red-400">{error}</p>}
    </li>
  );
}

const CLOSED_STATUS_LABELS: Record<Exclude<AgentAsk['status'], 'open'>, string> = {
  answered: 'Answered',
  acked: 'Acknowledged',
  dismissed: 'Dismissed',
  withdrawn: 'Withdrawn by the agent',
};

/** Rendered by the project-workspace module beside the chat: what the chat's agent waits on the user for, with the reply controls. */
export default function AgentAsksPanel({ sessionId, sessionTitle, isMobile, onClose, onNavigateToSession }: AgentAsksPanelProps) {
  const { t } = useTranslation();
  const { asks, resolve } = useSessionAgentAsks(sessionId);
  const allOpenAsks = useOpenAgentAsks();
  const { sendChatMessage } = usePaletteOps();
  // The closed items are history: folded until the user asks for them.
  const [showClosed, setShowClosed] = useState(false);
  // The clock the item ages are counted from, moved once a minute.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const openAsks = useMemo(() => asks.filter((ask) => ask.status === 'open'), [asks]);
  const closedAsks = useMemo(() => asks.filter((ask) => ask.status !== 'open'), [asks]);

  // A master chat's group: the open items of the chats under it. They are read here and answered in their own chat.
  const groupAsks = useMemo(
    () => selectGroupAsks(allOpenAsks, sessionId, sessionTitle),
    [allOpenAsks, sessionId, sessionTitle],
  );

  // Other chats that wait on the user, each with its number of open items, oldest item first.
  const otherChats = useMemo(() => {
    const inGroup = new Set(groupAsks.map((ask) => ask.id));
    const chats = new Map<string, { sessionId: string; title: string; count: number }>();
    for (const ask of allOpenAsks) {
      if (!ask.sessionId || ask.sessionId === sessionId || inGroup.has(ask.id)) {
        continue;
      }
      const chat = chats.get(ask.sessionId);
      if (chat) {
        chat.count += 1;
      } else {
        chats.set(ask.sessionId, { sessionId: ask.sessionId, title: ask.sessionTitle || ask.title, count: 1 });
      }
    }
    return [...chats.values()];
  }, [allOpenAsks, groupAsks, sessionId]);
  // Items whose chat the server cannot find (not indexed yet, or deleted): shown so they can be dismissed.
  const unmatchedAsks = useMemo(() => allOpenAsks.filter((ask) => ask.sessionId === null), [allOpenAsks]);

  const { width, panelRef, maxWidthStyle, handleProps } = useResizablePanelWidth({
    storageKey: ASKS_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: ASKS_PANEL_MIN_WIDTH_PX,
    minWidth: ASKS_PANEL_MIN_WIDTH_PX,
    minRestWidth: CHAT_MIN_WIDTH_PX,
  });

  const handleResolve = useCallback(async (
    ask: AgentAsk,
    action: 'answer' | 'ack' | 'dismiss',
    answer?: string,
  ) => {
    const chatMessage = await resolve(ask.id, action, answer);
    if (chatMessage) {
      await sendChatMessage(chatMessage);
    }
  }, [resolve, sendChatMessage]);

  return (
    <aside
      ref={panelRef}
      data-testid="agent-asks-panel"
      aria-label={t('agentAsks.title', 'Waiting on you')}
      style={isMobile ? undefined : { width, maxWidth: maxWidthStyle }}
      className={cn(
        'relative flex h-full flex-col bg-background',
        isMobile ? 'absolute inset-0 z-30' : 'flex-shrink-0 border-l border-border/60',
      )}
    >
      {!isMobile && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('agentAsks.resize', 'Drag to resize the panel')}
          aria-valuenow={width}
          aria-valuemin={ASKS_PANEL_MIN_WIDTH_PX}
          title={t('agentAsks.resize', 'Drag to resize the panel')}
          tabIndex={0}
          data-testid="agent-asks-panel-resize"
          {...handleProps}
          className="absolute inset-y-0 -left-1 z-10 w-2 cursor-ew-resize touch-none transition-colors hover:bg-primary/30 focus-visible:bg-primary/40 focus-visible:outline-none active:bg-primary/40"
        />
      )}
      <header className="flex flex-shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2">
        <CircleHelp className="h-4 w-4 text-amber-600 dark:text-amber-400" />
        <h2 className="text-sm font-medium text-foreground">{t('agentAsks.title', 'Waiting on you')}</h2>
        {openAsks.length + groupAsks.length > 0 && (
          <span className="rounded-full bg-amber-500/15 px-1.5 text-xs tabular-nums text-amber-700 dark:text-amber-300">
            {openAsks.length + groupAsks.length}
          </span>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label={t('agentAsks.close', 'Close the panel')}
          className="ml-auto rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5">
        {openAsks.length === 0 ? (
          groupAsks.length === 0 && (
            <p className="px-1 py-2 text-sm text-muted-foreground">
              {t('agentAsks.empty', 'Nothing in this chat waits on you.')}
            </p>
          )
        ) : (
          <ul className="space-y-2.5">
            {openAsks.map((ask) => <OpenAskCard key={ask.id} ask={ask} now={now} onResolve={handleResolve} />)}
          </ul>
        )}

        {groupAsks.length > 0 && (
          <section>
            <h3 className="px-1 text-xs font-medium text-muted-foreground">
              {t('agentAsks.groupChats', "From this group's chats")}
            </h3>
            <ul className="mt-1.5 space-y-2">
              {groupAsks.map((ask) => (
                <li
                  key={ask.id}
                  data-testid="agent-ask-group"
                  className={cn(
                    'rounded-lg border bg-card p-2.5 text-sm shadow-sm',
                    ask.kind === 'question' ? 'border-amber-500/40' : 'border-sky-500/40',
                  )}
                >
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="min-w-0 flex-1 truncate font-medium" title={ask.sessionTitle ?? undefined}>
                      {ask.sessionTitle}
                    </span>
                    <span className="tabular-nums">#{ask.id}</span>
                    <time className="tabular-nums" dateTime={ask.createdAt}>{formatShortAge(ask.createdAt, now)}</time>
                  </div>
                  <p className="break-words font-medium leading-snug text-foreground">{ask.title}</p>
                  {ask.details && (
                    <Markdown className="prose prose-sm mt-1.5 max-h-48 max-w-none overflow-y-auto break-words text-[13px] dark:prose-invert">
                      {ask.details}
                    </Markdown>
                  )}
                  <div className="mt-1.5 flex justify-end">
                    <button
                      type="button"
                      onClick={() => ask.sessionId && onNavigateToSession(ask.sessionId)}
                      className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
                    >
                      {ask.kind === 'question'
                        ? t('agentAsks.openChatToAnswer', 'Open the chat to answer')
                        : t('agentAsks.openChatToAck', 'Open the chat to acknowledge')}
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {closedAsks.length > 0 && (
          <section>
            <button
              type="button"
              onClick={() => setShowClosed((shown) => !shown)}
              aria-expanded={showClosed}
              className="flex w-full items-center gap-1 px-1 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              {showClosed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              {t('agentAsks.closed', 'Closed')} ({closedAsks.length})
            </button>
            {showClosed && (
              <ul className="mt-1.5 space-y-1.5">
                {closedAsks.map((ask) => (
                  <li key={ask.id} data-testid="agent-ask-closed" className="rounded-md border border-border/60 px-2 py-1.5 text-xs">
                    <p className="break-words text-foreground">
                      <span className="tabular-nums text-muted-foreground">#{ask.id}</span> {ask.title}
                    </p>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-muted-foreground">
                      {CLOSED_STATUS_LABELS[ask.status as Exclude<AgentAsk['status'], 'open'>]}
                      {ask.answer ? `: ${ask.answer}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {otherChats.length > 0 && (
          <section>
            <h3 className="px-1 text-xs font-medium text-muted-foreground">
              {t('agentAsks.otherChats', 'Other chats waiting on you')}
            </h3>
            <ul className="mt-1.5 space-y-1">
              {otherChats.map((chat) => (
                <li key={chat.sessionId}>
                  <button
                    type="button"
                    onClick={() => onNavigateToSession(chat.sessionId)}
                    data-testid="agent-asks-other-chat"
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-foreground hover:bg-accent/60"
                  >
                    <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                    <span className="rounded-full bg-amber-500/15 px-1.5 text-xs tabular-nums text-amber-700 dark:text-amber-300">
                      {chat.count}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {unmatchedAsks.length > 0 && (
          <section>
            <h3 className="px-1 text-xs font-medium text-muted-foreground">
              {t('agentAsks.unmatched', 'From a chat CloudCLI cannot find')}
            </h3>
            <ul className="mt-1.5 space-y-1">
              {unmatchedAsks.map((ask) => (
                <li
                  key={ask.id}
                  data-testid="agent-ask-unmatched"
                  className="flex items-start gap-2 rounded-md border border-border/60 px-2 py-1.5 text-xs text-foreground"
                >
                  <span className="min-w-0 flex-1 break-words">
                    <span className="tabular-nums text-muted-foreground">#{ask.id}</span> {ask.title}
                  </span>
                  <button
                    type="button"
                    onClick={() => void resolve(ask.id, 'dismiss').catch(() => undefined)}
                    aria-label={t('agentAsks.dismiss', 'Dismiss')}
                    title={t('agentAsks.dismissHint', 'Close without a reply to the agent')}
                    className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </aside>
  );
}
