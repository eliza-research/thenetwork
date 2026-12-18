import { describe, expect, test } from "vitest";
import { ARMS } from "../src/apps/career/arms.ts";
import { keywordMatcher } from "../src/apps/career/baselines.ts";
import { historicalGates, officialGates } from "../src/apps/career/gates.ts";
import { careerMetrics } from "../src/apps/career/metrics.ts";
import { runCareerWorld } from "../src/apps/career/world.ts";

const idleMatcher = { name: "idle", blindReview: true, propose: () => [] };
const worldOpts = { seed: 13, perCity: 100, jobsPerCity: 20, weeks: 8 };

describe("Career interviews-per-hire gates without observed hires", () => {
  test("zero-hire pack fails official and historical interviews-per-hire gates against a hiring baseline", async () => {
    const idlePack = careerMetrics(await runCareerWorld({ ...worldOpts, matcher: idleMatcher }));
    const keyword = careerMetrics(await runCareerWorld({ ...worldOpts, matcher: keywordMatcher }));
    const hiredPack = careerMetrics(await runCareerWorld({ ...worldOpts, matcher: ARMS["pack"]!.matcher }));

    expect(idlePack.hires).toBe(0);
    expect(idlePack.interviewsPerHire).toBe(0);
    expect(keyword.hires).toBeGreaterThan(0);
    expect(keyword.interviewsPerHire).toBeGreaterThan(0);
    expect(hiredPack.hires).toBeGreaterThan(0);

    const idleOfficial = officialGates([idlePack], [keyword]).find((g) => g.id === "interviews_per_hire");
    const idleHistorical = historicalGates([idlePack], [keyword]).find((g) => g.id === "h_ivph");
    expect(idleOfficial?.pass).toBe(false);
    expect(idleOfficial?.value).toBe("NaNx");
    expect(idleHistorical?.pass).toBe(false);
    expect(idleHistorical?.value).toBe("NaN");

    const mixedOfficial = officialGates([idlePack, hiredPack], [keyword, keyword]).find((g) => g.id === "interviews_per_hire");
    const mixedHistorical = historicalGates([idlePack, hiredPack], [keyword, keyword]).find((g) => g.id === "h_ivph");
    expect(mixedOfficial?.pass).toBe(false);
    expect(mixedHistorical?.pass).toBe(false);

    const noBaselineOfficial = officialGates([hiredPack], [idlePack]).find((g) => g.id === "interviews_per_hire");
    expect(noBaselineOfficial?.pass).toBe(false);
    expect(noBaselineOfficial?.value).toBe("NaNx");

    const hiredOfficial = officialGates([hiredPack], [keyword]).find((g) => g.id === "interviews_per_hire");
    const hiredHistorical = historicalGates([hiredPack], [keyword]).find((g) => g.id === "h_ivph");
    const expectedRatio = hiredPack.interviewsPerHire / keyword.interviewsPerHire;
    expect(hiredOfficial?.value).toBe(`${expectedRatio.toFixed(2)}x`);
    expect(hiredOfficial?.pass).toBe(expectedRatio <= 0.75);
    expect(hiredHistorical?.value).toBe(hiredPack.interviewsPerHire.toFixed(1));
    expect(hiredHistorical?.pass).toBe(hiredPack.interviewsPerHire <= 12);
  });
}, 30_000);
