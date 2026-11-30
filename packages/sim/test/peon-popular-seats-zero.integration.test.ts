import { describe, expect, test } from "vitest";
import { ARMS } from "../src/apps/peon/arms.ts";
import { trackedGates } from "../src/apps/peon/gates.ts";
import { peonMetrics } from "../src/apps/peon/metrics.ts";
import { runPeonWorld } from "../src/apps/peon/world.ts";

const idleMatcher = { name: "idle", blindReview: true, propose: () => [] };
const worldOpts = { seed: 13, perCity: 100, jobsPerCity: 20, weeks: 8 };
const passingOpts = { seed: 3, perCity: 100, jobsPerCity: 20, weeks: 4 };

const popularSeatsGate = (packs: Parameters<typeof trackedGates>[0]) =>
  trackedGates(packs).find((g) => g.id === "popular_seats");

describe("Peon popular-seats gate without observed proposals", () => {
  test("fails on empty, idle, mixed, and zero-proposal packs, and passes on a real passing pack", async () => {
    const idlePack = peonMetrics(await runPeonWorld({ ...worldOpts, matcher: idleMatcher }));
    const passingPack = peonMetrics(await runPeonWorld({ ...passingOpts, matcher: ARMS["pack"]!.matcher }));

    expect(idlePack.market.candidateProposals.reduce((s, c, k) => s + k * c, 0)).toBe(0);
    expect(idlePack.market.seatsUnserved).toBe(idlePack.market.seatWeeks);
    expect(idlePack.market.popularProposalShare).toBe(0);
    expect(idlePack.market.popularRoomShare).toBe(0);

    const idleGate = popularSeatsGate([idlePack]);
    expect(idleGate?.value).toContain("0.0%");
    expect(idleGate?.pass).toBe(false);

    expect(popularSeatsGate([])?.pass).toBe(false);

    expect(passingPack.market.seatWeeks).toBeGreaterThan(passingPack.market.seatsUnserved);
    expect(passingPack.market.popularRoomShare).toBeGreaterThan(0);
    expect(passingPack.market.popularProposalShare).toBeLessThanOrEqual(2 * passingPack.market.popularRoomShare);
    expect(popularSeatsGate([passingPack])?.pass).toBe(true);

    expect(popularSeatsGate([idlePack, passingPack])?.pass).toBe(false);

    const zeroProposalWithRoom = {
      ...passingPack,
      market: {
        ...passingPack.market,
        seatsUnserved: passingPack.market.seatWeeks,
        popularProposalShare: 0,
      },
    };
    expect(popularSeatsGate([zeroProposalWithRoom])?.pass).toBe(false);
  });
}, 30_000);
