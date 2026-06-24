import type { Database } from 'sql.js';
import type { InboundEnvelope } from './channel.js';
import type { SessionRecord } from '../common/database.js';
import { createOrGetSession } from '../common/database.js';

/**
 * Resolves (creates or reuses) a session for an inbound message envelope.
 *
 * The session identity is composed of `agentId`, `channel`, and
 * `externalSessionId`.  Calling this is idempotent: repeated calls with
 * the same triple return the same session record.
 *
 * This function only handles session mapping -- it does NOT execute the
 * agent loop.
 */
export function resolveSessionForInbound(
  db: Database,
  envelope: InboundEnvelope,
): SessionRecord {
  return createOrGetSession(db, {
    agentId: envelope.agentId,
    channel: envelope.channel,
    externalId: envelope.externalSessionId,
  });
}
