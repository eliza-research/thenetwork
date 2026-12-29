import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { humanVectorOf } from "../src/humanVector.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

function vectorWith(mutate: (input: ReturnType<typeof emptyInput>) => void) {
  const input = emptyInput();
  input.members.push(baseMember("m0", { age: 30 }), baseMember("m1", { age: 31 }));
  mutate(input);
  const world = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
  return humanVectorOf(world, "m0")!;
}

describe("humanVector self feedback", () => {
  test("positive feedback about oneself does not lift the reciprocal approval rate", () => {
    const baseline = vectorWith(() => {});
    const selfPraised = vectorWith(input => {
      input.feedback = [{ id: "fb-self", from: "m0", about: "m0", at: input.now - 1000, sentiment: "positive", wouldMeetAgain: true }] as typeof input.feedback;
    });
    expect(selfPraised.behavioral.reciprocalApprovalRate).toBeCloseTo(baseline.behavioral.reciprocalApprovalRate, 10);
    expect(selfPraised.behavioral.discretionVouchScore).toBeCloseTo(baseline.behavioral.discretionVouchScore, 10);
  });

  test("feedback from another member still counts", () => {
    const baseline = vectorWith(() => {});
    const praised = vectorWith(input => {
      input.feedback = [{ id: "fb-1", from: "m1", about: "m0", at: input.now - 1000, sentiment: "positive", wouldMeetAgain: true }] as typeof input.feedback;
    });
    expect(praised.behavioral.reciprocalApprovalRate).toBeGreaterThan(baseline.behavioral.reciprocalApprovalRate);
  });
});
