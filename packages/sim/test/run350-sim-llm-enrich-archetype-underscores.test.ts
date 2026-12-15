import { describe, expect, test } from "vitest";
import { enrichPersona } from "../src/llmGenerator.ts";

describe("sim-llm-enrich-archetype-underscores", () => {
  test("sim-llm-enrich-archetype-underscores", async () => {
    { const prompts: string[] = []; const llm = { chat: async (messages: { content: string }[]) => { prompts.push(messages.map(m => m.content).join("\n")); return JSON.stringify({ bio: "new bio", voiceSample: "hi", occupation: "dev" }); } }; await enrichPersona({ id: "m1", name: "Maya", gender: "woman", archetype: "new_in_town_again", homeCity: "nyc", routine: { homeArea: "Astoria" }, relationships: [], joinDay: 0, hidden: { style: "terse", verbosity: 0.5 }, public: { claimedAge: 30, statedInterests: [], statedSkills: [], statedIntents: [], bio: "original bio", voiceSample: "original voice" } } as never, llm as never); expect(prompts[0]).toContain("new in town again"); expect(prompts[0]).not.toContain("in_town"); }
    { const llm = { chat: async () => JSON.stringify({ bio: "new bio", voiceSample: "hi", occupation: "dev" }) }; const out = await enrichPersona({ ...{ id: "m1", name: "Maya", gender: "woman", archetype: "new_in_town_again", homeCity: "nyc", routine: { homeArea: "Astoria" }, relationships: [], joinDay: 0, hidden: { style: "terse", verbosity: 0.5 }, public: { claimedAge: 30, statedInterests: [], statedSkills: [], statedIntents: [], bio: "original bio", voiceSample: "original voice" } }, archetype: "settled" } as never, llm as never); expect(out.public.bio).toBe("new bio"); }
  });
});
