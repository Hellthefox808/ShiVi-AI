/**
 * ShiVi X100+ Database & Cache — Redis Distributed Cache, Pub/Sub & Rate Limiting Adapter
 * Standard: SAD v2.0 §18, TDA v1.1 §82
 */

import { Redis } from 'ioredis';

export interface RedisOptions {
  host?: string;
  port?: number;
  password?: string;
  db?: number;
  connectionString?: string;
}

type MessageListener = (message: string) => void;

export class RedisClientAdapter {
  private static client: Redis | null = null;
  private static subClient: Redis | null = null;
  private static listeners = new Map<string, Set<MessageListener>>();
  private static dispatcherAttached = false;
  public static isConnected = false;

  public static async connect(config?: RedisOptions): Promise<boolean> {
    if (this.client && this.isConnected) return true;

    const url = process.env.REDIS_URL || config?.connectionString || 'redis://localhost:6379/0';
    if (!this.client) {
      this.client = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 2 });
      this.subClient = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 2 });

      this.client.on('ready', () => {
        this.isConnected = true;
      });
      this.client.on('close', () => {
        this.isConnected = false;
      });
      this.client.on('error', (err: Error) => {
        console.error('ShiVi Redis Error:', err.message);
      });
      this.subClient.on('error', (err: Error) => {
        console.error('ShiVi Redis Sub Error:', err.message);
      });
      this.attachDispatcher();
    }

    try {
      await Promise.all([this.client.connect(), this.subClient!.connect()]);
      this.isConnected = true;
      return true;
    } catch (err) {
      console.error('ShiVi Redis Error:', (err as Error).message);
      this.isConnected = false;
      return false;
    }
  }

  private static attachDispatcher(): void {
    if (!this.subClient || this.dispatcherAttached) return;
    this.dispatcherAttached = true;
    this.subClient.on('message', (channel: string, message: string) => {
      const channelListeners = this.listeners.get(channel);
      if (!channelListeners) return;
      for (const listener of channelListeners) {
        listener(message);
      }
    });
  }

  /**
   * Tenant-scoped Cache Set with optional TTL in seconds
   */
  public static async set(tenantId: string, key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (!this.client) await this.connect();
    const scopedKey = `tenant:${tenantId}:${key}`;

    if (ttlSeconds) {
      await this.client!.set(scopedKey, value, 'EX', ttlSeconds);
    } else {
      await this.client!.set(scopedKey, value);
    }
  }

  /**
   * Tenant-scoped Cache Get
   */
  public static async get(tenantId: string, key: string): Promise<string | null> {
    if (!this.client) await this.connect();
    const scopedKey = `tenant:${tenantId}:${key}`;
    return this.client!.get(scopedKey);
  }

  /**
   * Tenant-scoped Cache Delete
   */
  public static async del(tenantId: string, key: string): Promise<number> {
    if (!this.client) await this.connect();
    const scopedKey = `tenant:${tenantId}:${key}`;
    return this.client!.del(scopedKey);
  }

  /**
   * Acquire distributed lock with TTL and optional unique owner token for safe compare-and-delete release
   */
  public static async acquireLock(lockKey: string, ttlMs: number = 5000, ownerToken?: string): Promise<boolean> {
    if (!this.client) await this.connect();
    const token = ownerToken ?? Date.now().toString();
    const result = await this.client!.set(`lock:${lockKey}`, token, 'PX', ttlMs, 'NX');
    return result === 'OK';
  }

  /**
   * Release distributed lock. When ownerToken is provided, uses atomic compare-and-delete
   * so an expired holder can never delete a lock now owned by another worker.
   */
  public static async releaseLock(lockKey: string, ownerToken?: string): Promise<void> {
    if (!this.client) await this.connect();
    const fullKey = `lock:${lockKey}`;
    if (ownerToken !== undefined) {
      const lua = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
      await this.client!.eval(lua, 1, fullKey, ownerToken);
      return;
    }
    await this.client!.del(fullKey);
  }

  /**
   * Token-Bucket / Sliding-Window Rate Limiting Engine
   */
  public static async checkRateLimit(
    tenantId: string,
    identifier: string,
    maxRequests: number = 100,
    windowSeconds: number = 60
  ): Promise<{ allowed: boolean; remaining: number; resetTimeMs: number }> {
    if (!this.client) await this.connect();

    const key = `ratelimit:${tenantId}:${identifier}`;

    const multi = this.client!.multi();
    multi.incr(key);
    multi.pttl(key);
    const results = await multi.exec();

    if (!results) {
      return { allowed: false, remaining: 0, resetTimeMs: Date.now() + windowSeconds * 1000 };
    }

    const count = results[0][1] as number;
    let ttl = results[1][1] as number;

    if (ttl < 0) {
      await this.client!.expire(key, windowSeconds);
      ttl = windowSeconds * 1000;
    }

    const resetTimeMs = Date.now() + ttl;

    if (count > maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        resetTimeMs,
      };
    }

    return {
      allowed: true,
      remaining: maxRequests - count,
      resetTimeMs,
    };
  }

  /**
   * Pub/Sub Event Broadcast
   */
  public static async publish(channel: string, message: string): Promise<number> {
    if (!this.client) await this.connect();
    return this.client!.publish(channel, message);
  }

  /**
   * Pub/Sub Event Subscriber (single dispatcher per client prevents listener leaks; cleans map if subscribe throws)
   */
  public static async subscribe(channel: string, listener: MessageListener): Promise<void> {
    if (!this.subClient) await this.connect();

    let channelListeners = this.listeners.get(channel);
    if (!channelListeners) {
      channelListeners = new Set();
      this.listeners.set(channel, channelListeners);
      try {
        await this.subClient!.subscribe(channel);
      } catch (err) {
        this.listeners.delete(channel);
        throw err;
      }
    }
    channelListeners.add(listener);
  }

  /**
   * Inspect active in-memory subscriber count (used by R11 teardown verification).
   */
  public static getActiveSubscriptionCount(channel?: string): number {
    if (channel !== undefined) {
      return this.listeners.get(channel)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  /**
   * Unsubscribe a specific listener and tear down Redis channel subscription when unused
   */
  public static async unsubscribe(channel: string, listener: MessageListener): Promise<void> {
    const channelListeners = this.listeners.get(channel);
    if (!channelListeners) return;

    channelListeners.delete(listener);
    if (channelListeners.size === 0) {
      this.listeners.delete(channel);
      if (this.subClient && this.isConnected) {
        await this.subClient.unsubscribe(channel);
      }
    }
  }

  /**
   * Cleanly disconnect Redis clients
   */
  public static async disconnect(): Promise<void> {
    this.listeners.clear();
    this.dispatcherAttached = false;
    this.isConnected = false;
    const tasks: Promise<unknown>[] = [];
    if (this.client) {
      tasks.push(this.client.quit().catch(() => this.client?.disconnect()));
      this.client = null;
    }
    if (this.subClient) {
      tasks.push(this.subClient.quit().catch(() => this.subClient?.disconnect()));
      this.subClient = null;
    }
    await Promise.all(tasks);
  }

  /**
   * Clear cache (for testing / maintenance)
   */
  public static async resetStore(): Promise<void> {
    if (this.client) {
      await this.client.flushdb();
    }
  }
}
