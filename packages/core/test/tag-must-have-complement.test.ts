import { describe, expect, test } from "vitest";
import { evaluateTagHardFilters, TAG_BY_ID, type StructuredTagRecord } from "../src/tags/index.ts";

function makeTag(
  tagId: string,
  polarity: StructuredTagRecord["polarity"],
  filterMode: StructuredTagRecord["filterMode"] = "soft",
): StructuredTagRecord {
  const node = TAG_BY_ID.get(tagId);
  if (!node) throw new Error(`missing test tag ${tagId}`);
  return {
    tagId,
    facet: node.facet,
    polarity,
    filterMode,
    privacyScope: "matchable",
    provenance: "explicit_user",
    confidencePm: 1000,
    confirmedByMember: true,
  };
}

describe("hard must-have tag filters", () => {
  test("a complementary tag does not satisfy a hard must-have for a different tag", () => {
    // Seeking a technical cofounder is not satisfied by a GTM cofounder:
    // the two roles complement each other, neither substitutes for the other.
    expect(
      evaluateTagHardFilters(
        [makeTag("job_type:technical_cofounder", "seeks", "hard")],
        [makeTag("job_type:gtm_cofounder", "offers")],
        "Cofounder",
      ),
    ).toBe("tag_must_have_missing");

    // Seeking a drummer is not satisfied by a guitarist.
    expect(
      evaluateTagHardFilters(
        [makeTag("skill:drums", "seeks", "hard")],
        [makeTag("skill:guitar", "offers")],
        "Friend",
      ),
    ).toBe("tag_must_have_missing");

    // Seeking pet-friendly housing is not satisfied by a dog owner.
    expect(
      evaluateTagHardFilters(
        [makeTag("housing_type:pet_friendly", "seeks", "hard")],
        [makeTag("pet:has_dogs", "has")],
        "Housing",
      ),
    ).toBe("tag_must_have_missing");
  });

  test("the required tag itself, or a narrower descendant, still satisfies a hard must-have", () => {
    expect(
      evaluateTagHardFilters(
        [makeTag("job_type:technical_cofounder", "seeks", "hard")],
        [makeTag("job_type:technical_cofounder", "offers")],
        "Cofounder",
      ),
    ).toBeNull();

    expect(
      evaluateTagHardFilters(
        [makeTag("skill:software_eng", "seeks", "hard")],
        [makeTag("skill:ml_engineering", "offers")],
        "Hire",
      ),
    ).toBeNull();
  });
});
