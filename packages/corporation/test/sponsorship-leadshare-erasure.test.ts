import { describe, expect, test } from "vitest";
import { DAY, SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { createPlatformErasureBridge } from "../src/bridges.ts";
import { ModelFlywheelEngine } from "../src/model-flywheel.ts";
import { SponsorshipEngine } from "../src/sponsorship.ts";

describe("SponsorshipEngine lead-share erasure, minor re-check, revocation, and closed deals", () => {
  function setupActiveDeal(
    clock: SimClock,
    category: "SponsorAdultGeneral" | "SponsorAlcoholRestricted" = "SponsorAdultGeneral",
    venueTier: "VenueAdult18" | "VenueAdult21" = "VenueAdult18",
  ) {
    const ageAuthority = new AgeAuthority({ clock });
    const modelFlywheel = new ModelFlywheelEngine({ clock, ageAuthority });
    const sponsorship = new SponsorshipEngine({ clock, ageAuthority });
    const corp = { clock, ageAuthority, modelFlywheel, sponsorship };
    const erasureBridge = createPlatformErasureBridge(corp);
    expect(
      corp.sponsorship.createCohortCard({
        cohortId: "cohort_adult",
        city: "nyc",
        category,
        venueTier,
        cohortSize: 30,
        minMemberAge: 25,
        summary: "Adult founders dinner cohort",
      }).ok,
    ).toBe(true);
    expect(
      corp.sponsorship.proposeDeal({
        dealId: "deal_1",
        cohortId: "cohort_adult",
        sponsorName: "Acme Corp",
        eventName: "Founders Dinner",
        escrowCents: 100_000,
        pitchText: "Sponsor our adult founders dinner in NYC.",
      }).ok,
    ).toBe(true);
    expect(
      corp.sponsorship.activateDeal("deal_1", {
        contractSigned: true,
        coiVerified: true,
        coiExpiresAtMs: clock.now() + 30 * DAY,
        hostLiquorCovered: category === "SponsorAlcoholRestricted",
      }).ok,
    ).toBe(true);
    return { corp, erasureBridge };
  }

  test("GDPR erasure purges lead-share PII and post-opt-in minor/conflict signals exclude attendees from recap export", async () => {
    const clock = new SimClock(Date.parse("2026-11-25T12:00:00Z"));
    const { corp, erasureBridge } = setupActiveDeal(clock);

    expect(
      corp.sponsorship.recordAttendeeLeadShare({
        dealId: "deal_1",
        attendeeId: "member_alice",
        attendeeAge: 29,
        attendeeLeadShareOptIn: true,
        workEmail: "alice@acme.com",
      }).ok,
    ).toBe(true);
    expect(
      corp.sponsorship.recordAttendeeLeadShare({
        dealId: "deal_1",
        attendeeId: "member_bob",
        attendeeAge: 24,
        attendeeLeadShareOptIn: true,
        workEmail: "bob@example.com",
      }).ok,
    ).toBe(true);
    expect(
      corp.sponsorship.recordAttendeeLeadShare({
        dealId: "deal_1",
        attendeeId: "member_carol",
        attendeeAge: 31,
        attendeeLeadShareOptIn: true,
        workEmail: "carol@example.com",
      }).ok,
    ).toBe(true);

    const receipt = await erasureBridge.erasePerson("member_alice");
    expect(receipt.ageAuthorityBarred).toBe(true);
    expect(receipt.purgedRecords).toBe(1);

    corp.ageAuthority.flagMinorSignal("member_bob");

    const recap = corp.sponsorship.exportOptInLeadShareRecap("deal_1");
    expect(recap.ok).toBe(true);
    if (recap.ok) {
      expect(recap.recap.optedInCount).toBe(1);
      expect(recap.recap.optedInLeads.map((l) => l.attendeeId)).toEqual(["member_carol"]);
      expect(JSON.stringify(recap.recap)).not.toContain("alice@acme.com");
      expect(JSON.stringify(recap.recap)).not.toContain("bob@example.com");
    }

    const dealAfter = corp.sponsorship.getDeal("deal_1");
    expect(dealAfter?.leadShareRsvpCount).toBe(2);
    expect(dealAfter?.leadShareOptInCount).toBe(2);
  });

  test("existing opt-in can always be revoked even after barring, minor flagging, or settlement, while new barred/minor RSVPs stay blocked", () => {
    const clock = new SimClock(Date.parse("2026-11-25T12:00:00Z"));
    const { corp } = setupActiveDeal(clock);

    expect(
      corp.sponsorship.recordAttendeeLeadShare({
        dealId: "deal_1",
        attendeeId: "member_bob",
        attendeeAge: 24,
        attendeeLeadShareOptIn: true,
        workEmail: "bob@example.com",
      }).ok,
    ).toBe(true);
    expect(
      corp.sponsorship.recordAttendeeLeadShare({
        dealId: "deal_1",
        attendeeId: "member_dave",
        attendeeAge: 28,
        attendeeLeadShareOptIn: true,
        workEmail: "dave@example.com",
      }).ok,
    ).toBe(true);

    corp.ageAuthority.barPerson("member_bob");
    const revokeBarred = corp.sponsorship.recordAttendeeLeadShare({
      dealId: "deal_1",
      attendeeId: "member_bob",
      attendeeLeadShareOptIn: false,
      workEmail: "",
    });
    expect(revokeBarred.ok).toBe(true);
    if (revokeBarred.ok) expect(revokeBarred.optedIn).toBe(false);

    const newMinorOff = corp.sponsorship.recordAttendeeLeadShare({
      dealId: "deal_1",
      attendeeId: "new_minor",
      attendeeAge: 16,
      attendeeLeadShareOptIn: false,
      workEmail: "",
    });
    expect(newMinorOff.ok).toBe(false);
    if (!newMinorOff.ok) expect(newMinorOff.code).toBe("MINOR_LEAD_SHARE_PROHIBITED");

    expect(
      corp.sponsorship.verifyFulfillment("deal_1", {
        attendanceCount: 30,
        mediaHashes: ["sha256:proof"],
        disclosureConfirmed: true,
      }).ok,
    ).toBe(true);
    expect(corp.sponsorship.settleDeal("deal_1").ok).toBe(true);

    const revokeSettled = corp.sponsorship.recordAttendeeLeadShare({
      dealId: "deal_1",
      attendeeId: "member_dave",
      attendeeLeadShareOptIn: false,
      workEmail: "",
    });
    expect(revokeSettled.ok).toBe(true);

    const recap = corp.sponsorship.exportOptInLeadShareRecap("deal_1");
    expect(recap.ok).toBe(true);
    if (recap.ok) {
      expect(recap.recap.optedInCount).toBe(0);
      expect(recap.recap.optedInLeads).toEqual([]);
    }
  });

  test("exportOptInLeadShareRecap refuses closed deals", () => {
    const clock = new SimClock(Date.parse("2026-11-25T12:00:00Z"));
    const { corp } = setupActiveDeal(clock);

    expect(
      corp.sponsorship.recordAttendeeLeadShare({
        dealId: "deal_1",
        attendeeId: "member_carol",
        attendeeAge: 31,
        attendeeLeadShareOptIn: true,
        workEmail: "carol@example.com",
      }).ok,
    ).toBe(true);
    expect(corp.sponsorship.closeDeal("deal_1").ok).toBe(true);

    const recap = corp.sponsorship.exportOptInLeadShareRecap("deal_1");
    expect(recap.ok).toBe(false);
    if (!recap.ok) expect(recap.code).toBe("DEAL_CLOSED");
  });
});
