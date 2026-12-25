import { describe, expect, test } from "vitest";
import { directedTagAffinityPm } from "../src/tags/affinity.ts";

const tag = (tagId: string) => ({ tagId, facet: "interest", polarity: "has", filterMode: "soft", privacyScope: "public", provenance: "explicit_user", confidencePm: 1000, confirmedByMember: true }) as never;

describe("directedTagAffinityPm duplicate tag", () => {
  test("listing the same tag twice scores like listing it once", () => {
    const once = directedTagAffinityPm([tag("interest:bouldering"), tag("interest:chess")], [tag("interest:bouldering")], undefined, "Friend");
    const twice = directedTagAffinityPm([tag("interest:bouldering"), tag("interest:bouldering"), tag("interest:chess")], [tag("interest:bouldering")], undefined, "Friend");
    expect(twice.scorePm).toBe(once.scorePm);
    expect(twice.matchedTags).toEqual(once.matchedTags);
  });
  test("distinct tags still score", () => {
    const res = directedTagAffinityPm([tag("interest:bouldering")], [tag("interest:bouldering")], undefined, "Friend");
    expect(res.scorePm).toBe(1000);
  });
});
