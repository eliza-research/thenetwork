import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { worldStatusBeliefs } from "../src/status.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("worldStatusBeliefs duplicate records", () => {
  test("the same feedback and interaction ids repeated count once each", () => {
    const input = emptyInput();
    for (let i = 0; i < 24; i++) input.members.push(baseMember(`m${i}`));
    const fb = { id: "fb-1", from: "m1", about: "m0", at: input.now - 1000, sentiment: "positive" as const, wouldMeetAgain: true };
    const ix = {
      id: "ix-1", kind: "intro", category: "social", participants: ["m0", "m1"],
      at: input.now - 2000, outcome: "completed", acceptedBy: ["m0", "m1"],
    };
    input.feedback = [fb, { ...fb }, { ...fb }] as typeof input.feedback;
    input.interactions = [ix, { ...ix }] as typeof input.interactions;
    const beliefs = worldStatusBeliefs(new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack));
    // m0: one interaction observation + one feedback observation, not 2 + 3.
    expect(beliefs.get("m0")!.observations).toBe(2);
    expect(beliefs.get("m1")!.observations).toBe(1);
  });
});
