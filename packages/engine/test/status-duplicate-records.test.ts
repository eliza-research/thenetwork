import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { worldStatusBeliefs } from "../src/status.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import type { FeedbackRecord, InteractionRecord } from "../src/types.ts";
import { World } from "../src/world.ts";

describe("worldStatusBeliefs duplicate records", () => {
  test("replayed feedback and interactions each count once even with a later self or future record", () => {
    const input = emptyInput();
    for (let i = 0; i < 24; i++) input.members.push(baseMember(`m${i}`));
    const fb: FeedbackRecord = { id: "fb-1", from: "m1", about: "m0", at: input.now - 1000, sentiment: "positive", wouldMeetAgain: true };
    const ix: InteractionRecord = {
      id: "ix-1", kind: "intro", category: "social", participants: ["m0", "m1"],
      at: input.now - 2000, outcome: "completed", acceptedBy: ["m0", "m1"],
    };
    input.feedback = [fb];
    input.interactions = [ix];
    const observe = () => worldStatusBeliefs(new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack));
    const once = observe();
    input.feedback = [fb, { ...fb }, { ...fb, from: "m0" }, { ...fb, at: input.now + 1 }];
    input.interactions = [ix, { ...ix }, { ...ix, participants: ["m0", "m0"] }, { ...ix, at: input.now + 1 }];
    const replay = observe();
    expect(replay.get("m0")?.observations).toBe(2);
    expect(replay.get("m1")?.observations).toBe(1);
    expect(replay).toEqual(once);
  });
});
