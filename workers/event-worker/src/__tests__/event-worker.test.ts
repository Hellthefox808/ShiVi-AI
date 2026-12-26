import { describe, it, expect } from 'vitest';
import { EventWorker, OutboxRecord } from '../index.js';

describe('EventWorker Stream & R16 Outbox Recovery Suite', () => {
  it('deduplicates repeated CloudEvents per tenant scope', async () => {
    const worker = new EventWorker();
    const first = await worker.processEvent({
      id: 'evt_123',
      tenantId: 'tenant-a',
      type: 'shivi.agent.state_changed',
      source: '/agents/gtm-01',
      data: { previousState: 'STAGING', newState: 'CANARY' },
      time: new Date().toISOString(),
    });
    const dup = await worker.processEvent({
      id: 'evt_123',
      tenantId: 'tenant-a',
      type: 'shivi.agent.state_changed',
      source: '/agents/gtm-01',
      data: { previousState: 'STAGING', newState: 'CANARY' },
      time: new Date().toISOString(),
    });
    expect(first.processed).toBe(true);
    expect(first.deduplicated).toBe(false);
    expect(dup.processed).toBe(false);
    expect(dup.deduplicated).toBe(true);
  });

  it('R16: recovers committed outbox events after worker restart and converges projection exactly once', async () => {
    const persistedOutbox: OutboxRecord[] = [
      { seq: 1, eventId: 'evt-1', tenantId: 'tenant-a', eventType: 'RUN_COMPLETED', payload: { deltaMinor: 3_500_000 }, attempts: 0, delivered: false },
      { seq: 2, eventId: 'evt-2', tenantId: 'tenant-a', eventType: 'RUN_COMPLETED', payload: { deltaMinor: 500_000 }, attempts: 0, delivered: false },
    ];
    const persistedInbox = new Set<string>();
    const projection = { weightedMinor: 4_000_000 };

    // Worker instance 1 restarts after DB commit before draining outbox
    const workerAfterRestart = new EventWorker();
    const run1 = await workerAfterRestart.drainOutbox(persistedOutbox, {
      consumerName: 'projection-updater',
      hasInboxKey: (k) => persistedInbox.has(k),
      recordInboxKey: (k) => { persistedInbox.add(k); },
      applyEvent: (evt) => {
        projection.weightedMinor += Number(evt.payload.deltaMinor);
      },
    });
    expect(run1).toEqual({ processed: 2, deduplicated: 0, retried: 0, deadLettered: 0 });
    expect(projection.weightedMinor).toBe(8_000_000);

    // Simulate broker redelivery (delivered reset to false, inbox intact)
    persistedOutbox[0].delivered = false;
    persistedOutbox[1].delivered = false;
    const workerReplay = new EventWorker();
    const run2 = await workerReplay.drainOutbox(persistedOutbox, {
      consumerName: 'projection-updater',
      hasInboxKey: (k) => persistedInbox.has(k),
      recordInboxKey: (k) => { persistedInbox.add(k); },
      applyEvent: (evt) => {
        projection.weightedMinor += Number(evt.payload.deltaMinor);
      },
    });
    expect(run2).toEqual({ processed: 0, deduplicated: 2, retried: 0, deadLettered: 0 });
    expect(projection.weightedMinor).toBe(8_000_000); // Zero double application
  });

  it('retries transient failures with backoff and dead-letters poison events after maxAttempts', async () => {
    let now = 1_000;
    let flakyCalls = 0;
    const outbox: OutboxRecord[] = [
      { seq: 1, eventId: 'evt-flaky', tenantId: 'tenant-a', eventType: 'SYNC', payload: {}, attempts: 0, delivered: false },
      { seq: 2, eventId: 'evt-poison', tenantId: 'tenant-a', eventType: 'POISON', payload: {}, attempts: 0, delivered: false },
    ];
    const inbox = new Set<string>();
    const worker = new EventWorker();

    const opts = {
      consumerName: 'sync-worker',
      maxAttempts: 2,
      baseBackoffMs: 500,
      nowFn: () => now,
      hasInboxKey: (k: string) => inbox.has(k),
      recordInboxKey: (k: string) => { inbox.add(k); },
      applyEvent: (evt: OutboxRecord) => {
        if (evt.eventType === 'POISON') throw new Error('permanent schema error');
        flakyCalls += 1;
        if (flakyCalls === 1) throw new Error('transient 503');
      },
    };

    const s1 = await worker.drainOutbox(outbox, opts);
    expect(s1).toEqual({ processed: 0, deduplicated: 0, retried: 2, deadLettered: 0 });

    // Before backoff elapses, neither event retries
    const sEarly = await worker.drainOutbox(outbox, opts);
    expect(sEarly).toEqual({ processed: 0, deduplicated: 0, retried: 0, deadLettered: 0 });

    // After backoff elapses, flaky recovers and poison dead-letters
    now += 600;
    const s2 = await worker.drainOutbox(outbox, opts);
    expect(s2).toEqual({ processed: 1, deduplicated: 0, retried: 0, deadLettered: 1 });
    expect(outbox[0].delivered).toBe(true);
    expect(outbox[1].deadLetteredAt).toBe(1_600);
  });
});
