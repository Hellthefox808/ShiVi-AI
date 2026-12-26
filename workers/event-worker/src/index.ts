/**
 * worker-event — CloudEvents & Durable Outbox Recovery Worker (R16)
 * Ensures at-least-once outbox delivery converges read models exactly once per (tenantId, consumer, eventId),
 * survives worker restarts between DB commit and delivery, retries with bounded backoff, and dead-letters poison events.
 */

export interface EventPayload {
  id: string;
  tenantId?: string;
  type: string;
  source: string;
  data: unknown;
  time: string;
}

export interface OutboxRecord {
  seq: number;
  eventId: string;
  tenantId: string;
  eventType: string;
  payload: Record<string, unknown>;
  attempts: number;
  delivered: boolean;
  deadLetteredAt?: number | null;
  nextAttemptAt?: number;
}

export interface OutboxRecoverySummary {
  processed: number;
  deduplicated: number;
  retried: number;
  deadLettered: number;
}

export interface OutboxRecoveryOptions {
  consumerName: string;
  maxAttempts?: number;
  baseBackoffMs?: number;
  nowFn?: () => number;
  hasInboxKey: (key: string) => boolean;
  recordInboxKey: (key: string) => void;
  applyEvent: (event: OutboxRecord) => Promise<void> | void;
}

export class EventWorker {
  private readonly processedKeys = new Set<string>();

  constructor(private readonly config: Record<string, unknown> = {}) {}

  public async processEvent(event: EventPayload): Promise<{ processed: boolean; deduplicated: boolean; eventId: string }> {
    const scope = event.tenantId ? `${event.tenantId}:${event.id}` : event.id;
    if (this.processedKeys.has(scope)) {
      return { processed: false, deduplicated: true, eventId: event.id };
    }
    this.processedKeys.add(scope);
    return {
      processed: true,
      deduplicated: false,
      eventId: event.id,
    };
  }

  /**
   * Drain committed outbox records in sequence order per tenant with inbox deduplication,
   * bounded retry backoff, and dead-letter escalation (R16 restart recovery).
   */
  public async drainOutbox(
    outbox: OutboxRecord[],
    options: OutboxRecoveryOptions
  ): Promise<OutboxRecoverySummary> {
    const maxAttempts = options.maxAttempts ?? 3;
    const baseBackoffMs = options.baseBackoffMs ?? 1_000;
    const nowFn = options.nowFn ?? (() => Date.now());
    const summary: OutboxRecoverySummary = {
      processed: 0,
      deduplicated: 0,
      retried: 0,
      deadLettered: 0,
    };

    const ordered = [...outbox].sort((a, b) => a.seq - b.seq);
    for (const evt of ordered) {
      if (evt.delivered || evt.deadLetteredAt) continue;
      if (evt.nextAttemptAt !== undefined && nowFn() < evt.nextAttemptAt) continue;

      const inboxKey = `${evt.tenantId}:${options.consumerName}:${evt.eventId}`;
      if (options.hasInboxKey(inboxKey)) {
        evt.delivered = true;
        summary.deduplicated += 1;
        continue;
      }

      evt.attempts += 1;
      try {
        await options.applyEvent(evt);
        options.recordInboxKey(inboxKey);
        evt.delivered = true;
        summary.processed += 1;
      } catch {
        if (evt.attempts >= maxAttempts) {
          evt.deadLetteredAt = nowFn();
          summary.deadLettered += 1;
        } else {
          evt.nextAttemptAt = nowFn() + baseBackoffMs * Math.pow(2, evt.attempts - 1);
          summary.retried += 1;
        }
      }
    }

    return summary;
  }
}

export default EventWorker;
