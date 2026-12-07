import { useEffect, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { ChatMessage, ChatTimelineEntry } from '@/shared/types';
import { isOwnPromptMessage } from '@/modules/chat/hooks/useOwnMessageJump';
import { entriesFromPrompts, withUnlistedMessages } from '@/modules/chat/utils/chatTimeline';
import type { SessionUserPrompts } from '@/modules/chat/utils/chatTimeline';

/** A burst of sends, or a turn that writes its prompt a moment late, costs one request. */
const REFRESH_DELAY_MS = 1500;

type UseChatTimelineArgs = {
  sessionId: string | null;
  /** The loaded transcript; a new message of the user's in it refreshes the list. */
  chatMessages: ChatMessage[];
  /** A turn ending is when the provider has written everything it will. */
  isProcessing: boolean;
  enabled: boolean;
};

/**
 * The user's own messages in the whole conversation, for the chat timeline.
 * The list comes from the server because older pages are usually not loaded;
 * messages sent since it was fetched are taken from the loaded transcript
 * until the next refresh picks them up.
 */
export function useChatTimeline({ sessionId, chatMessages, isProcessing, enabled }: UseChatTimelineArgs): ChatTimelineEntry[] {
  // The server's list for the session it was fetched for; a list for another
  // session is never shown, even for the moment before the next fetch lands.
  const [listed, setListed] = useState<{ sessionId: string; prompts: SessionUserPrompts } | null>(null);

  // Streaming replaces `chatMessages` many times a second; the user's own
  // messages in it change only when they send one.
  const ownMessages = useMemo(
    () => (enabled ? chatMessages.filter(isOwnPromptMessage) : []),
    [chatMessages, enabled],
  );
  const ownMessagesKey = ownMessages.map((message) => message.transcriptAnchorId ?? String(message.timestamp)).join('\n');
  const ownMessagesRef = useRef(ownMessages);
  ownMessagesRef.current = ownMessages;
  const ownMessageCount = ownMessages.length;

  useEffect(() => {
    if (!enabled || !sessionId) return undefined;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await api.providers.sessionPrompts(sessionId, { signal: controller.signal });
        if (!response.ok) return;
        const body = await response.json();
        const data = (body?.data ?? body) as SessionUserPrompts;
        if (Array.isArray(data?.prompts) && typeof data.total === 'number') {
          setListed({ sessionId, prompts: data });
        }
      } catch {
        // An aborted or failed refresh keeps the last list; the next one retries.
      }
    }, listed?.sessionId === sessionId ? REFRESH_DELAY_MS : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // `listed` only picks the delay; refetching when it lands would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, sessionId, ownMessageCount, isProcessing]);

  const prompts = enabled && listed?.sessionId === sessionId ? listed.prompts : null;
  const listedEntries = useMemo(() => entriesFromPrompts(prompts), [prompts]);
  return useMemo(
    () => (enabled && sessionId ? withUnlistedMessages(listedEntries, prompts, ownMessagesRef.current) : []),
    // `ownMessagesKey` stands for `ownMessagesRef.current`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enabled, listedEntries, ownMessagesKey, prompts, sessionId],
  );
}
