import { describe, expect, it, vi } from "vitest";

vi.mock("../src/apps/friendship/baselines.ts", () => ({
  BASELINES: {
    random: { name: "random", propose: async () => [] },
    greedy: { name: "greedy", propose: async () => [] },
    oracle: { name: "oracle", propose: async () => [] },
  },
}));
vi.mock("../src/apps/friendship/packMatcher.ts", () => ({
  friendshipPackMatcher: (options: Record<string, unknown> = {}) => ({
    name: (options.name as string | undefined) ?? "friendship-pack",
    options,
    propose: async () => [],
  }),
  friendshipTeenMatcher: (base: { name: string; propose: unknown }) => ({ name: `${base.name}+teen`, propose: base.propose }),
}));

import { friendshipArms } from "../src/apps/friendship/arms.ts";

type Captured = { name: string; options: { name?: string; policy?: Record<string, unknown>; pcfg?: Record<string, unknown> } };

describe("friendshipArms pack override", () => {
  it("carries the override knobs into each ablation, with the ablated knob winning", () => {
    const arms = friendshipArms({ policy: { crews: true, partnerIntros: 9 }, pcfg: { weeklyCap: 3 } });
    const noCrews = arms["pack-no-crews"] as unknown as Captured;
    expect(noCrews.options.name).toBe("pack-no-crews");
    expect(noCrews.options.policy).toEqual({ crews: false, partnerIntros: 9 });
    expect(noCrews.options.pcfg).toEqual({ weeklyCap: 3 });
    const noPartner = arms["pack-no-partner"] as unknown as Captured;
    expect(noPartner.options.policy).toEqual({ crews: true, partnerIntros: 0 });
  });

  it("keeps the default ablations unchanged without an override", () => {
    const arms = friendshipArms();
    const noCrews = arms["pack-no-crews"] as unknown as Captured;
    expect(noCrews.options.policy).toEqual({ crews: false });
    expect(noCrews.options.pcfg).toBeUndefined();
  });
});
