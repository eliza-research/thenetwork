import { describe, expect, test } from "vitest";
import { ARMS } from "../src/apps/peon/arms.ts";
import { trackedGates } from "../src/apps/peon/gates.ts";
import { peonMetrics } from "../src/apps/peon/metrics.ts";
import { runPeonWorld } from "../src/apps/peon/world.ts";

const idleMatcher = { name: "idle", blindReview: true, propose: () => [] };
const worldOpts = { seed: 13, perCity: 100, jobsPerCity: 20, weeks: 8 };

describe("Peon popular-seats gate without observed proposals", () => {
  test("zero-proposal pack fails the popular-seats gate and the pack verdict is unchanged", async () => {
    const idlePack = peonMetrics(await runPeonWorld({ ...worldOpts, matcher: idleMatcher }));
    const hiredPack = peonMetrics(await runPeonWorld({ ...worldOpts, matcher: ARMS["pack"]!.matcher }));

    expect(idlePack.market.candidateProposals.reduce((s, c, k) => s + k * c, 0)).toBe(0);
    expect(idlePack.market.popularProposalShare).toBe(0);
    expect(idlePack.market.popularRoomShare).toBe(0);

    const idleGate = trackedGates([idlePack]).find((g) => g.id === "popular_seats");
    expect(idleGate?.value).toContain("0.0%");
    expect(idleGate?.pass).toBe(false);

    const hiredGate = trackedGates([hiredPack]).find((g) => g.id === "popular_seats");
    expect(hiredGate?.pass).toBe(
      hiredPack.market.popularProposalShare <= 2 * hiredPack.market.popularRoomShare,
    );
  });
}, 30_000);
