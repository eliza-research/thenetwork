import { describe, expect, test } from "vitest";
import { detectSybilCluster, type SybilClaimNode } from "../src/antifraud.ts";

type Spec = { person: string; count: number; paid?: boolean; organic?: boolean };

let seq = 0;
function ring(specs: Spec[]): SybilClaimNode[] {
  const persons = specs.map((s) => s.person);
  const nodes: SybilClaimNode[] = [];
  for (const spec of specs) {
    for (let i = 0; i < spec.count; i++) {
      seq += 1;
      nodes.push({
        id: `claim-${seq}`,
        personKey: spec.person,
        matchedPersonKeys: persons.filter((p) => p !== spec.person),
        subnetPrefix: `10.${seq}.0`,
        deviceHash: `device-${seq}`,
        asn: `AS${1000 + seq}`,
        payoutId: `payout-${seq}`,
        mediaHash: `media-${seq}`,
        bilateralInteraction: spec.organic === true,
        paidReferred: spec.paid === true,
        organicAnchorVerified: spec.organic === true,
        verifiedIrlAnchor: spec.organic === true,
        createdAtMs: Date.UTC(2026, 0, 1) + seq * 86_400_000,
      });
    }
  }
  return nodes;
}

describe("sybil person shares", () => {
  test("one unpaid person filing many claims does not dilute the paid share", () => {
    const nodes = ring([
      { person: "paid-a", count: 1, paid: true },
      { person: "paid-b", count: 1, paid: true },
      { person: "paid-c", count: 1, paid: true },
      { person: "unpaid", count: 10 },
    ]);
    const result = detectSybilCluster(nodes);
    expect(result.quarantinedClaimIds.length).toBeGreaterThan(0);
    expect(result.cluster?.reasons).toContain("sybil_cluster_paid_ring_low_organic_conductance");
  });

  test("one paid person filing many claims does not inflate the paid share", () => {
    const nodes = ring([
      { person: "paid", count: 10, paid: true },
      { person: "plain-a", count: 1 },
      { person: "plain-b", count: 1 },
      { person: "plain-c", count: 1 },
    ]);
    const result = detectSybilCluster(nodes);
    expect(result.quarantinedClaimIds).toEqual([]);
  });

  test("organic anchors count as persons, not as their claim volume", () => {
    const nodes = ring([
      { person: "paid-a", count: 10, paid: true },
      { person: "paid-b", count: 10, paid: true },
      { person: "paid-c", count: 10, paid: true },
      { person: "anchor-a", count: 1, paid: true, organic: true },
      { person: "anchor-b", count: 1, paid: true, organic: true },
    ]);
    const result = detectSybilCluster(nodes);
    expect(result.quarantinedClaimIds).toEqual([]);
  });
});
