import { describe, expect, it } from "vitest";
import { EngineRng } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { loveAssign } from "../src/packs/love/assign.ts";
import { loveOptions } from "../src/packs/love/options.ts";
import { lovePack } from "../src/packs/love/index.ts";
import type { Scored } from "../src/scoring.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 12, 12);

describe("loveAssign hardening", () => {
  it("drops non-finite scores, self/alias pairs, unknown members, and prototype debt keys safely", () => {
    const input = {
      ...emptyInput(NOW),
      members: [
        baseMember("a", { homeCity: "nyc", age: 28 }),
        baseMember("b", { homeCity: "nyc", age: 29 }),
      ],
      idAliases: { "a-alias": "a" },
    };
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, lovePack);
    const opts = loveOptions();
    const makeScored = (key: string, participants: [string, string], score: number): Scored => ({
      eligible: true,
      score,
      c: {
        key,
        participants,
        city: "nyc",
        exploration: false,
        benefit: { [participants[0]]: score, [participants[1]]: score },
      },
    } as unknown as Scored);

    const res = loveAssign(
      opts,
      w,
      [
        makeScored("nan-pair", ["a", "b"], Number.NaN),
        makeScored("self-alias", ["a", "a-alias"], 0.9),
        makeScored("ghost-pair", ["constructor", "missing"], 0.9),
      ],
      { rng: new EngineRng(1), debt: {} },
    );

    expect(res.selected).toEqual([]);
    expect(res.budgetSkips).toBe(0);
  });
});
