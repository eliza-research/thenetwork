import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { worldStatusBeliefs } from "../src/status.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

function beliefsWith(mutate: (input: ReturnType<typeof emptyInput>) => void) {
  const input = emptyInput();
  for (let i = 0; i < 24; i++) input.members.push(baseMember(`m${i}`));
  mutate(input);
  return worldStatusBeliefs(new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack));
}

describe("worldStatusBeliefs self signals", () => {
  test("positive feedback about oneself is not an observation and does not lift warmth", () => {
    const beliefs = beliefsWith((input) => {
      input.feedback = [{ id: "fb-self", from: "m0", about: "m0", at: input.now - 1000, sentiment: "positive", wouldMeetAgain: true }] as typeof input.feedback;
    });
    expect(beliefs.get("m0")!.observations).toBe(0);
    expect(beliefs.get("m0")!.mu[4]).toBeCloseTo(beliefs.get("m1")!.mu[4], 10);
  });
  test("a self-interaction both sides accepted is not an observation", () => {
    const beliefs = beliefsWith((input) => {
      input.interactions = [{
        id: "ix-self", kind: "intro", category: "social", participants: ["m0", "m0"],
        at: input.now - 1000, outcome: "completed", acceptedBy: ["m0"],
      }] as typeof input.interactions;
    });
    expect(beliefs.get("m0")!.observations).toBe(0);
  });
  test("feedback from another member still counts", () => {
    const beliefs = beliefsWith((input) => {
      input.feedback = [{ id: "fb-1", from: "m1", about: "m0", at: input.now - 1000, sentiment: "positive", wouldMeetAgain: true }] as typeof input.feedback;
    });
    expect(beliefs.get("m0")!.observations).toBe(1);
  });
});
