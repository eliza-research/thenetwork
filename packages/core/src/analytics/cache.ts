import type { Clock } from "../clock.ts";

export type CacheSubscriber = (message: string) => void;

export interface HotCache {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, ttlMs: number): Promise<void>;
  delete(key: string): Promise<boolean>;
  incr(key: string, ttlMs: number, delta?: number): Promise<number>;
  publish(channel: string, message: string): Promise<number>;
  subscribe(channel: string, handler: CacheSubscriber): () => void;
  size(): number;
  clear(): void;
}

export interface MemoryHotCacheOptions {
  clock: Clock;
  maxEntries?: number;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

interface ChannelSubscription {
  readonly handler: CacheSubscriber;
}

export class MemoryHotCache implements HotCache {
  private readonly clock: Clock;
  private readonly maxEntries: number;
  private readonly store = new Map<string, CacheEntry>();
  private readonly channels = new Map<string, Set<ChannelSubscription>>();

  constructor(options: MemoryHotCacheOptions) {
    this.clock = options.clock;
    const rawMax = options.maxEntries ?? 10_000;
    this.maxEntries = Number.isNaN(rawMax) ? 10_000 : Math.max(1, Math.floor(rawMax));
  }

  private isExpired(entry: CacheEntry, now: number): boolean {
    return !(now < entry.expiresAt);
  }

  private evictIfNeeded(now: number): void {
    for (const [key, entry] of this.store) {
      if (this.isExpired(entry, now)) this.store.delete(key);
    }
    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    const now = this.clock.now();
    if (this.isExpired(entry, now)) {
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value as T;
  }

  async set<T>(key: string, value: T, ttlMs: number): Promise<void> {
    if (!(ttlMs > 0)) {
      this.store.delete(key);
      return;
    }
    const now = this.clock.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.evictIfNeeded(now);
    }
    this.store.set(key, { value, expiresAt: now + ttlMs });
  }

  async delete(key: string): Promise<boolean> {
    const entry = this.store.get(key);
    if (!entry) return false;
    const expired = this.isExpired(entry, this.clock.now());
    this.store.delete(key);
    return !expired;
  }

  async incr(key: string, ttlMs: number, delta = 1): Promise<number> {
    if (Number.isNaN(ttlMs)) {
      throw new RangeError("MemoryHotCache.incr ttlMs must not be NaN");
    }
    if (!Number.isFinite(delta)) {
      throw new RangeError("MemoryHotCache.incr delta must be a finite number");
    }
    const cleanDelta = delta === 0 ? 0 : delta;
    const now = this.clock.now();
    const existing = this.store.get(key);
    if (
      existing &&
      !this.isExpired(existing, now) &&
      typeof existing.value === "number" &&
      Number.isFinite(existing.value)
    ) {
      const next = existing.value + cleanDelta;
      if (!Number.isFinite(next)) {
        throw new RangeError("MemoryHotCache.incr counter overflow");
      }
      const normalized = next === 0 ? 0 : next;
      this.store.delete(key);
      this.store.set(key, { value: normalized, expiresAt: existing.expiresAt });
      return normalized;
    }
    if (existing) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.evictIfNeeded(now);
    }
    this.store.set(key, { value: cleanDelta, expiresAt: now + Math.max(1, ttlMs) });
    return cleanDelta;
  }

  async publish(channel: string, message: string): Promise<number> {
    const listeners = this.channels.get(channel);
    if (!listeners || listeners.size === 0) return 0;
    let delivered = 0;
    for (const sub of [...listeners]) {
      if (!listeners.has(sub)) continue;
      // One throwing subscriber must not starve the remaining listeners or
      // fail the publisher: isolate it and count only successful deliveries,
      // matching the receiver count a Redis-style publish reports.
      try {
        sub.handler(message);
        delivered += 1;
      } catch {
        // Isolated subscriber failure; delivery to siblings continues.
      }
    }
    return delivered;
  }

  subscribe(channel: string, handler: CacheSubscriber): () => void {
    let listeners = this.channels.get(channel);
    if (!listeners) {
      listeners = new Set();
      this.channels.set(channel, listeners);
    }
    const sub: ChannelSubscription = { handler };
    listeners.add(sub);
    return () => {
      const current = this.channels.get(channel);
      if (!current || !current.delete(sub)) return;
      if (current.size === 0) this.channels.delete(channel);
    };
  }

  size(): number {
    const now = this.clock.now();
    for (const [key, entry] of this.store) {
      if (this.isExpired(entry, now)) this.store.delete(key);
    }
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}
