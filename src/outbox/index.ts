/**
 * Outbox public API.
 *
 * The outbox pattern provides at-least-once delivery of domain events to
 * downstream consumers. This module re-exports the types and factory used
 * by outbox producers and consumers so they depend on a stable interface
 * rather than on internal dispatcher implementation details.
 */

export type OutboxMessage = {
  /** Unique message identifier (UUID v4 recommended). */
  id: string;
  /** Logical event type, e.g. "folder.claimed". */
  type: string;
  /** ISO-8601 timestamp when the message was enqueued. */
  createdAt: string;
  /** Arbitrary JSON payload. */
  payload: unknown;
};

export type OutboxPublisher = {
  /** Persist a message in the outbox table inside the caller's transaction. */
  publish(message: Omit<OutboxMessage, 'createdAt'>): Promise<void>;
};

export type OutboxDispatcher = {
  /** Start the background dispatch loop; resolves when stopped. */
  start(): void;
  /** Signal the dispatch loop to stop and wait for in-flight work. */
  stop(): Promise<void>;
};
