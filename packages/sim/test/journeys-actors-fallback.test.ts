import { describe, expect, it } from "vitest";
import type { LLM } from "@thenetwork/core";
import { createJourneyActor, deterministicUtterance } from "../src/journeys/actors.ts";
import type { JourneyPersona } from "../src/journeys/cast.ts";

const basePersona: JourneyPersona = {
  id: "p-1",
  firstName: "Maya",
  lastName: "Lin",
  age: 29,
  dob: "1997-04-12",
  ageBucket: "25-39",
  city: "nyc",
  neighborhood: "West Village",
  walkOfLife: "designer",
  speakingStyle: "emotional_oversharer",
  channels: ["imessage_direct", "mcp_personal_agent"],
  preferredApp: "friendship",
  gender: "woman",
  seeks: ["woman", "man"],
  scheduleProfile: "weekday_evenings",
  maxBudgetTier: 2,
  redLines: [],
  interests: [],
  canary: "CANARY-1",
  privateDisclosure: "",
  expectedOutcome: "adult_normal",
  phoneE164: "+12125550101",
};

describe("journey actors sanitization and fallback accounting", () => {
  it("falls back with usedLiveLlm=false when live LLM returns blank or whitespace-quoted text", async () => {
    const seenPrompts: string[] = [];
    const mockLlm: LLM = {
      async chat(messages) {
        seenPrompts.push(messages.map(m => m.content).join("\n"));
        return '  "   "  ';
      },
    };
    const actor = createJourneyActor({ mode: "live", llm: mockLlm });
    const result = await actor.say({
      persona: basePersona,
      channel: "imessage_direct",
      kind: "probe_accept",
      slotHint: "Thursday 7pm",
    });

    expect(result.usedLiveLlm).toBe(false);
    expect(result.text).toBe(deterministicUtterance({
      persona: basePersona,
      channel: "imessage_direct",
      kind: "probe_accept",
    }));
    expect(seenPrompts[0]).toContain("Slot hint: Thursday 7pm");
  });

  it("strips surrounding quotes and reports usedLiveLlm=true for non-empty live replies", async () => {
    const mockLlm: LLM = {
      async chat() {
        return '  "Count me in for Thursday!"  ';
      },
    };
    const actor = createJourneyActor({ mode: "live", llm: mockLlm });
    const result = await actor.say({
      persona: basePersona,
      channel: "imessage_direct",
      kind: "probe_accept",
    });

    expect(result.usedLiveLlm).toBe(true);
    expect(result.text).toBe("Count me in for Thursday!");
  });

  it("avoids dangling punctuation and blank disclosures in deterministicUtterance", () => {
    const mcp = deterministicUtterance({
      persona: basePersona,
      channel: "mcp_personal_agent",
      kind: "mcp_user_message",
    });
    expect(mcp).toBe("Please save my profile: I live in West Village, love local meetups.");
    expect(mcp).not.toContain(", .");
    expect(mcp).not.toContain("Also privately");

    const intro = deterministicUtterance({
      persona: basePersona,
      channel: "imessage_direct",
      kind: "onboard_intro",
    });
    expect(intro).toBe("Hi I'm Maya in West Village!");
  });
});
