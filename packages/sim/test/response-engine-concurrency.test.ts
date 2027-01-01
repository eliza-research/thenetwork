import { describe, expect, it } from "vitest";
import { SimClock, type ChatMessage, type LLM } from "@thenetwork/core";
import { DualResponseEngine } from "../src/responseEngine.ts";

const flushMicrotasks = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

describe("DualResponseEngine concurrency bound", () => {
  it("holds maxConcurrency when a new generation starts while a woken waiter has not resumed", async () => {
    const gates: (() => void)[] = [];
    let calls = 0;
    let current = 0;
    let peak = 0;
    let startFifth: () => void = () => {};
    let fifth: ReturnType<DualResponseEngine["generateVoice"]> | undefined;

    const llm: LLM = {
      async chat(_messages: ChatMessage[]) {
        calls++;
        current++;
        if (current > peak) peak = current;
        if (calls === 3) startFifth();
        await new Promise<void>(resolve => gates.push(resolve));
        current--;
        return JSON.stringify({ text: "Count me in." });
      },
    };
    const engine = new DualResponseEngine({
      mode: "llm",
      llm,
      maxConcurrency: 2,
      clock: new SimClock(Date.UTC(2026, 9, 5, 12)),
      seed: 7,
    });
    const turn = (i: number) => engine.generateVoice({
      routing: {
        surface: "network_sms",
        actorId: `actor_${i}`,
        threadId: `t_${i}`,
        archetype: "social",
        city: "nyc",
        intent: "accept",
        currentSpeedRatio: 1,
        deterministicSeedKey: `conc_${i}`,
      },
      cannedText: "fallback",
      systemPrompt: "sys",
      userPrompt: `prompt ${i}`,
    });
    startFifth = () => {
      fifth = turn(5);
    };

    const turns = [turn(1), turn(2), turn(3), turn(4)];
    await flushMicrotasks();
    expect(calls).toBe(2);

    gates[0]!();
    gates[1]!();
    await flushMicrotasks();
    expect(peak).toBeLessThanOrEqual(2);

    for (const release of gates.splice(0)) release();
    await flushMicrotasks();
    for (const release of gates.splice(0)) release();
    const results = await Promise.all([...turns, fifth!]);
    expect(results.every(r => r.source === "llm")).toBe(true);
    expect(calls).toBe(5);
    expect(peak).toBeLessThanOrEqual(2);
    expect(engine.getStats().inFlight).toBe(0);
  });
});
