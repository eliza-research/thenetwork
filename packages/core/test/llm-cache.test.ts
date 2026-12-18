import { describe, expect, test, vi } from "vitest";
import type { Clock } from "../src/clock.ts";
import type { ChatMessage, LLM } from "../src/llm.ts";
import { withLLMCache } from "../src/llmCache.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeClock(start = 1_700_000_000_000): Clock & { advance(ms: number): void } {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

const MSGS: ChatMessage[] = [{ role: "user", content: "classify this request" }];

describe("withLLMCache clearCache epoch isolation", () => {
  test("clearCache prevents an in-flight pre-clear call from repopulating the cache on completion", async () => {
    const clock = fakeClock();
    const pending: Array<Deferred<string>> = [];
    const llm: LLM = {
      chat: () => {
        const d = deferred<string>();
        pending.push(d);
        return d.promise;
      },
    };
    const cached = withLLMCache(llm, { clock, ttlMs: 60_000 });

    const p1 = cached.chat(MSGS);
    await Promise.resolve();
    expect(pending).toHaveLength(1);

    cached.clearCache();

    pending[0]!.resolve("stale-v1");
    expect(await p1).toBe("stale-v1");
    expect(cached.cacheStats()).toEqual({ hits: 0, misses: 1, coalesced: 0, size: 0 });

    const p2 = cached.chat(MSGS);
    await Promise.resolve();
    expect(pending).toHaveLength(2);
    pending[1]!.resolve("fresh-v2");
    expect(await p2).toBe("fresh-v2");
    expect(cached.cacheStats()).toEqual({ hits: 0, misses: 2, coalesced: 0, size: 1 });

    expect(await cached.chat(MSGS)).toBe("fresh-v2");
    expect(pending).toHaveLength(2);
    expect(cached.cacheStats()).toEqual({ hits: 1, misses: 2, coalesced: 0, size: 1 });
  });

  test("clearCache detaches in-flight calls so post-clear callers do not coalesce onto stale work", async () => {
    const clock = fakeClock();
    const pending: Array<Deferred<string>> = [];
    const llm: LLM = {
      chat: () => {
        const d = deferred<string>();
        pending.push(d);
        return d.promise;
      },
    };
    const cached = withLLMCache(llm, { clock, ttlMs: 60_000 });

    const p1 = cached.chat(MSGS);
    await Promise.resolve();
    expect(pending).toHaveLength(1);

    cached.clearCache();

    // Two concurrent post-clear callers must start a fresh upstream call and coalesce with each other, not p1.
    const p2 = cached.chat(MSGS);
    const p3 = cached.chat(MSGS);
    await Promise.resolve();
    expect(pending).toHaveLength(2);
    expect(cached.cacheStats()).toEqual({ hits: 0, misses: 2, coalesced: 1, size: 0 });

    pending[0]!.resolve("stale-v1");
    expect(await p1).toBe("stale-v1");
    expect(cached.cacheStats().size).toBe(0);

    pending[1]!.resolve("fresh-v2");
    expect(await p2).toBe("fresh-v2");
    expect(await p3).toBe("fresh-v2");

    expect(await cached.chat(MSGS)).toBe("fresh-v2");
    expect(pending).toHaveLength(2);
    expect(cached.cacheStats()).toEqual({ hits: 1, misses: 2, coalesced: 1, size: 1 });
  });

  test("slow pre-clear resolution or rejection does not clobber post-clear entries or in-flight state", async () => {
    const clock = fakeClock();
    const pending: Array<Deferred<string>> = [];
    const llm: LLM = {
      chat: () => {
        const d = deferred<string>();
        pending.push(d);
        return d.promise;
      },
    };
    const cached = withLLMCache(llm, { clock, ttlMs: 60_000 });

    // Subcase A: post-clear call finishes first; slow pre-clear completion must not overwrite fresh entry.
    const slowPre = cached.chat(MSGS);
    await Promise.resolve();
    cached.clearCache();

    const fastPost = cached.chat(MSGS);
    await Promise.resolve();
    expect(pending).toHaveLength(2);

    pending[1]!.resolve("fresh-v2");
    expect(await fastPost).toBe("fresh-v2");

    pending[0]!.resolve("stale-v1");
    expect(await slowPre).toBe("stale-v1");

    expect(await cached.chat(MSGS)).toBe("fresh-v2");
    expect(pending).toHaveLength(2);

    // Subcase B: pre-clear rejection while post-clear call is still in flight must not remove post-clear in-flight entry.
    cached.clearCache();
    const failingPre = cached.chat(MSGS);
    await Promise.resolve();
    cached.clearCache();

    const postLeader = cached.chat(MSGS);
    await Promise.resolve();
    expect(pending).toHaveLength(4);

    pending[2]!.reject(new Error("pre-clear upstream failure"));
    await expect(failingPre).rejects.toThrow("pre-clear upstream failure");

    const postJoiner = cached.chat(MSGS);
    await Promise.resolve();
    expect(pending).toHaveLength(4);

    pending[3]!.resolve("fresh-v3");
    expect(await postLeader).toBe("fresh-v3");
    expect(await postJoiner).toBe("fresh-v3");
  });

  test("repeated clearCache generations isolate earlier runs and preserve normal TTL behavior", async () => {
    const clock = fakeClock();
    const pending: Array<Deferred<string>> = [];
    const llm: LLM = {
      chat: () => {
        const d = deferred<string>();
        pending.push(d);
        return d.promise;
      },
    };
    const cached = withLLMCache(llm, { clock, ttlMs: 1_000 });

    const p0 = cached.chat(MSGS);
    await Promise.resolve();
    cached.clearCache();

    const p1 = cached.chat(MSGS);
    await Promise.resolve();
    cached.clearCache();

    const p2 = cached.chat(MSGS);
    await Promise.resolve();
    expect(pending).toHaveLength(3);

    pending[0]!.resolve("gen0");
    pending[1]!.resolve("gen1");
    expect(await p0).toBe("gen0");
    expect(await p1).toBe("gen1");
    expect(cached.cacheStats().size).toBe(0);

    pending[2]!.resolve("gen2");
    expect(await p2).toBe("gen2");
    expect(cached.cacheStats().size).toBe(1);
    expect(await cached.chat(MSGS)).toBe("gen2");

    clock.advance(1_000);
    const p3 = cached.chat(MSGS);
    await Promise.resolve();
    expect(pending).toHaveLength(4);
    pending[3]!.resolve("gen2-refreshed");
    expect(await p3).toBe("gen2-refreshed");
  });

  test("a coalesced joiner's own deadline rejects it while the originator still settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = deferred<string>();
      const chat = vi.fn(() => pending.promise);
      const cached = withLLMCache({ chat }, { clock: fakeClock() });
      const originator = cached.chat(MSGS, { deadlineMs: 0 });
      const unlimited = cached.chat(MSGS, { deadlineMs: 0 });
      const longWait = cached.chat(MSGS, { deadlineMs: 2 ** 31 });
      const joiner = cached.chat(MSGS, { deadlineMs: 10 });
      const controller = new AbortController();
      const cancel = cached.chat(MSGS, { deadlineMs: 20, signal: controller.signal });
      controller.abort();
      await expect(cancel).rejects.toMatchObject({ code: "aborted" });
      expect(vi.getTimerCount()).toBe(2);
      vi.advanceTimersByTime(10);
      await expect(joiner).rejects.toMatchObject({ code: "deadline" });
      expect(chat).toHaveBeenCalledExactlyOnceWith(MSGS, {});
      pending.resolve("shared");
      expect(await Promise.all([originator, unlimited, longWait])).toEqual(["shared", "shared", "shared"]);
      expect(vi.getTimerCount()).toBe(0);
      expect(await cached.chat(MSGS)).toBe("shared");
      expect(cached.cacheStats()).toEqual({ hits: 1, misses: 1, coalesced: 4, size: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("the originator's deadline does not fail a joiner with no deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = deferred<string>();
      const chat = vi.fn(() => pending.promise);
      const cached = withLLMCache({ chat }, { clock: fakeClock() });
      const originator = cached.chat(MSGS, { deadlineMs: 10 });
      const joiner = cached.chat(MSGS);
      vi.advanceTimersByTime(10);
      await expect(originator).rejects.toMatchObject({ code: "deadline" });
      // The shared call carries no single caller's deadline, so it can still settle and cache.
      expect(chat).toHaveBeenCalledExactlyOnceWith(MSGS, {});
      pending.resolve("shared");
      expect(await joiner).toBe("shared");
      expect(await cached.chat(MSGS)).toBe("shared");
      expect(chat).toHaveBeenCalledTimes(1);
      expect(cached.cacheStats()).toEqual({ hits: 1, misses: 1, coalesced: 1, size: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a coalesced joiner inside its deadline still gets the shared result", async () => {
    const clock = fakeClock();
    const pending: Array<Deferred<string>> = [];
    const llm: LLM = {
      chat: () => {
        const d = deferred<string>();
        pending.push(d);
        return d.promise;
      },
    };
    const cached = withLLMCache(llm, { clock });
    const originator = cached.chat(MSGS);
    await Promise.resolve();
    const joiner = cached.chat(MSGS, { deadlineMs: 60_000 });
    pending[0]!.resolve("shared");
    expect(await originator).toBe("shared");
    expect(await joiner).toBe("shared");
    expect(pending).toHaveLength(1);
  });
});
