import { describe, expect, test } from "vitest";
import { ParaphraseAgent } from "../harness/paraphrase.ts";

describe("ParaphraseAgent join message", () => {
  test("the first message is paraphrased like replies and initiatives", async () => {
    const inner = { mode: "policy", joinMessage: async () => "Yes, I'd like that!" } as never;
    const agent = new ParaphraseAgent(inner);
    const text = await agent.joinMessage({ persona: { id: "p1" } } as never);
    expect(text).not.toBe("Yes, I'd like that!");
    expect(["ok sure", "sounds fun, I'm down", "yeah let's do it", "sure thing", "I'm game"]).toContain(text);
  });
});
