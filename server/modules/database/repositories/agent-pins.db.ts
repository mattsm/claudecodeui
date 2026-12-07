import { getConnection } from '@/modules/database/connection.js';

export type AgentPinState = 'running' | 'ok' | 'warning' | 'error' | 'idle';

export type AgentPinRow = {
  id: number;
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

/** A pin's row with the title of its chat, and whether that chat still exists. */
export type ListedAgentPinRow = AgentPinRow & { session_title: string | null; session_exists: number };

const COLUMNS =
  'id, pin_key, session_id, provider_session_id, chat_label, project_path, title, detail, state, link, expires_after_minutes, created_at, updated_at';

export const agentPinsDb = {
  /** Creates the pin, or replaces every field of the pin with the same key. */
  upsert(input: {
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
      `INSERT INTO agent_pins
         (pin_key, session_id, provider_session_id, chat_label, project_path, title, detail, state, link, expires_after_minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pin_key) DO UPDATE SET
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
    return db.prepare(`SELECT ${COLUMNS} FROM agent_pins WHERE pin_key = ?`).get(input.key) as AgentPinRow;
  },

  getById(id: number): AgentPinRow | null {
    const row = getConnection()
      .prepare(`SELECT ${COLUMNS} FROM agent_pins WHERE id = ?`)
      .get(id) as AgentPinRow | undefined;
    return row ?? null;
  },

  getByKey(key: string): AgentPinRow | null {
    const row = getConnection()
      .prepare(`SELECT ${COLUMNS} FROM agent_pins WHERE pin_key = ?`)
      .get(key) as AgentPinRow | undefined;
    return row ?? null;
  },

  /** Every pin, oldest first, with its chat's title. */
  list(): ListedAgentPinRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS.split(', ').map((column) => `pins.${column}`).join(', ')},
                sessions.custom_name AS session_title,
                sessions.session_id IS NOT NULL AS session_exists
         FROM agent_pins AS pins
         LEFT JOIN sessions ON sessions.session_id = pins.session_id
         ORDER BY pins.id ASC`
      )
      .all() as ListedAgentPinRow[];
  },

  /** Returns the deleted row, or null when no pin had that id. */
  deleteById(id: number): AgentPinRow | null {
    const row = agentPinsDb.getById(id);
    if (row) {
      getConnection().prepare('DELETE FROM agent_pins WHERE id = ?').run(id);
    }
    return row;
  },

  /** Removes pins with no update for twice their expiry. Returns how many went. */
  deleteExpired(): number {
    return getConnection()
      .prepare(
        `DELETE FROM agent_pins
         WHERE datetime(updated_at, '+' || (expires_after_minutes * 2) || ' minutes') <= CURRENT_TIMESTAMP`
      )
      .run().changes;
  },

  /** Gives pins set before their session was indexed to that session. Returns how many changed. */
  adoptUnassigned(): number {
    return getConnection()
      .prepare(
        `UPDATE agent_pins
         SET session_id = (
           SELECT sessions.session_id FROM sessions
           WHERE sessions.provider_session_id = agent_pins.provider_session_id
           ORDER BY sessions.updated_at DESC
           LIMIT 1
         )
         WHERE session_id IS NULL AND provider_session_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM sessions WHERE sessions.provider_session_id = agent_pins.provider_session_id)`
      )
      .run().changes;
  },
};
