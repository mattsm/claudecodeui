import os from 'node:os';

import { readOptionalText, readText, resolveOriginSession } from '@/modules/agent-asks/agent-asks.service.js';
import type { AgentAskOrigin } from '@/modules/agent-asks/agent-asks.service.js';
import { agentPinsDb, providerOwnerKey } from '@/modules/database/index.js';
import type { AgentPinRow, AgentPinState } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

const PIN_STATES: readonly AgentPinState[] = ['running', 'ok', 'warning', 'error', 'idle'];
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const MAX_TITLE_LENGTH = 80;
const MAX_DETAIL_LENGTH = 200;
const MAX_LINK_LENGTH = 2_000;
const DEFAULT_EXPIRY_MINUTES = 240;
const MAX_EXPIRY_MINUTES = 7 * 24 * 60;
/** More pins than this in one chat is a runaway agent, not a status bar. */
const MAX_PINS_PER_CHAT = 50;

/** One pin, as the top bar and the agent tools see it. */
export type AgentPin = {
  id: number;
  /** Unique within the chat that owns the pin. */
  key: string;
  /** The chat that owns the pin; null until that chat is indexed. */
  sessionId: string | null;
  title: string;
  detail: string | null;
  state: AgentPinState | null;
  link: string | null;
  expiresAfterMinutes: number;
  createdAt: string;
  updatedAt: string;
  /** When the pin fades for lack of updates. */
  staleAt: string;
};

/** SQLite stores "YYYY-MM-DD HH:MM:SS" in UTC; clients and agents get an ISO instant. */
function toIsoTime(sqliteTime: string): string {
  return sqliteTime.includes('T') ? sqliteTime : `${sqliteTime.replace(' ', 'T')}Z`;
}

function toAgentPin(row: AgentPinRow): AgentPin {
  const updatedAt = toIsoTime(row.updated_at);
  return {
    id: row.id,
    key: row.pin_key,
    sessionId: row.session_id,
    title: row.title,
    detail: row.detail,
    state: row.state,
    link: row.link,
    expiresAfterMinutes: row.expires_after_minutes,
    createdAt: toIsoTime(row.created_at),
    updatedAt,
    staleAt: new Date(Date.parse(updatedAt) + row.expires_after_minutes * 60_000).toISOString(),
  };
}

/** Tells every open client to read the pins again. Like the asks frame, it carries no pin text. */
function announceChanged(sessionId: string | null): void {
  try {
    broadcastToConnectedClients(JSON.stringify({
      kind: 'agent_pins_changed',
      ...(sessionId ? { sessionId } : {}),
      timestamp: new Date().toISOString(),
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[AgentPins] Failed to announce a change', { sessionId, error: message });
  }
}

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
}

function readKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!KEY_PATTERN.test(key)) {
    throw invalid('key must be 1 to 80 letters, digits or . _ : / -, starting with a letter or digit.');
  }
  return key;
}

function readState(value: unknown): AgentPinState | null {
  if (value === null || value === '') {
    return null;
  }
  if (typeof value === 'string' && (PIN_STATES as readonly string[]).includes(value)) {
    return value as AgentPinState;
  }
  throw invalid(`state must be one of ${PIN_STATES.join(', ')}.`);
}

/** An http(s) URL, or an absolute local path (a leading ~/ means the server user's home). */
function readLink(value: unknown): string | null {
  const link = readOptionalText(value, 'link', MAX_LINK_LENGTH);
  if (!link) {
    return null;
  }
  if (/^https?:\/\//i.test(link)) {
    try {
      return new URL(link).toString();
    } catch {
      throw invalid('link is not a valid URL.');
    }
  }
  const localPath = link.startsWith('file://') ? decodeURI(link.slice('file://'.length)) : link;
  if (localPath.startsWith('~/')) {
    return `${os.homedir()}/${localPath.slice(2)}`;
  }
  if (localPath.startsWith('/')) {
    return localPath;
  }
  throw invalid('link must be an http(s) URL or an absolute file path.');
}

function readExpiry(value: unknown): number {
  const minutes = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_EXPIRY_MINUTES) {
    throw invalid(`expires_in_minutes must be a whole number from 1 to ${MAX_EXPIRY_MINUTES}.`);
  }
  return minutes;
}

/** Detail is one line in the top bar, so line breaks become spaces. */
function readDetail(value: unknown): string | null {
  const detail = readOptionalText(value, 'detail', MAX_DETAIL_LENGTH);
  return detail ? detail.replace(/\s*\n\s*/g, ' ') : null;
}

