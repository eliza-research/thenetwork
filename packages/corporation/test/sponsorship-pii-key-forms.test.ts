import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SponsorshipEngine } from "../src/sponsorship.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

function cardWithMetadata(metadata: Record<string, unknown>) {
  const engine = new SponsorshipEngine({ clock: new SimClock(START_MS) });
  return engine.createCohortCard({
    city: "nyc",
    category: "SponsorAdultGeneral",
    venueTier: "VenueAdult18",
    cohortSize: 40,
    minMemberAge: 24,
    summary: "40 verified adult builders in SoHo",
    metadata,
  });
}

describe("sponsorship cohort card PII metadata keys", () => {
  it("compound and singular PII key spellings are prohibited", () => {
    const keys = [
      "emailAddress",
      "contactEmail",
      "work_email",
      "memberId",
      "user_id",
      "handle",
      "username",
      "mobilePhone",
      "cell_phone",
      "homeAddress",
      "mailing_address",
    ];
    for (const key of keys) {
      const res = cardWithMetadata({ [key]: "x" });
      expect(res.ok, key).toBe(false);
      if (!res.ok) expect(res.code, key).toBe("PII_PROHIBITED");
    }
    const nested = cardWithMetadata({ sponsor: { contact: { emailAddress: "x" } } });
    expect(nested.ok).toBe(false);
    if (!nested.ok) expect(nested.code).toBe("PII_PROHIBITED");
  });

  it("aggregate counts that only mention a channel stay allowed", () => {
    const res = cardWithMetadata({ emailCount: 40, phoneVerifiedCount: 38, memberCount: 40 });
    expect(res.ok).toBe(true);
  });
});
