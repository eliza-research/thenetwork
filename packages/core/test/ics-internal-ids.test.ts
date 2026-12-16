import { describe, expect, test } from "vitest";
import { checkMeetupIcsLeaks } from "../src/ics.ts";

// Photo/photo-relay, invitation, seed-batch, ban and home-help record ids are
// internal identifiers like the member/plan ids the ICS leak check already
// blocks: a calendar summary naming one must not be published in the invite.
describe("checkMeetupIcsLeaks internal record ids", () => {
  test("blocks photo, invitation, ban and home-help record ids", () => {
    for (const id of [
      "ph_abc123",
      "pri_abc123",
      "pof_abc123",
      "pdr_abc123",
      "pcn_abc123",
      "prc_abc123",
      "prv_abc123",
      "mir_abc123",
      "mit_abc123",
      "sib_abc123",
      "ban_abc123",
      "hh_abc123",
    ]) {
      expect(checkMeetupIcsLeaks({ summary: `Reference ${id} is pending.` }), id).toContain("internal:id");
    }
  });

  test("ordinary photo and home-help prose is not an internal id", () => {
    const reasons = checkMeetupIcsLeaks({
      summary: "Your photo review and home help visit are confirmed for Saturday.",
    });
    expect(reasons).not.toContain("internal:id");
  });
});
