import { DAY, type Facet } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { localEmbed } from "../src/embed.ts";
import { appearanceFacet } from "../src/packs/love/appearance.ts";
import { lovePack, LOVE_ENGINE_DEFAULTS } from "../src/packs/love/index.ts";
import { loveOptions } from "../src/packs/love/options.ts";
import { LoveStandings } from "../src/packs/love/standing.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { InteractionRecord } from "../src/types.ts";
import { World } from "../src/world.ts";

describe("LoveStandings outcome window", () => {
  test("undated and self-pair records do not count as dated outcomes", () => {
    const input = emptyInput();
    const daters = [
      ...Array.from({ length: 24 }, (_, i) => ({ id: `w${String(i).padStart(2, "0")}`, is: "woman" as const, overall: -1.2 + 0.1 * i })),
      ...Array.from({ length: 24 }, (_, i) => ({ id: `m${String(i).padStart(2, "0")}`, is: "man" as const, overall: -1.2 + 0.1 * i })),
    ];
    for (const d of daters) {
      input.members.push(baseMember(d.id, { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
      input.facets.push(facet(d.id, 0, "preference", "Private dating preferences", [
        `romance:is:${d.is}`, `romance:seeks:${d.is === "woman" ? "man" : "woman"}`, "romance:age:18-65", "love:zip:11222", "love:max_miles:10",
      ], "agent_private"));
      input.facets.push(appearanceFacet(d.id, { age: 30, ageVerified: true },
        { face: 0, body: 0, overall: d.overall, confidence: 0.8, photos: 3, spread: 0.02, model: "test" }, input.now - DAY) satisfies Facet);
    }
    const rec = (id: string, participants: [string, string], at: number): InteractionRecord =>
      ({ id, kind: "intro", category: "romance", participants, at, outcome: "completed" });
    input.interactions = [
      rec("dated", ["w00", "m00"], input.now - DAY),
      rec("undated", ["w01", "m01"], Number.NaN),
      rec("infinite", ["w02", "m02"], Number.POSITIVE_INFINITY),
      rec("self", ["w03", "w03"], input.now - DAY),
    ];
    const w = new World(input, LOVE_ENGINE_DEFAULTS, localEmbed, lovePack);
    const validity = new LoveStandings(w, loveOptions()).validity;
    expect(validity.positives).toBe(1);
    expect(validity.negatives).toBe(0);
  });
});
