import { describe, expect, test } from "vitest";
import { enrichPersona } from "../src/llmGenerator.ts";

describe("sim-llm-enrich-city-label", () => {
  test("sim-llm-enrich-city-label", async () => {
    { let prompt = ""; const llm = { chat: async (messages: { content: string }[]) => { prompt = messages.map(m => m.content).join("\n"); return JSON.stringify({ bio: "A bio.", voiceSample: "hi", occupation: "teacher" }); } }; const persona = { homeCity: "chicago", name: "Maya", gender: "woman", archetype: "new_in_town", hidden: { style: "terse", verbosity: 0.5 }, public: { claimedAge: 30, statedInterests: [], statedSkills: [], statedIntents: [], bio: "old", voiceSample: "old" }, routine: { homeArea: "Logan Square" } } as never; await enrichPersona(persona, llm as never); expect(prompt).toContain("City: Chicago"); }
    { let prompt = ""; const llm = { chat: async (messages: { content: string }[]) => { prompt = messages.map(m => m.content).join("\n"); return JSON.stringify({ bio: "A bio.", voiceSample: "hi", occupation: "teacher" }); } }; const persona = { homeCity: "sf", name: "Maya", gender: "woman", archetype: "new_in_town", hidden: { style: "terse", verbosity: 0.5 }, public: { claimedAge: 30, statedInterests: [], statedSkills: [], statedIntents: [], bio: "old", voiceSample: "old" }, routine: { homeArea: "Mission" } } as never; await enrichPersona(persona, llm as never); expect(prompt).toContain("City: San Francisco"); }
  });
  test("run350 follow-up", async () => {
    for (const [code, name] of [["nyc", "New York City"], ["la", "Los Angeles"], ["miami", "Miami"], ["SF", "San Francisco"], ["atx", "their home city"]] as const) {
      let prompt = "";
      const llm = { chat: async (messages: { content: string }[]) => { prompt = messages.map(m => m.content).join("\n"); return JSON.stringify({ bio: "A bio.", voiceSample: "hi", occupation: "teacher" }); } };
      const persona = { homeCity: code, name: "Maya", gender: "woman", archetype: "new_in_town", hidden: { style: "terse", verbosity: 0.5 }, public: { claimedAge: 30, statedInterests: [], statedSkills: [], statedIntents: [], bio: "old", voiceSample: "old" }, routine: { homeArea: "Downtown" } } as never;
      await enrichPersona(persona, llm as never);
      expect(prompt).toContain(`City: ${name}`);
    }
  });
});

