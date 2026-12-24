import { describe, expect, test } from "vitest";
import {
  TAG_BY_ID,
  buildTagBitmasks,
  evaluateTagHardFilters,
  privacyScopeForTag,
  tagMasksAdmit,
  type StructuredTagRecord,
} from "../src/tags/index.ts";

function makeTag(tagId: string, overrides: Partial<Omit<StructuredTagRecord, "tagId" | "facet">> = {}): StructuredTagRecord {
  const node = TAG_BY_ID.get(tagId);
  if (!node) throw new Error(`missing test tag ${tagId}`);
  return {
    tagId,
    facet: node.facet,
    polarity: overrides.polarity ?? "has",
    filterMode: overrides.filterMode ?? "soft",
    privacyScope: overrides.privacyScope ?? privacyScopeForTag(tagId),
    provenance: overrides.provenance ?? "explicit_user",
    confidencePm: overrides.confidencePm ?? 1000,
    confirmedByMember: overrides.confirmedByMember ?? true,
  };
}

describe("tag bitmask has_kids exact rejection", () => {
  test("a hard avoids has_kids filter prunes a has_kids-only profile", () => {
    const avoider = [makeTag("dating_preference:has_kids", { polarity: "avoids", filterMode: "hard" })];
    const parent = [makeTag("dating_preference:has_kids")];
    expect(evaluateTagHardFilters(avoider, parent, "Date")).not.toBeNull();
    expect(tagMasksAdmit(buildTagBitmasks(avoider, "Date"), buildTagBitmasks(parent, "Date"))).toBe(false);
    expect(tagMasksAdmit(buildTagBitmasks(parent, "Date"), buildTagBitmasks(avoider, "Date"))).toBe(false);
  });

  test("a neutral profile still admits a has_kids-only profile", () => {
    const parent = [makeTag("dating_preference:has_kids")];
    expect(tagMasksAdmit(buildTagBitmasks([], "Date"), buildTagBitmasks(parent, "Date"))).toBe(true);
  });
});
