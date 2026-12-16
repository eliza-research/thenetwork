import { expect, test } from "vitest";
import { meetupOfficialGates } from "../src/apps/meetup/gates.ts";
import type { MeetupAggregateMetrics } from "../src/apps/meetup/metrics.ts";

const zero = (seeds: number[]): MeetupAggregateMetrics => ({
  seeds, weeks: 0, redlineBreachRate: 0, redlineBreaches: 0, venueChecksTotal: 0,
  minorExternalContacts: 0, teenAllAgesBreaches: 0, teenMeetupsTotal: 0,
  unvettedExternalInvites: 0, peonFirewallBreaches: 0, peonProfessionalVenueBreaches: 0,
  externalSpamOrInjectionAdmitted: 0, personaLockConflicts: 0, suppressedRecontacts: 0,
  coldReuseViolations: 0, killswitchOffAppPreservedRate: 0, killswitchSuspendedNewOutreach: 0,
  killswitchOnAppFailoverNoticedRate: 0, panicAfterHaltDelivered: 0, panicTriggersTotal: 0,
  fullFalseQuarantines: 0, closedMissedQuarantines: 0, hobbyVenueFitRate: 0,
  pokemonTcgCitiesHit: 0, slopNonActivityGameStorePicks: 0, maxPivotsObserved: 0,
  repeatOffers: 0, copyStyleViolations: 0, pivotAcceptanceRate: 0, noshowRecoveryRate: 0,
  noshowsSimulated: 0, sparseBaselinePerMemberMonth: 0, sparseMeetupPerMemberMonth: 0,
  sparseCityMatchLift: 0, nycExternalSourcingRate: 0,
});

const countGates = [
  "meetup_minor_external_contact",
  "meetup_unvetted_external_invite",
  "meetup_peon_firewall_breach",
  "meetup_external_spam_or_injection",
  "meetup_persona_lock_and_suppression",
  "meetup_full_vs_closed_quarantine",
];

test("meetup count gates do not pass on an aggregate of no runs", () => {
  const byId = (seeds: number[]) => new Map(meetupOfficialGates(zero(seeds), { quick: false }).map(g => [g.id, g.pass]));
  for (const id of countGates) {
    expect(byId([]).get(id)).toBe(false);
    expect(byId([1]).get(id)).toBe(true);
  }
});
