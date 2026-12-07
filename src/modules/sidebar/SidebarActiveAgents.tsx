import { Activity, Bot, Square, Terminal, Workflow } from 'lucide-react';
import type { MouseEvent } from 'react';
import type { TFunction } from 'i18next';

import { LLMProviderLogo, SessionTitle, Tooltip } from '@/shared/ui';
import { splitBenchLockPrefix } from '@/shared/ui/SessionTitle';
import { cn, readAgentTitleRole } from '@/shared/utils';
import type { BackgroundTaskSummary, LLMProvider, RecentConversationListItem, SessionActivity, SessionActivityMap } from '@/shared/types';
import { formatCompactAge } from '@/modules/sidebar/utils/sidebarProjectFormatting';

type SidebarActiveAgentsProps = {
  /** Every busy chat with its tasks, from the running-sessions poll. */
  processingSessions: SessionActivityMap;
  /** Stops one task of a chat, as the chat's own task strip does. */
  onStopTask: (sessionId: string, taskId: string) => void;
  /** The recent-chats feed: titles and projects for the running chats. */
  conversations: RecentConversationListItem[];
  /** Titles for running chats that the feed has not loaded. */
  fallbackTitles: ReadonlyMap<string, { title: string; provider: LLMProvider; projectId: string | null }>;
  selectedSessionId: string | null;
  currentTime: Date;
  searchFilter: string;
  onConversationSelect: (projectId: string | null, sessionId: string, provider: LLMProvider) => void;
  t: TFunction;
};

type ActiveChat = {
  sessionId: string;
  title: string;
  provider: LLMProvider;
  projectId: string | null;
  group: string | null;
  activity: SessionActivity;
};

/** Short model names for the ids chats and Agent calls use. Unknown ids are shown as they are. */
function formatModel(model: string | undefined): string | null {
  if (!model) {
    return null;
  }
  const id = model.trim().toLowerCase().replace(/^claude-/, '');
  const wide = id.endsWith('[1m]');
  const base = id.replace(/\[1m\]$/, '');
  const alias: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable', mythos: 'Mythos' };
  let name = alias[base];
  if (!name) {
    const match = /^(opus|sonnet|haiku|fable|mythos)-(\d+)-(\d+)/.exec(base);
    name = match ? `${alias[match[1]]} ${match[2]}.${match[3]}` : model;
  }
  return wide ? `${name} 1M` : name;
}

function describeTask(task: BackgroundTaskSummary, t: TFunction): { kind: string; label: string } {
  switch (task.taskType) {
    case 'local_workflow':
      return { kind: t('activeAgents.workflow', 'Workflow'), label: task.workflowName ?? task.description };
    case 'local_bash':
      return { kind: t('activeAgents.command', 'Command'), label: task.description };
    default:
      return { kind: task.agentType ?? t('activeAgents.agent', 'Agent'), label: task.description };
  }
}

function TaskIcon({ taskType }: { taskType: string }) {
  const Icon = taskType === 'local_workflow' ? Workflow : taskType === 'local_bash' ? Terminal : Bot;
  return <Icon className="h-3 w-3 flex-shrink-0 text-muted-foreground" aria-hidden />;
}

/**
 * Rendered by the sidebar's Running tab: every chat that is working now, across
 * all projects, with the agents, workflows and commands each one has running.
 */
