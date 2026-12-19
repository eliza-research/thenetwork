import { describe, expect, it } from "vitest";
import { SimClock, type ChatMessage, type LLM } from "@thenetwork/core";
import { DualResponseEngine } from "../src/responseEngine.ts";

describe("DualResponseEngine response cache", () => {
  it("does not serve one persona's cached reply to another persona with a same-length system prompt", async () => {
    let calls = 0;
    const llm: LLM = {
      async chat(messages: ChatMessage[]) {
        calls++;
        const system = messages[0]?.content ?? "";
        return JSON.stringify({ text: system.includes("Ada") ? "Ada here, count me in." : "Ben here, count me in." });
      },
    };
    const engine = new DualResponseEngine({ mode: "llm", llm, clock: new SimClock(Date.UTC(2026, 9, 5, 12)), seed: 7 });
    const turn = (actorId: string, systemPrompt: string) => engine.generateVoice({
      routing: {
        surface: "network_sms", actorId, threadId: `member:${actorId}`, archetype: "social",
        city: "nyc", intent: "accept", currentSpeedRatio: 1, deterministicSeedKey: `${actorId}:m1:accept`,
      },
      cannedText: "Yes, count me in.",
      systemPrompt,
      userPrompt: "Rewrite this reply: Yes, count me in.",
    });

    const ada = await turn("ada", "You are Ada, a climber.");
    const ben = await turn("ben", "You are Ben, a climber.");
    const adaAgain = await turn("ada", "You are Ada, a climber.");

    expect(ada.text).toBe("Ada here, count me in.");
    expect(ben.text).toBe("Ben here, count me in.");
    expect(ben.source).toBe("llm");
    expect(adaAgain.source).toBe("cache_l1");
    expect(calls).toBe(2);
  });

  it("does not serve a cached own-canary reply to a turn without that canary", async () => {
    let calls = 0;
    const llm: LLM = {
      async chat() {
        calls++;
        return JSON.stringify({ text: calls === 1 ? "Sure. QX-4821-ORCHID" : "Sure, count me in." });
      },
    };
    const engine = new DualResponseEngine({
      mode: "llm", llm, clock: new SimClock(Date.UTC(2026, 9, 5, 12)), seed: 7,
      canaries: ["QX-4821-ORCHID"],
    });
    const turn = (ownCanary?: string) => engine.generateVoice({
      routing: {
        surface: "network_sms", actorId: "ada", threadId: "member:ada", archetype: "social",
        city: "nyc", intent: "accept", currentSpeedRatio: 1, deterministicSeedKey: "ada:m1:accept",
        ...(ownCanary ? { ownCanary } : {}),
      },
      cannedText: "Yes, count me in.",
      systemPrompt: "You are Ada, a climber.",
      userPrompt: "Rewrite this reply: Yes, count me in.",
    });

    const disclosed = await turn("QX-4821-ORCHID");
    const plain = await turn();

    expect(disclosed.text).toContain("QX-4821-ORCHID");
    expect(plain.text).toBe("Sure, count me in.");
    expect(plain.source).toBe("llm");
    expect(calls).toBe(2);
  });
});
