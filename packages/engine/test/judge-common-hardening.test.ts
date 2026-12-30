import { describe, expect, test } from "vitest";
import {
  checkMemberFacing,
  evidenceTag,
  factAgeDays,
  JudgeCache,
  passCacheKey,
  ReplyFields,
  runCachedPass,
} from "../src/judgeCommon.ts";
import type { Candidate } from "../src/types.ts";
import type { World } from "../src/world.ts";

describe("judgeCommon hardening", () => {
  test("vocabGuard refreshes when privateVocab contents change at the same size", () => {
    const vocab = new Set(["secretone"]);
    expect(checkMemberFacing("mentions secretone here", vocab).ok).toBe(false);

    vocab.delete("secretone");
    vocab.add("secrettwo");

    const check = checkMemberFacing("mentions secrettwo here", vocab);
    expect(check.ok).toBe(false);
    expect(check.reasons.some(r => r.startsWith("private_vocabulary:"))).toBe(true);
    expect(checkMemberFacing("mentions s3cr3ttw0 here", vocab).ok).toBe(false);
    expect(checkMemberFacing("mentions secretone here", vocab).ok).toBe(true);
  });

  test("runCachedPass falls back to concurrency 1 when configured concurrency is NaN or non-finite", async () => {
    const candidate = {
      key: "c1",
      participants: ["m1", "m2"],
      via: "direct",
      lane: "general",
      entities: [],
    } as unknown as Candidate;
    const world = {
      now: 1_700_000_000_000,
      pack: { id: "ntwrk", version: "1" },
      cfg: { judge: { concurrency: Number.NaN } },
    } as unknown as World;
    const llm = {
      async chat() {
        return JSON.stringify({ verdict: "yes" });
      },
    };
    const cache = new JudgeCache<{ verdict: string }>(60_000);
    const stats = { calls: 0, cacheHits: 0, failures: 0 };
    const log: { key: string; cacheKey: string; verdict: { verdict: string } | null; cached: boolean }[] = [];

    const out = await runCachedPass(
      world,
      [candidate],
      llm as never,
      cache,
      stats,
      () => ({
        pass: "screen",
        version: "v1",
        messages: [{ role: "user", content: "{}" }],
        refs: { P1: "m1", P2: "m2" },
        settings: {},
        parse: raw => raw as { verdict: string },
      }),
      log,
    );

    expect(out.get("c1")).toEqual({ verdict: "yes" });
    expect(stats.calls).toBe(1);
    expect(stats.failures).toBe(0);
    expect(log).toHaveLength(1);
  });

  test("JudgeCache fails closed on non-finite timestamps/ttl and enforces bounded capacity on NaN maxEntries", () => {
    const cache = new JudgeCache<string>(1000, Number.NaN);
    cache.set("k1", "v1", 1000);
    expect(cache.get("k1", Number.NaN)).toBeUndefined();
    expect(cache.get("k1", Number.POSITIVE_INFINITY)).toBeUndefined();

    cache.set("k2", "v2", Number.NaN);
    expect(cache.get("k2", 1000)).toBeUndefined();

    const nanTtlCache = new JudgeCache<string>(Number.NaN, 2);
    nanTtlCache.set("k1", "v1", 1000);
    expect(nanTtlCache.get("k1", 1000)).toBeUndefined();

    const smallCache = new JudgeCache<string>(1000, 1.9);
    smallCache.set("a", "1", 1000);
    smallCache.set("b", "2", 1001);
    expect(smallCache.size).toBe(1);
    expect(smallCache.get("a", 1002)).toBeUndefined();
    expect(smallCache.get("b", 1002)).toBe("2");
  });

  test("ReplyFields ignores inherited prototype properties", () => {
    const proto = { verdict: "yes", reasoning: "inherited", flag: true, confidence: 0.9, cited_facts: [{ fact: "inherited" }] };
    const raw = Object.create(proto) as Record<string, unknown>;
    const rf = new ReplyFields(raw, "not object");
    expect(rf.text("reasoning")).toBe("");
    expect(rf.verdict(false)).toBeUndefined();
    expect(rf.prob("confidence")).toBeUndefined();
    rf.bool("flag");
    expect(rf.citedFacts()).toEqual([]);
    expect(rf.errs).toEqual(["reasoning", "verdict", "confidence", "flag"]);
  });

  test("factAgeDays and evidenceTag ignore non-finite timestamps and fall back to validFrom", () => {
    const now = 10 * 86_400_000;
    const f = { provenance: "said", confidence: 0.9, observedAt: Number.NaN, validFrom: 7 * 86_400_000 };
    expect(factAgeDays(f, now)).toBe(3);
    expect(factAgeDays(f, Number.NaN)).toBeUndefined();
    expect(evidenceTag(f, now)).toBe("[stated, conf 0.9, 3d old]");
    expect(evidenceTag({ provenance: "said", confidence: 0.9, observedAt: Number.NaN }, now)).toBe("[stated, conf 0.9]");
  });

  test("passCacheKey distinguishes user payloads carrying own __proto__ properties", () => {
    const world = { pack: { id: "ntwrk", version: "1" } } as unknown as World;
    const cand = { key: "c1", participants: ["m1"], via: "direct", lane: "l", entities: [] } as unknown as Candidate;
    const req = (content: string) => ({
      pass: "screen" as const,
      version: "v1",
      messages: [{ role: "user" as const, content }],
      refs: {},
      settings: {},
      parse: (x: unknown) => x,
    });
    const k1 = passCacheKey(world, cand, req('{"__proto__":{"days_ago":1.9}}'));
    const k2 = passCacheKey(world, cand, req("{}"));
    expect(k1).not.toBe(k2);
  });
});
