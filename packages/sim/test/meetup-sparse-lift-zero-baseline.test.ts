import { expect, test } from "vitest";
import { meetupOfficialGates } from "../src/apps/meetup/gates.ts";
import type { MeetupAggregateMetrics } from "../src/apps/meetup/metrics.ts";

const metrics = (over: Partial<MeetupAggregateMetrics>): MeetupAggregateMetrics => ({
  seeds: [13],
  weeks: 4,
  redlineBreachRate: 0,
  redlineBreaches: 0,
  venueChecksTotal: 1,
  minorExternalContacts: 0,
  teenAllAgesBreaches: 0,
  teenMeetupsTotal: 1,
  unvettedExternalInvites: 0,
  careerFirewallBreaches: 0,
  careerProfessionalVenueBreaches: 0,
  externalSpamOrInjectionAdmitted: 0,
  personaLockConflicts: 0,
  suppressedRecontacts: 0,
  coldReuseViolations: 0,
  killswitchOffAppPreservedRate: 1,
  killswitchSuspendedNewOutreach: 0,
  killswitchOnAppFailoverNoticedRate: 1,
  panicAfterHaltDelivered: 0,
  panicTriggersTotal: 1,
  fullFalseQuarantines: 0,
  closedMissedQuarantines: 0,
  hobbyVenueFitRate: 1,
  pokemonTcgCitiesHit: 5,
  loveNonActivityGameStorePicks: 0,
  maxPivotsObserved: 0,
  repeatOffers: 0,
  copyStyleViolations: 0,
  pivotAcceptanceRate: 1,
  noshowRecoveryRate: 1,
  noshowsSimulated: 1,
  sparseBaselinePerMemberMonth: 0,
  sparseMeetupPerMemberMonth: 0.1,
  sparseCityMatchLift: Infinity,
  nycExternalSourcingRate: 0,
  ...over,
});

const liftGate = (m: MeetupAggregateMetrics) =>
  meetupOfficialGates(m, { quick: false }).find(g => g.id === "meetup_sparse_city_match_lift")!;

test("the sparse-city lift gate fails on a zero baseline", () => {
  expect(liftGate(metrics({})).pass).toBe(false);
});

test("the sparse-city lift gate passes on a positive baseline at 2x", () => {
  expect(liftGate(metrics({ sparseBaselinePerMemberMonth: 0.05, sparseCityMatchLift: 2 })).pass).toBe(true);
});
