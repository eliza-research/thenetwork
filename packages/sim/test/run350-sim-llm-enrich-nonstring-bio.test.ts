import { describe, expect, test } from "vitest";
import { enrichPersona } from "../src/llmGenerator.ts";

describe("sim-llm-enrich-nonstring-bio", () => {
  test("sim-llm-enrich-nonstring-bio", async () => {
    { const llm = { chat: async () => JSON.stringify({ bio: 123, voiceSample: { text: "hi" }, occupation: "dev" }) }; const out = await enrichPersona({ id: "m1", name: "Maya", gender: "woman", archetype: "new_in_town_again", homeCity: "nyc", routine: { homeArea: "Astoria" }, relationships: [], joinDay: 0, hidden: { style: "terse", verbosity: 0.5 }, public: { claimedAge: 30, statedInterests: [], statedSkills: [], statedIntents: [], bio: "original bio", voiceSample: "original voice" } } as never, llm as never); expect(out.public.bio).toBe("original bio"); expect(out.public.voiceSample).toBe("original voice"); }
    { const llm = { chat: async () => JSON.stringify({ bio: " new bio ", voiceSample: " hi ", occupation: "dev" }) }; const out = await enrichPersona({ id: "m1", name: "Maya", gender: "woman", archetype: "new_in_town_again", homeCity: "nyc", routine: { homeArea: "Astoria" }, relationships: [], joinDay: 0, hidden: { style: "terse", verbosity: 0.5 }, public: { claimedAge: 30, statedInterests: [], statedSkills: [], statedIntents: [], bio: "original bio", voiceSample: "original voice" } } as never, llm as never); expect(out.public.bio).toBe("new bio"); expect(out.public.voiceSample).toBe("hi"); }
  });
});
