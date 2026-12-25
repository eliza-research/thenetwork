import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { CAREER_GENERATORS } from "../src/packs/career/generators.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import { careerTestWorld } from "../src/packs/career/testkit.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 9, 12, 12);

describe("career generators hardening", () => {
  test("freezes exported CAREER_GENERATORS array and Hire search specs", () => {
    expect(Object.isFrozen(CAREER_GENERATORS)).toBe(true);
    expect(Object.isFrozen(CAREER_GENERATORS[0])).toBe(true);
    expect(Object.isFrozen(CAREER_GENERATORS[1])).toBe(true);
  });

  test("skips self-pairs and non-finite search scores in Hire generators", () => {
    const input = careerTestWorld({ seed: 1, jobs: 2, candidates: 4, now: NOW });
    const w = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);
    const seeker = w.match.profiles.find(p => p.lane === "Hire" && p.side === "Seeking")!;
    const offering = w.match.profiles.find(p => p.lane === "Hire" && p.side === "Offering")!;

    const fakeW = Object.create(w);
    Object.defineProperty(fakeW, "match", {
      value: {
        profiles: [seeker],
        candidates: () => ({
          kept: [
            { profile: seeker, value: 0.9 },
            { profile: offering, value: Number.NaN },
            { profile: offering, value: Number.POSITIVE_INFINITY },
            { profile: offering, value: 0.8 },
          ],
          dropped: [],
        }),
      },
    });
    const gen = CAREER_GENERATORS.find(g => g.name === "candidate_to_jobs")!;
    const out = gen.run({ w: fakeW, exclusions: new Map(), counts: new Map() } as any);
    expect(out.length).toBe(1);
    expect(new Set(out[0]!.participants).size).toBe(2);
    expect(out[0]!.generator).toBe("candidate_to_jobs");
  });
});
