import type { InboundEnvelope } from './channel.js';

/**
 * An in-memory FIFO queue of inbound envelopes.
 *
 * Follow-up / steer messages land here while a worker is busy processing
 * the current turn.  At the start of the next turn the dispatcher calls
 * `drain()` to collect all queued messages in one batch.
 *
 * This state is deliberately NOT persisted to SQLite -- it is transient
 * runtime state that does not survive process restarts.
 */
export class SessionInbox {
  private readonly queue: InboundEnvelope[] = [];

  /** Append a message to the queue. */
  enqueue(envelope: InboundEnvelope): void {
    this.queue.push(envelope);
  }

  /** Remove and return all queued messages in FIFO order. */
  drain(): InboundEnvelope[] {
    const drained = this.queue.splice(0);
    return drained;
  }

  /** Return the number of queued messages. */
  size(): number {
    return this.queue.length;
  }
}
