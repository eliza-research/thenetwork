import { describe, expect, test } from "vitest";
import { detectSybilCluster, type SybilClaimNode } from "../src/antifraud.ts";

// detectSybilCluster trims keys when bucketing claims for linking
// (mediaHash, payoutAccountRef, personKey, ...), so a padded duplicate
// still links two claims into one component. The reason counters must
// trim the same way, or the linked component produces no reason and
// escapes quarantine.
describe("sybil cluster trimmed keys", () => {
  const claim = (
    id: string,
    personKey: string,
    extra: Partial<SybilClaimNode> = {},
  ): SybilClaimNode => ({
    id,
    personKey,
    workerId: null,
    mediaHash: null,
    paidReferred: false,
    ...extra,
  });

  test("a padded duplicate media hash still quarantines", () => {
    const result = detectSybilCluster([
      claim("c1", "p1", { mediaHash: "abc123" }),
      claim("c2", "p2", { mediaHash: " abc123 " }),
    ]);
    expect(result.quarantinedClaimIds).toEqual(["c1", "c2"]);
    expect(result.clusters[0]?.reasons.join(" ")).toContain(
      "duplicate_media_hash_collisions",
    );
  });

  test("a padded shared payout ref across workers still quarantines", () => {
    const result = detectSybilCluster([
      claim("c1", "p1", { workerId: "w1", payoutAccountRef: "acct-1" }),
      claim("c2", "p2", { workerId: "w2", payoutAccountRef: " acct-1" }),
    ]);
    expect(result.quarantinedClaimIds).toEqual(["c1", "c2"]);
    expect(result.clusters[0]?.reasons).toContain(
      "multiple_workers_sharing_payout_account",
    );
  });

  test("padded matchedPersonKeys still link a paid ring", () => {
    const result = detectSybilCluster([
      claim("c1", "p1", { paidReferred: true, matchedPersonKeys: [" p2 "] }),
      claim("c2", "p2", { paidReferred: true, matchedPersonKeys: ["p3 "] }),
      claim("c3", "p3", { paidReferred: true }),
    ]);
    expect(result.quarantinedClaimIds).toEqual(["c1", "c2", "c3"]);
  });

  test("distinct media hashes stay clean", () => {
    const result = detectSybilCluster([
      claim("c1", "p1", { mediaHash: "abc123" }),
      claim("c2", "p2", { mediaHash: "def456" }),
    ]);
    expect(result.quarantinedClaimIds).toEqual([]);
  });

  test("the same worker with a padded id is not two workers", () => {
    const result = detectSybilCluster([
      claim("c1", "p1", { workerId: " w1", payoutAccountRef: "acct-1" }),
      claim("c2", "p2", { workerId: "w1", payoutAccountRef: "acct-1" }),
    ]);
    expect(result.quarantinedClaimIds).toEqual([]);
  });
});
