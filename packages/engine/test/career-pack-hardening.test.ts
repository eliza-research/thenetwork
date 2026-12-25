import { describe, expect, it } from "vitest";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";

describe("careerPack and CAREER_ENGINE_CONFIG hardening", () => {
  it("deduplicates excluded companies and ignores malformed boundary records in constraints", () => {
    const res = careerPack.ontology.constraints([
      null,
      { tags: null },
      { tags: [123, "career:exclude:acme", "career:exclude:acme", "career:exclude:   ", "other"] },
      { tags: ["career:exclude:globex"] },
    ] as never);
    expect(res.dealbreakers).toEqual(["company:acme", "company:globex"]);
    expect(careerPack.ontology.constraints(null as never)).toEqual({ dealbreakers: [] });
  });

  it("exposes immutable contributorRoles/warmEdges ReadonlySets and deeply frozen config/metadata", () => {
    const roles = careerPack.ontology.contributorRoles as unknown as Record<string, unknown>;
    const warm = careerPack.ontology.warmEdges as unknown as Record<string, unknown>;
    expect(Object.isFrozen(roles)).toBe(true);
    expect(Object.isFrozen(warm)).toBe(true);
    expect("add" in roles).toBe(false);
    expect("clear" in warm).toBe(false);
    expect(Object.isFrozen(CAREER_ENGINE_CONFIG)).toBe(true);
    expect(Object.isFrozen(CAREER_ENGINE_CONFIG.cities)).toBe(true);
    expect(Object.isFrozen(CAREER_ENGINE_CONFIG.floors)).toBe(true);
    expect(Object.isFrozen(careerPack.ontology.lanes)).toBe(true);
    expect(Object.isFrozen(careerPack.consent.default)).toBe(true);
    expect(careerPack.consent.default.kind).toBe("application");
    if (careerPack.consent.default.kind === "application") {
      expect(Object.isFrozen(careerPack.consent.default.blindReview)).toBe(true);
    }
    expect(Object.isFrozen(careerPack.explain?.publicWords)).toBe(true);
  });

  it("rejects non-finite candidate values in careerPack.selection.adjust", () => {
    const zeroTimes = () => 0;
    expect(careerPack.selection.adjust!(null as never, null as never, Number.NaN, zeroTimes)).toBe(-Infinity);
    expect(careerPack.selection.adjust!(null as never, null as never, Number.POSITIVE_INFINITY, zeroTimes)).toBe(-Infinity);
  });
});
