import { describe, expect, test } from "vitest";
import { cofounderFactsOf } from "../src/packs/network/cofounderFacts.ts";

const worldWithTags = (tags: string[]) => ({
  get: () => ({
    match: [{ tags, scope: "matchable", provenance: "said", confirmedByMember: true }],
  }),
  input: { entityTags: {} },
});

describe("cofounderFactsOf tag values", () => {
  test("a tag value named like an Object member reads as unstated, not inherited", () => {
    const facts = cofounderFactsOf(worldWithTags([
      "cofounder:role:constructor",
      "cofounder:commitment:toString",
      "cofounder:idea:__proto__",
      "cofounder:stage:hasOwnProperty",
      "cofounder:risk:valueOf",
    ]) as never, "m1" as never, "career" as never);
    expect(facts.role).toBe("RoleUnstated");
    expect(facts.commitment).toBe("CommitmentUnstated");
    expect(facts.idea).toBe("IdeaUnstated");
    expect(facts.stage).toBe("StageUnstated");
    expect(facts.risk).toBe("RiskUnstated");
  });

  test("stated values still read through", () => {
    const facts = cofounderFactsOf(worldWithTags([
      "cofounder:role:technical",
      "cofounder:commitment:full_time_now",
    ]) as never, "m1" as never, "career" as never);
    expect(facts.role).toBe("TechnicalCofounder");
    expect(facts.commitment).toBe("FullTimeNow");
  });
});
