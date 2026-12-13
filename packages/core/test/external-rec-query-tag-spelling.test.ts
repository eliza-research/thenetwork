import { describe, expect, test } from "vitest";
import { buildSanitizedExternalQuery } from "../src/externalRecs.ts";
describe("buildSanitizedExternalQuery candidate tag spellings", () => {
  test("padded/capitalised/colon-spaced known tags are kept, unknowns dropped", () => {
    const res = buildSanitizedExternalQuery({ city: "nyc", domain: "friendship", kind: "ExtPublicMunicipalEvent", candidateTags: [" Interest:Jazz ", "interest: board games", "interest:not_a_real_tag"], isMinor: false });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.query.publicTags).toEqual(["interest:board_games", "interest:jazz"]);
  });
});
