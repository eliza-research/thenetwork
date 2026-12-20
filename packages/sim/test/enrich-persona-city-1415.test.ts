import { describe, expect, test } from "vitest";
import { enrichPersona } from "../src/llmGenerator.ts";
import type { Persona } from "../src/persona.ts";

const personaIn = (homeCity: Persona["homeCity"]) => ({
  homeCity,
  name: "Sam Example",
  gender: "woman",
  archetype: "newcomer",
  routine: { homeArea: "Logan Square" },
  public: {
    claimedAge: 31,
    statedInterests: [],
    statedSkills: [],
    statedIntents: [],
    bio: "template bio",
    voiceSample: "template voice",
  },
  hidden: { style: "terse", verbosity: 0.5 },
}) as unknown as Persona;

describe("enrichPersona city", () => {
  test("the prompt names the persona's own city", async () => {
    const prompts: string[] = [];
    const llm = {
      chat: async (messages: { role: string; content: string }[]) => {
        prompts.push(messages.map(m => m.content).join("\n"));
        return JSON.stringify({ bio: "A bio.", voiceSample: "hi" });
      },
    };
    await enrichPersona(personaIn("chicago"), llm as never);
    await enrichPersona(personaIn("miami"), llm as never);
    await enrichPersona(personaIn("sf"), llm as never);
    expect(prompts[0]).toContain("City: Chicago");
    expect(prompts[0]).not.toContain("City: New York City");
    expect(prompts[1]).toContain("City: Miami");
    expect(prompts[2]).toContain("City: San Francisco");
  });
});
