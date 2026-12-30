import { describe, expect, test } from "vitest";
import {
  TAG_BY_ID,
  privacyScopeForTag,
  tagComplementPostings,
  type StructuredTagRecord,
} from "../src/tags/index.ts";

function makeTag(tagId: string, polarity: StructuredTagRecord["polarity"]): StructuredTagRecord {
  const node = TAG_BY_ID.get(tagId);
  if (!node) throw new Error(`missing test tag ${tagId}`);
  return {
    tagId,
    facet: node.facet,
    polarity,
    filterMode: "soft",
    privacyScope: privacyScopeForTag(tagId),
    provenance: "explicit_user",
    confidencePm: 1000,
    confirmedByMember: true,
  };
}

describe("tagComplementPostings avoids polarity", () => {
  test("an avoided tag posts no complement token, even on a symmetric edge", () => {
    // technical_cofounder <-> gtm_cofounder is an offers/offers edge, so the
    // pair token used to be posted to seeks for every polarity, avoids included.
    const avoided = tagComplementPostings(
      [makeTag("job_type:technical_cofounder", "avoids")],
      "Cofounder",
    );
    expect(avoided).toEqual({ offers: [], seeks: [] });
  });

  test("offered and sought tags still post their complement tokens", () => {
    const offered = tagComplementPostings(
      [makeTag("job_type:technical_cofounder", "offers")],
      "Cofounder",
    );
    expect(offered.offers).toContain("comp:direct:job_type:technical_cofounder");
    expect(offered.offers).toContain("comp:job_type:gtm_cofounder<>job_type:technical_cofounder");
    expect(offered.seeks).toContain("comp:job_type:gtm_cofounder<>job_type:technical_cofounder");

    const sought = tagComplementPostings(
      [makeTag("job_type:technical_cofounder", "seeks")],
      "Cofounder",
    );
    expect(sought.seeks).toContain("comp:direct:job_type:technical_cofounder");
    expect(sought.seeks).toContain("comp:job_type:gtm_cofounder<>job_type:technical_cofounder");
  });
});
