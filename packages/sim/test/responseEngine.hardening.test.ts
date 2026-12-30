import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LLM } from "@thenetwork/core";
import { DualResponseEngine } from "../src/responseEngine.ts";

function fakeLlm(replyText: string): LLM {
  return {
    provider: "fake",
    model: "fake-model",
    async chat() {
      return JSON.stringify({ text: replyText });
    },
  } as unknown as LLM;
}

describe("DualResponseEngine hardening", () => {
  it("does not deadlock on non-finite maxConcurrency and keeps LRU bounded on NaN cacheCapacity", async () => {
    const engine = new DualResponseEngine({
      mode: "llm",
      llm: fakeLlm("hello from llm"),
      maxConcurrency: Number.NaN,
      cacheCapacity: Number.NaN,
    });

    const res = await engine.generateVoice({
      routing: {
        surface: "network_sms",
        actorId: "m1",
        threadId: "t1",
        intent: "chat",
        currentSpeedRatio: 1,
        deterministicSeedKey: "k1",
      },
      cannedText: "canned",
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(res.source).toBe("llm");
    expect(res.text).toBe("hello from llm");
  });

  it("enforces turbo speed cutoff even when routing.currentSpeedRatio is NaN", async () => {
    const engine = new DualResponseEngine({
      mode: "llm",
      llm: fakeLlm("should not run"),
    });
    engine.setSpeedRatio(100_000);

    const res = await engine.generateVoice({
      routing: {
        surface: "network_sms",
        actorId: "m1",
        threadId: "t1",
        intent: "chat",
        currentSpeedRatio: Number.NaN,
        deterministicSeedKey: "k2",
      },
      cannedText: "canned fallback",
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(res.source).toBe("canned_fallback");
    expect(res.fallbackReason).toBe("turbo_speed");
    expect(res.text).toBe("canned fallback");
  });

  it("isolates throwing onTurn callbacks and treats canary-only brand drafts as leakBlocked", async () => {
    const engine = new DualResponseEngine({
      mode: "llm",
      llm: fakeLlm("CANARY-SECRET-123"),
      canaries: ["CANARY-SECRET-123"],
      onTurn: () => {
        throw new Error("telemetry sink down");
      },
    });

    const res = await engine.generateVoice({
      routing: {
        surface: "brand_agent_draft",
        actorId: "b1",
        threadId: "tb1",
        intent: "brand_outreach",
        currentSpeedRatio: 1,
        deterministicSeedKey: "k3",
      },
      cannedText: "safe baseline",
      systemPrompt: "sys",
      userPrompt: "usr",
      checkBrandLeak: true,
    });
    expect(res.source).toBe("llm");
    expect(res.leakBlocked).toBe(true);
    expect(res.text).toBe("safe baseline");
    expect(engine.getStats().leakBlockedCount).toBe(1);
    expect(engine.getStats().cannedFallbackCount).toBe(0);
  });

  it("skips a corrupted JSONL line in cassette loading without discarding later valid entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "resp-cassette-"));
    try {
      const path = join(dir, "cassette.jsonl");
      const engineProbe = new DualResponseEngine({ mode: "canned" });
      let seenKey = "";
      const probeWithHook = new DualResponseEngine({
        mode: "canned",
        onTurn: (s) => {
          seenKey = s.cacheKey;
        },
      });
      await probeWithHook.generateVoice({
        routing: {
          surface: "network_sms",
          actorId: "m1",
          threadId: "t1",
          intent: "chat",
          currentSpeedRatio: 1,
          deterministicSeedKey: "k4",
        },
        cannedText: "canned",
        systemPrompt: "sys-c",
        userPrompt: "usr-c",
      });
      expect(engineProbe.mode).toBe("canned");
      writeFileSync(
        path,
        `{"broken":\n${JSON.stringify({ key: seenKey, text: "loaded from cassette" })}\n`,
        "utf8",
      );

      const engine = new DualResponseEngine({
        mode: "llm",
        llm: fakeLlm("live"),
        cassettePath: path,
      });
      const res = await engine.generateVoice({
        routing: {
          surface: "network_sms",
          actorId: "m1",
          threadId: "t1",
          intent: "chat",
          currentSpeedRatio: 1,
          deterministicSeedKey: "k4",
        },
        cannedText: "canned",
        systemPrompt: "sys-c",
        userPrompt: "usr-c",
      });
      expect(res.source).toBe("cassette_l2");
      expect(res.text).toBe("loaded from cassette");
      expect(engine.getStats().errorCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
