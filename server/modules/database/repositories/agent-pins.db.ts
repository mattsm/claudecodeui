import { getConnection } from '@/modules/database/connection.js';

export type AgentPinState = 'running' | 'ok' | 'warning' | 'error' | 'idle';

export type AgentPinRow = {
  id: number;
  /** The chat that owns the pin: its session id, or "provider:<id>" until it is indexed. */
  owner_key: string;
  pin_key: string;
  session_id: string | null;
  provider_session_id: string | null;
  chat_label: string | null;
  project_path: string | null;
  title: string;
  detail: string | null;
  state: AgentPinState | null;
  link: string | null;
  expires_after_minutes: number;
  created_at: string;
  updated_at: string;
};

const COLUMNS =
  'id, owner_key, pin_key, session_id, provider_session_id, chat_label, project_path, title, detail, state, link, expires_after_minutes, created_at, updated_at';

/** The owner key of a chat that is not indexed yet. */
export function providerOwnerKey(providerSessionId: string): string {
  return `provider:${providerSessionId}`;
}

export const agentPinsDb = {
  /** Creates the chat's pin with this key, or replaces every field of it. */
  upsert(input: {
    ownerKey: string;
    key: string;
    sessionId: string | null;
    providerSessionId: string | null;
    chatLabel: string | null;
    projectPath: string | null;
    title: string;
    detail: string | null;
    state: AgentPinState | null;
    link: string | null;
    expiresAfterMinutes: number;
  }): AgentPinRow {
    const db = getConnection();
    db.prepare(
      `INSERT INTO agent_chat_pins
         (owner_key, pin_key, session_id, provider_session_id, chat_label, project_path, title, detail, state, link, expires_after_minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_key, pin_key) DO UPDATE SET
         session_id = excluded.session_id,
         provider_session_id = excluded.provider_session_id,
         chat_label = excluded.chat_label,
         project_path = excluded.project_path,
         title = excluded.title,
         detail = excluded.detail,
         state = excluded.state,
         link = excluded.link,
         expires_after_minutes = excluded.expires_after_minutes,
         updated_at = CURRENT_TIMESTAMP`
    ).run(
      input.ownerKey,
      input.key,
      input.sessionId,
      input.providerSessionId,
      input.chatLabel,
      input.projectPath,
      input.title,
      input.detail,
      input.state,
      input.link,
      input.expiresAfterMinutes,
    );
    return agentPinsDb.getByKey(input.ownerKey, input.key) as AgentPinRow;
  },

  getById(id: number): AgentPinRow | null {
    const row = getConnection()
      .prepare(`SELECT ${COLUMNS} FROM agent_chat_pins WHERE id = ?`)
      .get(id) as AgentPinRow | undefined;
    return row ?? null;
  },

  getByKey(ownerKey: string, key: string): AgentPinRow | null {
    const row = getConnection()
      .prepare(`SELECT ${COLUMNS} FROM agent_chat_pins WHERE owner_key = ? AND pin_key = ?`)
      .get(ownerKey, key) as AgentPinRow | undefined;
    return row ?? null;
  },

  /** One chat's pins, oldest first. */
  listForOwner(ownerKey: string): AgentPinRow[] {
    return getConnection()
      .prepare(`SELECT ${COLUMNS} FROM agent_chat_pins WHERE owner_key = ? ORDER BY id ASC`)
      .all(ownerKey) as AgentPinRow[];
  },

  countForOwner(ownerKey: string): number {
    const row = getConnection()
      .prepare('SELECT COUNT(*) AS count FROM agent_chat_pins WHERE owner_key = ?')
      .get(ownerKey) as { count: number };
    return row.count;
  },

  /** Returns the deleted row, or null when no pin had that id. */
  deleteById(id: number): AgentPinRow | null {
    const row = agentPinsDb.getById(id);
    if (row) {
      getConnection().prepare('DELETE FROM agent_chat_pins WHERE id = ?').run(id);
    }
    return row;
  },

  /** Removes pins with no update for twice their expiry. Returns how many went. */
  deleteExpired(): number {
    return getConnection()
      .prepare(
        `DELETE FROM agent_chat_pins
         WHERE datetime(updated_at, '+' || (expires_after_minutes * 2) || ' minutes') <= CURRENT_TIMESTAMP`
      )
      .run().changes;
  },

  /**
   * Gives pins set before their chat was indexed to that chat. When the chat
   * has since set a pin with the same key under its session id, that pin is
   * newer and the old one is dropped. Returns the session ids that gained pins.
   */
  adoptUnassigned(): string[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT pins.id AS id, pins.pin_key AS pin_key,
                (SELECT sessions.session_id FROM sessions
                 WHERE sessions.provider_session_id = pins.provider_session_id
                 ORDER BY sessions.updated_at DESC LIMIT 1) AS session_id
         FROM agent_chat_pins AS pins
         WHERE pins.session_id IS NULL AND pins.provider_session_id IS NOT NULL`
      )
      .all() as Array<{ id: number; pin_key: string; session_id: string | null }>;
    const adopted = new Set<string>();
    for (const row of rows) {
      if (!row.session_id) {
        continue;
      }
      if (agentPinsDb.getByKey(row.session_id, row.pin_key)) {
        db.prepare('DELETE FROM agent_chat_pins WHERE id = ?').run(row.id);
      } else {
        db.prepare('UPDATE agent_chat_pins SET session_id = ?, owner_key = ? WHERE id = ?')
          .run(row.session_id, row.session_id, row.id);
      }
      adopted.add(row.session_id);
    }
    return [...adopted];
  },
};