export default function SidebarActiveAgents({
  processingSessions,
  onStopTask,
  conversations,
  fallbackTitles,
  selectedSessionId,
  currentTime,
  searchFilter,
  onConversationSelect,
  t,
}: SidebarActiveAgentsProps) {
  const feed = new Map(conversations.map((conversation) => [conversation.sessionId, conversation]));
  const query = searchFilter.trim().toLowerCase();
  const chats: ActiveChat[] = [];
  for (const [sessionId, activity] of processingSessions) {
    const fromFeed = feed.get(sessionId);
    const fallback = fallbackTitles.get(sessionId);
    const title = fromFeed?.sessionTitle ?? fallback?.title ?? t('activeAgents.untitled', 'Untitled chat');
    const role = readAgentTitleRole(splitBenchLockPrefix(title).title.trim());
    const chat: ActiveChat = {
      sessionId,
      title,
      provider: fromFeed?.provider ?? fallback?.provider ?? 'claude',
      projectId: fromFeed?.projectId ?? fallback?.projectId ?? null,
      group: role.role === 'member' ? role.name : null,
      activity,
    };
    const tasks = activity.tasks ?? [];
    if (query && ![chat.title, ...tasks.map((task) => task.description)].some((text) => text.toLowerCase().includes(query))) {
      continue;
    }
    chats.push(chat);
  }
  chats.sort((first, second) => first.activity.startedAt - second.activity.startedAt);
  const agentCount = chats.reduce((count, chat) => count + (chat.activity.tasks?.length ?? 0), 0);

  if (chats.length === 0) {
    return (
      <div className="px-4 py-12 text-center md:py-8">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg border border-border/70 bg-muted/50 md:mb-3">
          <Activity className="h-6 w-6 text-muted-foreground" />
        </div>
        <h3 className="mb-2 text-base font-medium text-foreground md:mb-1">{t('running.emptyTitle', 'No sessions running')}</h3>
        <p className="text-sm text-muted-foreground">
          {processingSessions.size > 0
            ? t('running.noMatchingSessions', 'No running sessions match this search.')
            : t('running.emptyDescription', 'Active work will appear here while a provider is processing.')}
        </p>
      </div>
    );
  }

  const age = (startedAt: number) => formatCompactAge(new Date(startedAt).toISOString(), currentTime);

  return (
    <div className="space-y-1.5 px-1.5" data-testid="active-agents">
      <div className="mx-0.5 flex items-center gap-2 rounded-lg border border-border/60 bg-card/50 px-3 py-2 text-xs shadow-sm">
        <Activity className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
        <span className="text-foreground">{t('activeAgents.title', 'Active now')}</span>
        <span className="ml-auto tabular-nums text-muted-foreground">
          {t('activeAgents.counts', {
            defaultValue: '{{chats}} {{chatWord}}, {{agents}} {{taskWord}}',
            chats: chats.length,
            chatWord: chats.length === 1 ? 'chat' : 'chats',
            agents: agentCount,
            taskWord: agentCount === 1 ? 'task' : 'tasks',
          })}
        </span>
      </div>

      <ul className="space-y-1">
        {chats.map((chat) => {
          const model = formatModel(chat.activity.model);
          const state = chat.activity.background
            ? t('activeAgents.waiting', 'waiting on its work')
            : chat.activity.statusText ?? t('activeAgents.turn', 'turn');
          const open = (event: MouseEvent<HTMLAnchorElement>) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
              return;
            }
            event.preventDefault();
            onConversationSelect(chat.projectId, chat.sessionId, chat.provider);
          };
          return (
            <li key={chat.sessionId} data-testid="active-chat">
              <a
                href={`/session/${chat.sessionId}`}
                onClick={open}
                title={chat.title}
                className={cn(
                  'flex min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1.5 transition-colors',
                  chat.sessionId === selectedSessionId ? 'bg-primary/10' : 'hover:bg-accent/60',
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <LLMProviderLogo provider={chat.provider} className="h-3.5 w-3.5 flex-shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-[13px] leading-5 text-foreground">
                    <SessionTitle name={chat.title} />
                  </span>
                  <time className="flex-shrink-0 text-[10px] tabular-nums text-muted-foreground">{age(chat.activity.startedAt)}</time>
                </span>
                <span className="flex min-w-0 items-center gap-1.5 pl-5 text-[10px] leading-3 text-muted-foreground">
                  {model && <span data-testid="active-chat-model" className="flex-shrink-0 text-foreground/80">{model}</span>}
                  {model && <span aria-hidden className="text-muted-foreground/40">·</span>}
                  <span className={cn('truncate', !chat.activity.background && 'text-emerald-700 dark:text-emerald-300')}>{state}</span>
                  {chat.group && (
                    <>
                      <span aria-hidden className="text-muted-foreground/40">·</span>
                      <span className="truncate">{chat.group}</span>
                    </>
                  )}
                </span>
              </a>

              {(chat.activity.tasks ?? []).length > 0 && (
                <ul className="ml-4 space-y-0.5 border-l border-border/60 pl-2">
                  {[...(chat.activity.tasks ?? [])].sort((first, second) => Number(Boolean(first.nested)) - Number(Boolean(second.nested))).map((task) => {
                    const { kind, label } = describeTask(task, t);
                    const taskModel = formatModel(task.model);
                    const stopLabel = t('activeAgents.stop', { defaultValue: 'Stop {{label}}', label });
                    return (
                      <li
                        key={task.taskId}
                        data-testid="active-task"
                        className={cn('flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px]', task.nested && 'opacity-70')}
                      >
                        <TaskIcon taskType={task.taskType} />
                        <span className="flex-shrink-0 text-muted-foreground">{kind}</span>
                        <span className="min-w-0 flex-1 truncate text-foreground" title={label}>{label}</span>
                        {taskModel && <span data-testid="active-task-model" className="flex-shrink-0 text-muted-foreground">{taskModel}</span>}
                        <time className="flex-shrink-0 tabular-nums text-muted-foreground">{age(task.startedAt)}</time>
                        <Tooltip content={stopLabel} position="top">
                          <button
                            type="button"
                            aria-label={stopLabel}
                            onClick={() => onStopTask(chat.sessionId, task.taskId)}
                            className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <Square className="h-2.5 w-2.5" />
                          </button>
                        </Tooltip>
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
