/**
 * An opaque handle returned by a successful `acquire()` call.
 *
 * The caller must hold onto this handle and pass it to `release()` when
 * the worker finishes processing.
 */
export interface WorkerHandle {
  readonly agentId: string;
  readonly sessionId: string;
}

/**
 * In-memory mutual-exclusion lock that guarantees at most one active
 * worker per `(agentId, sessionId)` pair.
 *
 * Lock state is NOT persisted to SQLite -- this is transient runtime
 * state scoped to the current process lifetime.
 */
export class WorkerLocks {
  /** Set of active composite keys in the form `${agentId}:${sessionId}`. */
  private readonly held = new Set<string>();

  private static key(agentId: string, sessionId: string): string {
    return `${agentId}:${sessionId}`;
  }

  /**
   * Attempt to acquire the lock for the given agent/session pair.
   *
   * Returns a handle on success, or `null` if another worker already
   * holds the lock for this pair.
   */
  acquire(agentId: string, sessionId: string): WorkerHandle | null {
    const k = WorkerLocks.key(agentId, sessionId);
    if (this.held.has(k)) {
      return null;
    }
    this.held.add(k);
    return { agentId, sessionId };2
  }

  /**
   * Release a previously acquired lock.
   *
   * Releasing an unknown or already-released handle is a safe no-op.
   */
  release(handle: WorkerHandle): void {
    const k = WorkerLocks.key(handle.agentId, handle.sessionId);
    this.held.delete(k);
  }
}
