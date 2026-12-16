import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { worldStatusBeliefs } from "../src/status.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("worldStatusBeliefs non-finite cohort values", () => {
  test("a NaN reliability value does not wipe the warmth dimension cohort-wide", () => {
    const input = emptyInput();
    for (let i = 0; i < 24; i++) input.members.push(baseMember(`m${i}`));
    input.reliability = {
      m0: { noShows: NaN, completedSinceLastNoShow: 0 },
      m1: { noShows: 0, completedSinceLastNoShow: 10 },
    } as typeof input.reliability;
    const beliefs = worldStatusBeliefs(new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack));
    expect(Number.isFinite(beliefs.get("m0")!.mu[4])).toBe(true);
    expect(beliefs.get("m1")!.mu[4]).toBeGreaterThan(beliefs.get("m2")!.mu[4]);
  });
  test("a NaN acceptance prior yields finite selectivity alphas", () => {
    const input = emptyInput();
    for (let i = 0; i < 24; i++) input.members.push(baseMember(`m${i}`));
    const cfg = resolveConfig({ seed: 1, acceptance: { prior: NaN, strength: 2 } });
    const beliefs = worldStatusBeliefs(new World(input, cfg, localEmbed, networkPack));
    for (const b of beliefs.values()) expect(Number.isFinite(b.selectivityAlpha)).toBe(true);
  });
});
