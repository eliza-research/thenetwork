import { describe, expect, it } from "vitest";
import { ChaosEngine, type ChaosRule } from "../src/chaos.ts";

const latencyRule = (id: string, medianMs: number, sigma?: number): ChaosRule => ({
  id,
  service: "*",
  probability: 1,
  enabled: true,
  fault: { kind: "latency", medianMs, ...(sigma !== undefined ? { sigma } : {}) },
});

describe("chaos latency delay", () => {
  it("a non-finite median or sigma still yields a finite positive delay", () => {
    for (const rule of [
      latencyRule("nan-median", Number.NaN),
      latencyRule("inf-median", Number.POSITIVE_INFINITY),
      latencyRule("zero-median", 0),
      latencyRule("nan-sigma", 250, Number.NaN),
      latencyRule("inf-sigma", 250, Number.POSITIVE_INFINITY),
    ]) {
      const chaos = new ChaosEngine();
      chaos.upsertRule(rule);
      const hit = chaos.evaluateHttpFault("x", "/2/tweets", 1_000, 1);
      expect(hit?.rule.id).toBe(rule.id);
      expect(Number.isFinite(hit?.delayMs)).toBe(true);
      expect(hit?.delayMs).toBeGreaterThanOrEqual(1);
    }
  });

  it("a huge finite median whose draw overflows is capped, not Infinity", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule(latencyRule("huge-median", 1e308, 10));
    const hit = chaos.evaluateHttpFault("x", "/2/tweets", 1_000, 1);
    expect(Number.isFinite(hit?.delayMs)).toBe(true);
    expect(hit?.delayMs).toBeGreaterThanOrEqual(1);
  });

  it("an ordinary median still yields a positive finite delay", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule(latencyRule("normal", 250, 0.25));
    const hit = chaos.evaluateHttpFault("x", "/2/tweets", 1_000, 1);
    expect(Number.isFinite(hit?.delayMs)).toBe(true);
    expect(hit?.delayMs).toBeGreaterThanOrEqual(1);
  });
});
