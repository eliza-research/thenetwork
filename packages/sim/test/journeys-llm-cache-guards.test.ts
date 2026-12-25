import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LLMError } from "@thenetwork/core";
import { JourneyLLMCache, hashRequestKey, verifyReplayCacheHitRate } from "../src/journeys/llmCache.ts";

describe("JourneyLLMCache hardening", () => {
  it("enforces exact budget and request caps at >= instead of allowing one extra live fetch", async () => {
    let calls = 0;
    const upstreamFetch = async () => {
      calls++;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `reply-${calls}` }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const cache = new JourneyLLMCache({ cachePath: null, maxBudgetUsd: 1, maxRequests: 1, upstreamFetch });
    await cache.fetch("https://example.test/v1/chat", { method: "POST", body: JSON.stringify({ q: 1 }) });
    await expect(
      cache.fetch("https://example.test/v1/chat", { method: "POST", body: JSON.stringify({ q: 2 }) }),
    ).rejects.toThrow(LLMError);
    expect(calls).toBe(1);

    const zeroBudget = new JourneyLLMCache({ cachePath: null, maxBudgetUsd: 0, maxRequests: 5, upstreamFetch });
    await expect(
      zeroBudget.fetch("https://example.test/v1/chat", { method: "POST", body: JSON.stringify({ q: 3 }) }),
    ).rejects.toThrow(LLMError);
    expect(calls).toBe(1);
  });

  it("rejects non-finite or negative budget and timeout options in constructor", () => {
    expect(() => new JourneyLLMCache({ cachePath: null, maxBudgetUsd: Number.NaN })).toThrow(RangeError);
    expect(() => new JourneyLLMCache({ cachePath: null, maxBudgetUsd: -0.5 })).toThrow(RangeError);
    expect(() => new JourneyLLMCache({ cachePath: null, maxRequests: -1 })).toThrow(RangeError);
    expect(() => new JourneyLLMCache({ cachePath: null, maxRequests: 1.5 })).toThrow(RangeError);
    expect(() => new JourneyLLMCache({ cachePath: null, timeoutMs: 0 })).toThrow(RangeError);
    expect(() => new JourneyLLMCache({ cachePath: null, deadlineMs: Number.NaN })).toThrow(RangeError);
  });

  it("ignores malformed or non-2xx cache entries on disk so cache hits cannot throw RangeError", async () => {
    const dir = mkdtempSync(join(tmpdir(), "journey-cache-"));
    try {
      const cachePath = join(dir, "cache.jsonl");
      const url = "https://example.test/v1/chat";
      const badKey = hashRequestKey(url, JSON.stringify({ msg: "bad" }));
      const errKey = hashRequestKey(url, JSON.stringify({ msg: "err" }));
      const goodKey = hashRequestKey(url, JSON.stringify({ msg: "good" }));
      writeFileSync(
        cachePath,
        [
          JSON.stringify({ key: badKey, url, status: 999, body: { ok: false }, recordedAt: "2026-01-01T00:00:00Z" }),
          JSON.stringify({ key: errKey, url, status: 500, body: { error: "boom" }, recordedAt: "2026-01-01T00:00:00Z" }),
          JSON.stringify({ key: "", url, status: 200, body: { ok: true }, recordedAt: "2026-01-01T00:00:00Z" }),
          JSON.stringify({ key: goodKey, url, status: 200, body: { choices: [{ message: { content: "hi" } }] }, recordedAt: "2026-01-01T00:00:00Z" }),
        ].join("\n") + "\n",
        "utf8",
      );
      const cache = new JourneyLLMCache({ cachePath, maxBudgetUsd: 1, maxRequests: 5 });
      expect(cache.size).toBe(1);
      const res = await cache.fetch(url, { method: "POST", body: JSON.stringify({ msg: "good" }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-journeys-cache")).toBe("hit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hashes Date via toJSON, decodes Uint8Array bodies equivalently, and rejects cyclic bodies", () => {
    const url = "https://example.test/v1/chat";
    expect(hashRequestKey(url, { at: new Date(1000) })).not.toBe(hashRequestKey(url, { at: new Date(2000) }));
    const raw = JSON.stringify({ a: 1, b: 2 });
    expect(hashRequestKey(url, new TextEncoder().encode(raw))).toBe(hashRequestKey(url, JSON.stringify({ b: 2, a: 1 })));
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => hashRequestKey(url, cyclic)).toThrow(TypeError);

    // Bigint values must not collide with strings or raw tagged strings
    expect(hashRequestKey(url, { n: 123n })).not.toBe(hashRequestKey(url, { n: "123" }));
    expect(hashRequestKey(url, { n: 123n })).not.toBe(hashRequestKey(url, { n: "bigint:123" }));
    expect(hashRequestKey(url, { n: 123n })).toBe(hashRequestKey(url, { n: 123n }));

    // A self-referential toJSON() must raise cyclic TypeError instead of overflowing the stack
    const cyclicToJson = { toJSON() { return this; } };
    expect(() => hashRequestKey(url, cyclicToJson)).toThrow(TypeError);
  });

  it("preserves verifyReplayCacheHitRate invariants", async () => {
    const summary = await verifyReplayCacheHitRate();
    expect(summary.coldMisses).toBe(4);
    expect(summary.warmHits).toBe(4);
    expect(summary.replayCacheHitRate).toBe(1);
    expect(summary.budgetCapTriggered).toBe(true);
    expect(summary.budgetBreaches).toBe(0);
  });
});
