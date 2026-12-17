import { describe, expect, test } from "vitest";
import { cofounderFactsOf } from "../src/packs/network/cofounderFacts.ts";
import type { World } from "../src/world.ts";

const worldOf = (tags: string[]): World => ({
  get: () => ({
    match: [{ kind: "preference", scope: "matchable", provenance: "said", confirmedByMember: true, app: "ntwrk", tags }],
    m: { homeCity: "nyc" },
  }),
  input: { entityTags: { a: [] } },
}) as unknown as World;

describe("cofounderFactsOf inherited tag values", () => {
  test("a role, stage or risk named like an Object.prototype member reads as unstated", () => {
    const facts = cofounderFactsOf(worldOf([
      "cofounder:role:__proto__",
      "cofounder:commitment:constructor",
      "cofounder:idea:toString",
      "cofounder:stage:hasOwnProperty",
      "cofounder:risk:valueOf",
    ]), "a", "ntwrk");
    expect(facts.role).toBe("RoleUnstated");
    expect(facts.commitment).toBe("CommitmentUnstated");
    expect(facts.idea).toBe("IdeaUnstated");
    expect(facts.stage).toBe("StageUnstated");
    expect(facts.risk).toBe("RiskUnstated");
  });

  test("stated values still read through", () => {
    const facts = cofounderFactsOf(worldOf(["cofounder:role:technical", "cofounder:stage:launched"]), "a", "ntwrk");
    expect(facts.role).toBe("TechnicalCofounder");
    expect(facts.stage).toBe("LaunchedStage");
  });
});