/** Removes expired pins and adopts pins whose chat is now indexed, announcing the chats that gained some. */
function tidy(): void {
  agentPinsDb.deleteExpired();
  for (const sessionId of agentPinsDb.adoptUnassigned()) {
    announceChanged(sessionId);
  }
}

/** The chat a tool call acts for: its session id, or its provider id until the chat is indexed. */
function resolveOwner(origin: AgentAskOrigin): { ownerKey: string; sessionId: string | null } {
  const sessionId = resolveOriginSession(origin);
  if (sessionId) {
    return { ownerKey: sessionId, sessionId };
  }
  // resolveOriginSession returns null only for a provider session id it has not indexed yet.
  return { ownerKey: providerOwnerKey(origin.providerSessionId?.trim() ?? ''), sessionId: null };
}

export const agentPinsService = {
  /**
   * Creates the calling chat's pin with this key, or updates it. On an
   * update, a field the agent leaves out keeps its value; an empty string
   * clears it.
   */
  pin(input: {
    key: unknown;
    title?: unknown;
    detail?: unknown;
    state?: unknown;
    link?: unknown;
    expiresInMinutes?: unknown;
    origin: AgentAskOrigin;
  }): AgentPin {
    const key = readKey(input.key);
    tidy();
    const { ownerKey, sessionId } = resolveOwner(input.origin);
    const existing = agentPinsDb.getByKey(ownerKey, key);
    if (!existing && agentPinsDb.countForOwner(ownerKey) >= MAX_PINS_PER_CHAT) {
      throw new AppError(`This chat already has ${MAX_PINS_PER_CHAT} pins. Unpin some first.`, {
        code: 'AGENT_PIN_LIMIT',
        statusCode: 409,
      });
    }

    const row = agentPinsDb.upsert({
      ownerKey,
      key,
      sessionId,
      providerSessionId: input.origin.providerSessionId?.trim() || null,
      chatLabel: input.origin.chat?.trim() || null,
      projectPath: input.origin.projectPath?.trim() || null,
      title: input.title === undefined && existing
        ? existing.title
        : readText(input.title, 'title', MAX_TITLE_LENGTH),
      detail: input.detail === undefined ? existing?.detail ?? null : readDetail(input.detail),
      state: input.state === undefined ? existing?.state ?? null : readState(input.state),
      link: input.link === undefined ? existing?.link ?? null : readLink(input.link),
      expiresAfterMinutes: input.expiresInMinutes === undefined || input.expiresInMinutes === null
        ? existing?.expires_after_minutes ?? DEFAULT_EXPIRY_MINUTES
        : readExpiry(input.expiresInMinutes),
    });
    announceChanged(sessionId);
    return toAgentPin(row);
  },

  /** Removes the calling chat's pin with this key. */
  unpin(keyInput: unknown, origin: AgentAskOrigin): { removed: boolean; key: string } {
    const key = readKey(keyInput);
    const { ownerKey, sessionId } = resolveOwner(origin);
    const existing = agentPinsDb.getByKey(ownerKey, key);
    if (existing) {
      agentPinsDb.deleteById(existing.id);
      announceChanged(sessionId);
    }
    return { removed: Boolean(existing), key };
  },

  /** The calling chat's pins, for the agents' list_pins. */
  listForOrigin(origin: AgentAskOrigin): AgentPin[] {
    tidy();
    return agentPinsDb.listForOwner(resolveOwner(origin).ownerKey).map(toAgentPin);
  },

  /** One chat's pins, for the top bar of that chat. */
  listForSession(sessionId: string): AgentPin[] {
    tidy();
    return agentPinsDb.listForOwner(sessionId).map(toAgentPin);
  },

  /** Removes a pin by hand from the top bar. */
  removeById(idInput: unknown): AgentPin {
    const id = typeof idInput === 'number' ? idInput : Number.parseInt(String(idInput ?? ''), 10);
    if (!Number.isInteger(id) || id <= 0) {
      throw invalid('id must be the number of a pin.');
    }
    const removed = agentPinsDb.deleteById(id);
    if (!removed) {
      throw new AppError(`Pin ${id} was not found.`, { code: 'AGENT_PIN_NOT_FOUND', statusCode: 404 });
    }
    announceChanged(removed.session_id);
    return toAgentPin(removed);
  },
};
