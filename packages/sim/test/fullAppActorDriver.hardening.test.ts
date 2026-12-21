import { describe, expect, it, vi } from "vitest";
import { SimClock } from "@thenetwork/core";
import type { MockSessionState } from "@vibestack/thenetwork/state.ts";
import { FullAppActorDriver } from "../src/fullAppActorDriver.ts";
import type { FullAppActorProfile } from "../src/fullAppTypes.ts";
import type { DualResponseEngine } from "../src/responseEngine.ts";

function makeActor(overrides: Partial<FullAppActorProfile> = {}): FullAppActorProfile {
  return {
    id: "actor-1",
    firstName: "Maya",
    lastName: "Chen",
    phone: "+12125550199",
    city: "nyc",
    neighborhood: "SoHo",
    ageAtStart: 29,
    birthKey: 19970515,
    gender: "woman",
    role: "builder",
    writingStyle: "warm",
    interests: ["coffee", "books"],
    flakiness: 0.05,
    lateArrivalBias: 0,
    loveSeeks: [],
    ...overrides,
  } as FullAppActorProfile;
}

function makeMockState(messages: Array<{ id: string; chatId: string; to: string; text: string; createdAtMs: number }>): MockSessionState {
  const map = new Map(
    messages.map((m) => [
      m.id,
      { ...m, direction: "outbound" as const },
    ]),
  );
  return { blooioMessages: map } as unknown as MockSessionState;
}

describe("FullAppActorDriver hardening", () => {
  it("does not increment llmVoicedTurns when inverted LLM output falls back to cannedText", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 1, 12, 0, 0));
    const actor = makeActor();
    const mockState = makeMockState([
      {
        id: "out-1",
        chatId: actor.phone,
        to: actor.phone,
        text: "How did your date go? Would you want to see them again?",
        createdAtMs: clock.now(),
      },
    ]);
    const voiceEngine = {
      generateVoice: vi.fn(async () => ({
        text: "Sorry, it was awful and I cannot meet again.",
        source: "llm" as const,
        leakBlocked: false,
      })),
    } as unknown as DualResponseEngine;

    const sent: string[] = [];
    const driver = new FullAppActorDriver({
      clock,
      seed: 11,
      mockState,
      voiceEngine,
      spotlightActorIds: new Set([actor.id]),
      sendInbound: async (_phone, text) => {
        sent.push(text);
        return 200;
      },
      sendReceipt: async () => 200,
    });
    const st = driver.registerActor(actor, "love");

    const summary = await driver.pollAndRespond();
    expect(summary.repliesSent).toBe(1);
    expect(summary.llmVoicedTurns).toBe(0);
    expect(st.llmVoicedTurns).toBe(0);
    expect(driver.totalLlmVoicedTurns).toBe(0);
    expect(sent[0]).toContain("It went really well!");
  });

  it("does not mark optedOut, feedbackSentCount, checkedInCount, or careerProfileSent when inbound delivery fails", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 1, 12, 0, 0));
    const a1 = makeActor({ id: "a1", phone: "+12125550101" });
    const a2 = makeActor({ id: "a2", phone: "+12125550102" });
    const a3 = makeActor({ id: "a3", phone: "+12125550103" });
    const mockState = makeMockState([
      { id: "m1", chatId: a1.phone, to: a1.phone, text: "What's your week like?", createdAtMs: clock.now() },
      { id: "m2", chatId: a2.phone, to: a2.phone, text: "Still good for coffee at 7pm?", createdAtMs: clock.now() + 1 },
      { id: "m3", chatId: a3.phone, to: a3.phone, text: "How did it go?", createdAtMs: clock.now() + 2 },
    ]);

    const driver = new FullAppActorDriver({
      clock,
      seed: 7,
      mockState,
      sendInbound: async () => 500,
      sendReceipt: async () => 200,
    });
    const st1 = driver.registerActor(a1, "friendship");
    const st2 = driver.registerActor(a2, "friendship");
    const st3 = driver.registerActor(a3, "career");
    driver.armStopOnNextMessage(a1.id);

    const summary = await driver.pollAndRespond();
    expect(summary.repliesSent).toBe(0);
    expect(summary.stopOptOuts).toBe(0);
    expect(st1.optedOut).toBe(false);
    expect(st2.checkedInCount).toBe(0);
    expect(st3.feedbackSentCount).toBe(0);

    const initSummary = await driver.sendActiveInitiatives({ maxPerApp: 2 });
    expect(initSummary.sent).toBe(0);
    expect(st3.careerProfileSent).toBe(false);
  });

  it("sanitizes maxReplies/maxPerApp limits and fills empty loveSeeks with default seek", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 1, 12, 0, 0));
    const actor = makeActor({ id: "love-1", phone: "+12125550155", gender: "woman", loveSeeks: [] });
    const mockState = makeMockState([
      { id: "m1", chatId: actor.phone, to: actor.phone, text: "What would you like more of in your life?", createdAtMs: clock.now() },
    ]);
    const sent: string[] = [];
    const driver = new FullAppActorDriver({
      clock,
      seed: 5,
      mockState,
      sendInbound: async (_phone, text) => {
        sent.push(text);
        return 200;
      },
      sendReceipt: async () => 200,
    });
    driver.registerActor(actor, "love");

    const zeroSummary = await driver.pollAndRespond({ maxReplies: 0 });
    expect(zeroSummary.repliesSent).toBe(0);
    expect(sent).toEqual([]);

    const initRes = await driver.sendActiveInitiatives({ maxPerApp: -1 });
    expect(initRes.sent).toBe(1);
    expect(sent[0]).toContain("looking for men");
  });
});
