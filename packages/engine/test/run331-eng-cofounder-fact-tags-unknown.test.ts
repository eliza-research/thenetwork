import { describe, expect, test } from "vitest";
import { cofounderFactTags } from "../src/packs/network/cofounderFacts.ts";

describe("eng-cofounder-fact-tags-unknown", () => {
  test("eng-cofounder-fact-tags-unknown", () => {
    const tags = cofounderFactTags({ role: "RoleUnstated", roleImportance: "DoNotMind", commitment: "constructor", commitmentImportance: "MustHave", idea: "IdeaUnstated", ideaImportance: "DoNotMind", stage: "mystery", stageImportance: "MustHave", risk: "mystery", riskImportance: "MustHave", remoteOk: false } as never); expect([...tags.offers, ...tags.seeks].some(t => t.includes("undefined") || t.includes("function"))).toBe(false);
    const tags2 = cofounderFactTags({ role: "RoleUnstated", roleImportance: "DoNotMind", commitment: "FullTimeNow", commitmentImportance: "MustHave", idea: "IdeaUnstated", ideaImportance: "DoNotMind", stage: "IdeaStage", stageImportance: "MustHave", risk: "EitherRisk", riskImportance: "MustHave", remoteOk: false } as never); expect(tags2.offers).toContain("cofounder_commitment:full_time_now"); expect(tags2.seeks).toContain("cofounder_stage:idea");
  });
});
