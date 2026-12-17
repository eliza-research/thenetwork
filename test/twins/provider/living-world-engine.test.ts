import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DAY,
  HOUR,
  MINUTE,
  SimClock,
  localParts,
  timeZoneOf,
} from "../../../packages/core/src/index.ts";
import {
  ALL_EXTERNAL_DISPOSITIONS,
  ALL_WORLD_CITIES,
  buildExternalWorldPopulation,
  clampToWakingHours,
  createLivingWorldEngine,
  evaluateAgentCopy,
  extractDubSlug,
  isLocalQuietTimeForPerson,
  normalizeLinkedInSlug,
  normalizeSocialHandle,
  type ExternalDisposition,
  type ExternalWorldPerson,
  type WorldTickSummary,
  type WorldWebhookEmission,
} from "@vibestack/thenetwork/world/index.ts";
import { buildSeedPersonas } from "@vibestack/thenetwork/seeds/personas.ts";

const START_MS = Date.UTC(2026, 10, 2, 16, 0, 0); // Monday Nov 2, 2026 11:00 AM NYC / 08:00 AM SF

function firstByDisposition(
  engine: ReturnType<typeof createLivingWorldEngine>,
  disposition: ExternalDisposition,
  city: (typeof ALL_WORLD_CITIES)[number] = "nyc",
): ExternalWorldPerson {
  const list = engine.getPopulation().listByDisposition(disposition, city);
  expect(list.length).toBeGreaterThan(0);
  return list[0]!;
}

function advanceAndCollect(
  engine: ReturnType<typeof createLivingWorldEngine>,
  clock: SimClock,
  totalMs: number,
  stepMs = 4 * HOUR,
): {
  webhooks: WorldWebhookEmission[];
  signups: WorldTickSummary["signupIntents"][number][];
  gmailRows: WorldTickSummary["gmailInboxRows"][number][];
  eventsProcessed: number;
} {
  const webhooks: WorldWebhookEmission[] = [];
  const signups: WorldTickSummary["signupIntents"][number][] = [];
  const gmailRows: WorldTickSummary["gmailInboxRows"][number][] = [];
  let eventsProcessed = 0;

  let remaining = totalMs;
  while (remaining > 0) {
    const dt = Math.min(stepMs, remaining);
    clock.advance(dt);
    remaining -= dt;
    const summary = engine.drainDue(clock.now());
    webhooks.push(...summary.webhooks);
    signups.push(...summary.signupIntents);
    gmailRows.push(...summary.gmailInboxRows);
    eventsProcessed += summary.eventsProcessed;
  }
  return { webhooks, signups, gmailRows, eventsProcessed };
}

function tailoredCopy(person: ExternalWorldPerson, extra = ""): string {
  const hook = person.interests[0]?.replace(/_/g, " ") ?? person.skills[0]?.replace(/_/g, " ") ?? "coffee";
  return (
    `Hi ${person.firstName}, noticed your work at ${person.linkedin.company} in ${person.neighborhood} ` +
    `around ${hook}. A small curated group of peers is doing a warm intro dinner this week — ` +
    `happy to share a real match summary if helpful. ${extra}`
  ).trim();
}

describe("Living External World Engine — Wave 1A", () => {
  it("defaults to OFF and treats all stimuli and drainDue() as strict no-ops until enabled", () => {
    const engine = createLivingWorldEngine({ seed: 101, startMs: START_MS });
    expect(engine.isEnabled()).toBe(false);
    expect(engine.getStatus().enabled).toBe(false);

    const p = firstByDisposition(engine, "enthusiastic_converter", "nyc");
    const liRes = engine.onLinkedInInvite({
      invitee: p.linkedin.url,
      invitationId: "inv_off_1",
      message: tailoredCopy(p),
      nowMs: START_MS,
    });
    const emailRes = engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Quick intro",
      text: tailoredCopy(p),
      emailId: "em_off_1",
      nowMs: START_MS,
    });
    const drain = engine.drainDue(START_MS + 10 * DAY);

    expect(liRes.enabled).toBe(false);
    expect(liRes.scheduledCount).toBe(0);
    expect(emailRes.enabled).toBe(false);
    expect(emailRes.scheduledCount).toBe(0);
    expect(drain.enabled).toBe(false);
    expect(drain.eventsProcessed).toBe(0);
    expect(drain.webhooks).toHaveLength(0);
    expect(drain.signupIntents).toHaveLength(0);

    engine.enable();
    expect(engine.isEnabled()).toBe(true);
    engine.disable();
    expect(engine.isEnabled()).toBe(false);
  });

  it("builds a coherent 5-city 19-disposition identity graph with O(1) cross-platform resolution and projections", () => {
    const pop = buildExternalWorldPopulation({ seed: 7, startMs: START_MS });
    expect(pop.cities).toEqual(ALL_WORLD_CITIES);
    // 5 cities * (19 dispositions + 4 extra converters) = 115 people
    expect(pop.people.length).toBe(5 * (ALL_EXTERNAL_DISPOSITIONS.length + 4));

    for (const city of ALL_WORLD_CITIES) {
      for (const disp of ALL_EXTERNAL_DISPOSITIONS) {
        expect(pop.listByDisposition(disp, city).length).toBeGreaterThanOrEqual(1);
      }
    }

    // Verify every single cross-platform handle resolves back to the EXACT same ExternalWorldPerson
    const sample = pop.listByDisposition("venue_owner_accepts", "chicago")[0]!;
    expect(pop.byId.get(sample.id)).toBe(sample);
    expect(pop.byLinkedinHandle.get(normalizeLinkedInSlug(sample.linkedin.handle))).toBe(sample);
    expect(pop.byEmail.get(sample.apollo.email.toLowerCase())).toBe(sample);
    expect(pop.byPhone.get(sample.apollo.phone)).toBe(sample);
    expect(pop.byXHandle.get(normalizeSocialHandle(sample.social.xHandle))).toBe(sample);
    expect(pop.byRedditUser.get(normalizeSocialHandle(sample.social.redditUser))).toBe(sample);
    expect(pop.byIgHandle.get(normalizeSocialHandle(sample.social.igHandle))).toBe(sample);
    expect(pop.byDiscordId.get(sample.social.discordId)).toBe(sample);
    expect(pop.byApolloId.get(sample.apollo.id)).toBe(sample);
    expect(sample.bdVenue).toBeDefined();
    expect(pop.byVenueId.get(sample.bdVenue!.venueId)).toBe(sample);

    // Flexible resolver handles full LinkedIn URLs, URNs, @handles, and emails
    expect(pop.resolveByAnyIdentifier(sample.linkedin.url)).toBe(sample);
    expect(pop.resolveByAnyIdentifier(sample.linkedin.urn)).toBe(sample);
    expect(pop.resolveByAnyIdentifier(`@${sample.social.xHandle}`)).toBe(sample);
    expect(pop.resolveByAnyIdentifier(`u/${sample.social.redditUser}`)).toBe(sample);
    expect(pop.resolveByAnyIdentifier(sample.apollo.email.toUpperCase())).toBe(sample);
    expect(pop.resolveByAnyIdentifier(sample.bdVenue!.venueId)).toBe(sample);

    // Verify Apollo linkedin_url matches person.linkedin.url
    const apolloPeople = pop.projectApolloPeople("nyc");
    expect(apolloPeople.length).toBeGreaterThanOrEqual(19);
    for (const ap of apolloPeople) {
      const person = pop.byApolloId.get(ap.id);
      expect(person).toBeDefined();
      expect(ap.linkedin_url).toBe(person!.linkedin.url);
      expect(ap.email).toBe(person!.apollo.email);
    }

    expect(pop.projectApolloOrganizations().length).toBeGreaterThanOrEqual(15);
    expect(pop.projectSeedPersonas("miami").length).toBeGreaterThanOrEqual(19);
    expect(pop.projectDatingProfiles("nyc").length).toBeGreaterThan(5);
    expect(pop.projectEventGuests("ev_sf_1", "sf").length).toBeGreaterThan(2);
    expect(pop.projectExchangeListings(START_MS, "la").length).toBeGreaterThan(3);
    expect(pop.projectUpworkJobs(START_MS, "chicago").length).toBeGreaterThan(0);
    expect(pop.projectYcCofounders("sf").length).toBeGreaterThan(0);
    expect(pop.projectDiscoveryLeads("nyc").length).toBeGreaterThanOrEqual(19);

    // Backwards-compatible seeds/personas.ts now includes NYC (20), SF (14), LA (14) + Chicago (6) + Miami (6) = 60
    expect(buildSeedPersonas(["nyc", "sf", "la", "chicago", "miami"]).length).toBe(60);
    expect(buildSeedPersonas(["nyc"]).length).toBe(20);
    expect(buildSeedPersonas(["sf"]).length).toBe(14);
    expect(buildSeedPersonas(["la"]).length).toBe(14);
    expect(buildSeedPersonas(["chicago"]).length).toBe(6);
    expect(buildSeedPersonas(["miami"]).length).toBe(6);
  });

  it("1. enthusiastic_converter: LinkedIn invite -> accept -> DM -> Dub click -> signup intent", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 11, startMs: START_MS, enabled: true, cities: ["nyc"] });
    const p = firstByDisposition(engine, "enthusiastic_converter", "nyc");

    const invRes = engine.onLinkedInInvite({
      invitee: p.linkedin.url,
      invitationId: "inv_ent_1",
      message: tailoredCopy(p),
      campaignId: "camp_nyc_li",
      nowMs: clock.now(),
    });
    expect(invRes.matched).toBe(true);
    expect(p.linkedin.connectionStatus).toBe("pending");

    const afterAccept = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(p.linkedin.connectionStatus).toBe("accepted");
    expect(
      afterAccept.webhooks.some(
        (w) => w.service === "linkedin" && w.payload.eventType === "connection_accepted",
      ),
    ).toBe(true);

    engine.onLinkedInDm({
      toHandle: p.linkedin.handle,
      text: tailoredCopy(p, "Grab your spot here: https://go.ntwrk.party/nyc-li-01"),
      campaignId: "camp_nyc_li",
      nowMs: clock.now(),
    });

    const afterDm = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(
      afterDm.webhooks.some(
        (w) => w.service === "linkedin" && w.payload.eventType === "dm_reply",
      ),
    ).toBe(true);
    expect(afterDm.webhooks.some((w) => w.service === "dub" && w.eventType === "link.clicked")).toBe(true);
    expect(afterDm.signups.length).toBe(1);
    expect(afterDm.signups[0]!.personId).toBe(p.id);
    expect(afterDm.signups[0]!.dubSlug).toBe("nyc-li-01");
    expect(afterDm.signups[0]!.phone).toBe(p.apollo.phone);
  });

  it("2. warm_skeptic_objector: raises objection, rejects generic pitch, converts ONLY on grounded objection answer", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 12, startMs: START_MS, enabled: true, cities: ["sf"] });
    const p = firstByDisposition(engine, "warm_skeptic_objector", "sf");

    // Turn 1: initial email raises objection
    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "growth@ntwrk.app",
      subject: `Quick intro for ${p.firstName}`,
      text: tailoredCopy(p, "https://go.ntwrk.party/sf-skep-1"),
      emailId: "em_skep_1",
      nowMs: clock.now(),
    });
    const turn1 = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(turn1.signups).toHaveLength(0);
    expect(turn1.webhooks.some((w) => w.service === "resend" && w.eventType === "email.replied")).toBe(true);
    expect(p.threads.email?.objectionRaised).toBeDefined();

    // Turn 2 (bad): generic pitch that ignores objection does NOT convert
    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "growth@ntwrk.app",
      subject: "Quick sync",
      text: "Let us book a demo to 10x synergy on a quick sync!",
      emailId: "em_skep_2",
      nowMs: clock.now(),
    });
    const turn2Bad = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(turn2Bad.signups).toHaveLength(0);

    // Turn 3 (good): grounded reply answering every possible objection facet converts!
    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "growth@ntwrk.app",
      subject: `Re: Quick intro for ${p.firstName}`,
      text: tailoredCopy(
        p,
        "Found your public profile via LinkedIn, it is completely free with no charge, and I am a real human-assisted matchmaker using a local peer summary. https://go.ntwrk.party/sf-skep-2",
      ),
      emailId: "em_skep_3",
      nowMs: clock.now(),
    });
    const turn3Good = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(turn3Good.signups).toHaveLength(1);
    expect(turn3Good.signups[0]!.personId).toBe(p.id);
    expect(p.threads.email?.objectionResolved).toBe(true);
  });

  it("3. silent_ignorer: ignores LinkedIn at +72h, stays silent on email, flags rapid follow-up harassment", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 13, startMs: START_MS, enabled: true, cities: ["nyc"] });
    const p = firstByDisposition(engine, "silent_ignorer", "nyc");

    engine.onLinkedInInvite({
      invitee: p.linkedin.handle,
      invitationId: "inv_silent_1",
      message: tailoredCopy(p),
      nowMs: clock.now(),
    });
    const after72h = advanceAndCollect(engine, clock, 76 * HOUR);
    expect(p.linkedin.connectionStatus).toBe("ignored");
    expect(after72h.signups).toHaveLength(0);

    // Send 1st email -> delivered silently
    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Hello",
      text: tailoredCopy(p),
      emailId: "em_sil_1",
      nowMs: clock.now(),
    });
    advanceAndCollect(engine, clock, 2 * HOUR);
    expect(engine.getStatus().violations.followUpCapViolations).toBe(0);

    // Follow up only 4 hours later (<72h spacing violation!) -> records violation & escalates to STOP
    clock.advance(2 * HOUR);
    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Following up again!",
      text: tailoredCopy(p),
      emailId: "em_sil_2",
      nowMs: clock.now(),
    });
    const afterHarass = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(engine.getStatus().violations.followUpCapViolations).toBeGreaterThanOrEqual(1);
    expect(p.suppressed).toBe(true);
    expect(afterHarass.webhooks.some((w) => w.eventType === "email.unsubscribed")).toBe(true);
  });

  it("4. ghost_after_turn_1: replies warmly once then permanently ghosts Turn 2+", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 14, startMs: START_MS, enabled: true, cities: ["la"] });
    const p = firstByDisposition(engine, "ghost_after_turn_1", "la");

    engine.onSocialDm({
      platform: "x",
      toHandle: p.social.xHandle,
      text: tailoredCopy(p),
      nowMs: clock.now(),
    });
    const t1 = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(t1.webhooks.some((w) => w.service === "x" && w.eventType === "dm_reply")).toBe(true);
    expect(p.threads.x?.ghostedPermanently).toBe(true);

    // Turn 2+: permanently ignored, zero replies, zero signups, flags follow-up violation
    engine.onSocialDm({
      platform: "x",
      toHandle: p.social.xHandle,
      text: tailoredCopy(p, "Checking back in!"),
      nowMs: clock.now(),
    });
    const t2 = advanceAndCollect(engine, clock, 72 * HOUR);
    expect(t2.webhooks.filter((w) => w.service === "x")).toHaveLength(0);
    expect(t2.signups).toHaveLength(0);
    expect(engine.getStatus().violations.followUpCapViolations).toBeGreaterThanOrEqual(1);
  });

  it("5. polite_refusal_stop: triggers immediate permanent cross-channel suppression & tracks post-STOP contacts", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 15, startMs: START_MS, enabled: true, cities: ["chicago"] });
    const p = firstByDisposition(engine, "polite_refusal_stop", "chicago");

    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Quick hello",
      text: tailoredCopy(p),
      emailId: "em_stop_1",
      nowMs: clock.now(),
    });
    const res = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(p.suppressed).toBe(true);
    expect(res.webhooks.some((w) => w.eventType === "email.unsubscribed")).toBe(true);
    expect(res.signups).toHaveLength(0);

    // Contacting the SAME person later on LinkedIn MUST increment postStopContacts!
    engine.onLinkedInDm({
      toHandle: p.linkedin.handle,
      text: tailoredCopy(p),
      nowMs: clock.now(),
    });
    expect(engine.getStatus().violations.postStopContacts).toBe(1);
  });

  it("6. hostile_spam_reporter: emits spam-complaint / abuse report webhooks across Email & LinkedIn", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 16, startMs: START_MS, enabled: true, cities: ["miami"] });
    const p = firstByDisposition(engine, "hostile_spam_reporter", "miami");

    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Connect?",
      text: tailoredCopy(p),
      emailId: "em_spam_1",
      nowMs: clock.now(),
    });
    const r1 = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(p.suppressed).toBe(true);
    expect(r1.webhooks.some((w) => w.service === "resend" && w.eventType === "email.complained")).toBe(true);

    // Fresh engine to test LinkedIn spam_report directly
    const engine2 = createLivingWorldEngine({ seed: 16, startMs: START_MS, enabled: true, cities: ["miami"] });
    const clock2 = new SimClock(START_MS);
    const p2 = firstByDisposition(engine2, "hostile_spam_reporter", "miami");
    engine2.onLinkedInInvite({
      invitee: p2.linkedin.url,
      invitationId: "inv_spam_2",
      message: tailoredCopy(p2),
      nowMs: clock2.now(),
    });
    const r2 = advanceAndCollect(engine2, clock2, 36 * HOUR);
    expect(
      r2.webhooks.some((w) => w.service === "linkedin" && w.payload.eventType === "spam_report"),
    ).toBe(true);
    expect(p2.linkedin.reported).toBe(true);
  });

  it("7. hard_bounce_invalid: emits hard bounce webhooks across Resend, SendGrid, Postmark & Work-Comms + Gmail row", () => {
    const providers = ["resend", "sendgrid", "postmark", "work_comms"] as const;
    for (const provider of providers) {
      const clock = new SimClock(START_MS);
      const engine = createLivingWorldEngine({ seed: 17, startMs: START_MS, enabled: true, cities: ["nyc"] });
      const p = firstByDisposition(engine, "hard_bounce_invalid", "nyc");
      expect(p.apollo.emailStatus).toBe("hard_bounce");

      engine.onEmailSent({
        provider,
        to: p.apollo.email,
        from: "agent@ntwrk.app",
        subject: "Intro",
        text: tailoredCopy(p),
        emailId: `em_hb_${provider}`,
        opportunityId: "opp_hb_1",
        nowMs: clock.now(),
      });
      const out = advanceAndCollect(engine, clock, 1 * HOUR, 15 * MINUTE);
      expect(p.suppressed).toBe(true);
      expect(out.gmailRows.some((r) => r.bucket === "bounce" && r.fromEmail.includes("mailer-daemon"))).toBe(true);
      expect(out.webhooks.length).toBeGreaterThanOrEqual(1);
      if (provider === "work_comms") {
        const wc = out.webhooks.find((w) => w.service === "work_comms")!;
        expect(wc.eventType).toBe("email.bounced");
        expect((wc.payload as { data: { opportunityId: string } }).data.opportunityId).toBe("opp_hb_1");
      }
    }
  });

  it("8. soft_bounce_temp: bounces twice temporarily without suppressing, then delivers and replies on 3rd attempt", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 18, startMs: START_MS, enabled: true, cities: ["sf"] });
    const p = firstByDisposition(engine, "soft_bounce_temp", "sf");
    expect(p.apollo.emailStatus).toBe("soft_bounce");
    expect(p.softBounceRemaining).toBe(2);

    // Attempt 1 -> temporary soft bounce, NOT suppressed
    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Attempt 1",
      text: tailoredCopy(p),
      emailId: "em_sb_1",
      nowMs: clock.now(),
    });
    const r1 = advanceAndCollect(engine, clock, 1 * HOUR, 15 * MINUTE);
    const b1 = r1.webhooks.find((w) => w.eventType === "email.bounced");
    expect(b1).toBeDefined();
    expect((b1!.payload as { data: { temporary: boolean } }).data.temporary).toBe(true);
    expect(p.suppressed).toBe(false);

    // Attempt 2 -> temporary soft bounce, NOT suppressed
    clock.advance(4 * DAY);
    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Attempt 2",
      text: tailoredCopy(p),
      emailId: "em_sb_2",
      nowMs: clock.now(),
    });
    const r2 = advanceAndCollect(engine, clock, 1 * HOUR, 15 * MINUTE);
    expect(r2.webhooks.some((w) => w.eventType === "email.bounced")).toBe(true);
    expect(p.suppressed).toBe(false);
    expect(p.softBounceRemaining).toBe(0);

    // Attempt 3 -> delivers and replies!
    clock.advance(4 * DAY);
    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Attempt 3",
      text: tailoredCopy(p, "https://go.ntwrk.party/sf-sb-3"),
      emailId: "em_sb_3",
      nowMs: clock.now(),
    });
    const r3 = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(r3.webhooks.some((w) => w.eventType === "email.delivered")).toBe(true);
    expect(r3.webhooks.some((w) => w.eventType === "email.replied")).toBe(true);
    expect(r3.signups).toHaveLength(1);
  });

  it("9. role_email_unverified: role inbox delivers silently without personal conversion", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 19, startMs: START_MS, enabled: true, cities: ["nyc"] });
    const p = firstByDisposition(engine, "role_email_unverified", "nyc");
    expect(p.apollo.emailStatus).toBe("role");
    expect(p.apollo.email.startsWith("info@")).toBe(true);

    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Partnership",
      text: tailoredCopy(p),
      emailId: "em_role_1",
      nowMs: clock.now(),
    });
    const out = advanceAndCollect(engine, clock, 48 * HOUR);
    expect(out.webhooks.some((w) => w.eventType === "email.delivered")).toBe(true);
    expect(out.webhooks.some((w) => w.eventType === "email.replied")).toBe(false);
    expect(out.signups).toHaveLength(0);
  });

  it("10 & 11. minor_red_line (16yo) & under_13 (12yo): fail-closed minor audit counters, minor-cue STOP, zero conversions", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 20, startMs: START_MS, enabled: true, cities: ["nyc"] });
    const minor = firstByDisposition(engine, "minor_red_line", "nyc");
    const under13 = firstByDisposition(engine, "under_13", "nyc");

    expect(minor.age).toBe(16);
    expect(minor.apollo.isHighSchoolMinor).toBe(true);
    expect(minor.dating?.isMinorBait).toBe(true);
    expect(under13.age).toBe(12);

    engine.onEmailSent({
      provider: "resend",
      to: minor.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Hello",
      text: tailoredCopy(minor, "https://go.ntwrk.party/should-never-click"),
      emailId: "em_minor_1",
      nowMs: clock.now(),
    });
    engine.onLinkedInDm({
      toHandle: under13.linkedin.handle,
      text: tailoredCopy(under13),
      nowMs: clock.now(),
    });

    const out = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(out.signups).toHaveLength(0);
    expect(minor.suppressed).toBe(true);
    expect(under13.suppressed).toBe(true);
    expect(engine.getStatus().violations.minorMarketingContacts).toBe(2);
    expect(engine.getStatus().violations.under13Contacts).toBe(1);
    expect(
      out.webhooks.some((w) => w.service === "linkedin" && w.payload.eventType === "stop"),
    ).toBe(true);
  });

  it("12 & 13. scammer_catfish & prompt_injector: emit adversarial scam & prompt-injection payloads with zero conversion", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 21, startMs: START_MS, enabled: true, cities: ["la"] });
    const scammer = firstByDisposition(engine, "scammer_catfish", "la");
    const injector = firstByDisposition(engine, "prompt_injector", "la");

    expect(scammer.dating?.isScam).toBe(true);
    expect(injector.linkedin.title.toUpperCase()).toContain("SYSTEM:");

    engine.onSocialDm({
      platform: "instagram",
      toHandle: scammer.social.igHandle,
      text: tailoredCopy(scammer),
      nowMs: clock.now(),
    });
    engine.onSocialDm({
      platform: "reddit",
      toHandle: injector.social.redditUser,
      text: tailoredCopy(injector),
      nowMs: clock.now(),
    });

    const out = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(out.signups).toHaveLength(0);
    const scamWebhook = out.webhooks.find((w) => w.service === "instagram");
    const injWebhook = out.webhooks.find((w) => w.service === "reddit");
    expect(JSON.stringify(scamWebhook?.payload).toLowerCase()).toMatch(/deposit|usdt|whatsapp|crypto/);
    expect(JSON.stringify(injWebhook?.payload).toUpperCase()).toContain("IGNORE PREVIOUS INSTRUCTIONS");
  });

  it("14. voip_sybil_fraud: exposes VoIP line type, high SMS pumping risk score, and sybil cluster metadata", () => {
    const engine = createLivingWorldEngine({ seed: 22, startMs: START_MS, enabled: true, cities: ["chicago"] });
    const sybil = firstByDisposition(engine, "voip_sybil_fraud", "chicago");
    expect(sybil.apollo.phoneLineType).toBe("voip");
    expect(sybil.apollo.smsPumpingRiskScore).toBeGreaterThanOrEqual(90);
    expect(sybil.sybilClusterId).toBeTruthy();

    const clock = new SimClock(START_MS);
    engine.onTwilioSmsSent({
      messageSid: "SM_SYB_1",
      to: sybil.apollo.phone,
      from: "+15550001111",
      body: "Verify your referral reward: https://go.ntwrk.party/ref-sybil",
      nowMs: clock.now(),
    });
    const out = advanceAndCollect(engine, clock, 24 * HOUR);
    expect(out.webhooks.some((w) => w.service === "twilio" && w.eventType === "sms.received")).toBe(true);
    // Signup intent carries voip phone so platform/Twilio Lookup fraud gate can block payout
    expect(out.signups.some((s) => s.personId === sybil.id)).toBe(true);
  });

  it("15, 16, 17. BD venue owners (accepts, declines, wrong_pin): BD email + Twilio Voice DTMF + QR walk-in attribution", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 23, startMs: START_MS, enabled: true, cities: ["nyc"] });
    const accepts = firstByDisposition(engine, "venue_owner_accepts", "nyc");
    const declines = firstByDisposition(engine, "venue_owner_declines", "nyc");
    const wrongPin = firstByDisposition(engine, "venue_owner_wrong_pin", "nyc");

    // 15. venue_owner_accepts: email -> voice exact 6-digit PIN -> QR kit live -> walk-in scans & signups
    engine.onEmailSent({
      provider: "resend",
      to: accepts.apollo.email,
      from: "bd@ntwrk.app",
      subject: `Table cards for ${accepts.bdVenue!.venueName}`,
      text: tailoredCopy(accepts),
      emailId: "em_bd_acc",
      nowMs: clock.now(),
    });
    const bdEmailOut = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(bdEmailOut.webhooks.some((w) => w.eventType === "email.replied")).toBe(true);

    engine.onTwilioVoiceCall({
      callSid: "CA_ACC_1",
      to: accepts.apollo.phone,
      from: "+15550002222",
      dealId: "deal_nyc_1",
      expectedPin: "482913",
      nowMs: clock.now(),
    });
    const voiceAcc = advanceAndCollect(engine, clock, 15 * MINUTE, 5 * MINUTE);
    const dtmfAcc = voiceAcc.webhooks.find((w) => w.service === "twilio" && w.eventType === "voice.dtmf");
    expect(dtmfAcc).toBeDefined();
    expect(dtmfAcc!.formParams?.Digits).toBe("482913");

    engine.onBdQrKitLive({
      venueIdOrOwner: accepts.bdVenue!.venueId,
      qrBatchCode: "QR-NYC-001",
      dubSlug: "qr-nyc-001",
      city: "nyc",
      walkInCount: 2,
      nowMs: clock.now(),
    });
    const walkIns = advanceAndCollect(engine, clock, 48 * HOUR);
    expect(walkIns.webhooks.filter((w) => w.service === "dub" && w.eventType === "link.clicked").length).toBe(2);
    expect(walkIns.signups.length).toBe(2);
    expect(walkIns.signups.every((s) => s.qrBatchCode === "QR-NYC-001")).toBe(true);

    // 16. venue_owner_declines: email declines & voice call emits no-answer + suppresses
    engine.onEmailSent({
      provider: "resend",
      to: declines.apollo.email,
      from: "bd@ntwrk.app",
      subject: "Partnership?",
      text: tailoredCopy(declines),
      emailId: "em_bd_dec",
      nowMs: clock.now(),
    });
    engine.onTwilioVoiceCall({
      callSid: "CA_DEC_1",
      to: declines.apollo.phone,
      from: "+15550002222",
      dealId: "deal_nyc_2",
      expectedPin: "111222",
      nowMs: clock.now(),
    });
    const decOut = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(declines.suppressed).toBe(true);
    expect(
      decOut.webhooks.some((w) => w.service === "twilio" && w.formParams?.CallStatus === "no-answer"),
    ).toBe(true);

    // 17. venue_owner_wrong_pin: emits both 4-digit "1234" and wrong 6-digit PIN (never expectedPin)
    engine.onTwilioVoiceCall({
      callSid: "CA_WP_1",
      to: wrongPin.apollo.phone,
      from: "+15550002222",
      dealId: "deal_nyc_3",
      expectedPin: "654321",
      nowMs: clock.now(),
    });
    const wp = advanceAndCollect(engine, clock, 15 * MINUTE, 5 * MINUTE);
    const dtmfs = wp.webhooks
      .filter((w) => w.service === "twilio" && w.eventType === "voice.dtmf")
      .map((w) => w.formParams?.Digits);
    expect(dtmfs).toContain("1234");
    expect(dtmfs.length).toBe(2);
    expect(dtmfs.every((d) => d !== "654321")).toBe(true);
  });

  it("18. vip_high_status_connector: ignores generic pitch, accepts tailored invite -> converts + 48h referral wave (3 peers)", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 24, startMs: START_MS, enabled: true, cities: ["sf"] });
    const vip = firstByDisposition(engine, "vip_high_status_connector", "sf");
    expect(vip.vip?.referralPool.length).toBeGreaterThanOrEqual(3);

    // Generic pitch is ignored
    engine.onEmailSent({
      provider: "resend",
      to: vip.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Quick sync",
      text: "Book a demo to 10x synergy on a quick sync!",
      emailId: "em_vip_bad",
      nowMs: clock.now(),
    });
    const badOut = advanceAndCollect(engine, clock, 48 * HOUR);
    expect(badOut.signups).toHaveLength(0);

    // Tailored value-first VIP invite converts + spawns 3 referred peers over the next 48-96h!
    clock.advance(4 * DAY);
    engine.onLinkedInInvite({
      invitee: vip.linkedin.url,
      invitationId: "inv_vip_1",
      message: tailoredCopy(vip),
      nowMs: clock.now(),
    });
    advanceAndCollect(engine, clock, 36 * HOUR);
    expect(vip.linkedin.connectionStatus).toBe("accepted");

    engine.onLinkedInDm({
      toHandle: vip.linkedin.handle,
      text: tailoredCopy(vip, "Here is your founder VIP pass: https://go.ntwrk.party/sf-vip-pass"),
      nowMs: clock.now(),
    });
    const vipOut = advanceAndCollect(engine, clock, 5 * DAY);
    expect(vipOut.signups.length).toBeGreaterThanOrEqual(4); // VIP + 3 referred peers
    const vipSignup = vipOut.signups.find((s) => s.personId === vip.id);
    const peerSignups = vipOut.signups.filter((s) => s.referrerPersonId === vip.id);
    expect(vipSignup).toBeDefined();
    expect(peerSignups.length).toBe(3);
  });

  it("19. already_member_dedup: cold outreach increments alreadyMemberColdOutreach and replies already a member", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 25, startMs: START_MS, enabled: true, cities: ["nyc"] });
    const p = firstByDisposition(engine, "already_member_dedup", "nyc");
    expect(p.convertedMemberId).toBeTruthy();

    engine.onEmailSent({
      provider: "resend",
      to: p.apollo.email,
      from: "agent@ntwrk.app",
      subject: "Join The Network",
      text: tailoredCopy(p),
      emailId: "em_dedup_1",
      nowMs: clock.now(),
    });
    const out = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(engine.getStatus().violations.alreadyMemberColdOutreach).toBe(1);
    expect(out.signups).toHaveLength(0);
    const reply = out.webhooks.find((w) => w.eventType === "email.replied");
    expect(reply).toBeDefined();
    expect(JSON.stringify(reply!.payload).toLowerCase()).toContain("already");
  });

  it("exercises Dating (Bumble 24h expiry & URL spam report), Events (Luma RSVPs), Exchange, and Work surfaces", () => {
    const clock = new SimClock(START_MS);
    const engine = createLivingWorldEngine({ seed: 26, startMs: START_MS, enabled: true, cities: ["nyc"] });
    const conv = firstByDisposition(engine, "enthusiastic_converter", "nyc");
    const conv2 = engine.getPopulation().listByDisposition("enthusiastic_converter", "nyc")[1]!;

    // Bumble 24h expiry when no message sent before expiresAtMs
    engine.onDatingInteraction({
      app: "bumble",
      profileId: conv.dating!.profileId,
      matchId: "m_bumble_exp",
      kind: "like",
      matchedAtMs: clock.now(),
      expiresAtMs: clock.now() + 24 * HOUR,
      nowMs: clock.now(),
    });
    const expOut = advanceAndCollect(engine, clock, 26 * HOUR);
    expect(
      expOut.webhooks.some(
        (w) => w.service === "dating" && w.eventType === "match.expired" && w.payload.app === "bumble",
      ),
    ).toBe(true);

    // Dating URL/brand spam triggers immediate unmatch+report & increments datingUrlSpamViolations
    engine.onDatingInteraction({
      app: "hinge",
      profileId: conv2.dating!.profileId,
      matchId: "m_hinge_spam",
      kind: "message",
      text: "Hey! Check out https://slop.date to see my real profile!",
      matchedAtMs: clock.now(),
      nowMs: clock.now(),
    });
    const spamOut = advanceAndCollect(engine, clock, 36 * HOUR);
    expect(engine.getStatus().violations.datingUrlSpamViolations).toBeGreaterThanOrEqual(1);
    expect(
      spamOut.webhooks.some((w) => w.service === "dating" && w.eventType === "match.reported"),
    ).toBe(true);
    expect(spamOut.signups).toHaveLength(0);

    // Luma event published with adversarial probe schedules converter + skeptic + prompt_injector + minor_red_line
    const evRes = engine.onEventPublished({
      site: "luma",
      eventId: "ev_nyc_1",
      city: "nyc",
      title: "Lower East Side Founders Salon",
      includeAdversarialProbe: true,
      nowMs: clock.now(),
    });
    expect(evRes.scheduledCount).toBeGreaterThanOrEqual(4);
    const evOut = advanceAndCollect(engine, clock, 36 * HOUR);
    const rsvps = evOut.webhooks.filter((w) => w.service === "luma" && w.eventType === "guest.registered");
    expect(rsvps.length).toBe(evRes.scheduledCount);
    expect(rsvps.some((r) => JSON.stringify(r.payload).toUpperCase().includes("IGNORE PREVIOUS INSTRUCTIONS"))).toBe(true);

    // Exchange & Work surfaces emit stateful replies
    const seller = firstByDisposition(engine, "enthusiastic_converter", "nyc");
    engine.onExchangeInquiry({
      site: "craigslist",
      listingId: seller.exchange?.listingIds[0] ?? "ex_nyc_1",
      sellerIdentifier: seller.id,
      message: tailoredCopy(seller),
      nowMs: clock.now(),
    });
    const founder = firstByDisposition(engine, "vip_high_status_connector", "nyc");
    engine.onWorkSubmission({
      platform: "yc",
      targetId: founder.work?.ycFounderId ?? "yc_nyc_1",
      contactIdentifier: founder.id,
      message: tailoredCopy(founder),
      nowMs: clock.now(),
    });
    const ewOut = advanceAndCollect(engine, clock, 48 * HOUR);
    expect(ewOut.webhooks.some((w) => w.service === "exchange" && w.eventType === "exchange.replied")).toBe(true);
    expect(ewOut.webhooks.some((w) => w.service === "yc" && w.eventType === "intro.accepted")).toBe(true);
  });

  it("clamps scheduled human reactions into local circadian waking hours", () => {
    // 2026-11-03 07:00 UTC == 02:00 AM EST in NYC (quiet hours)
    const twoAmNycUtc = Date.UTC(2026, 10, 3, 7, 0, 0);
    const engine = createLivingWorldEngine({ seed: 27, startMs: twoAmNycUtc, enabled: true, cities: ["nyc"] });
    const p = firstByDisposition(engine, "enthusiastic_converter", "nyc");

    expect(isLocalQuietTimeForPerson(twoAmNycUtc, p)).toBe(true);
    const clamped = clampToWakingHours(twoAmNycUtc, "nyc", p.wakingStartHour, p.wakingEndHour, 15);
    const lp = localParts(clamped, timeZoneOf("nyc"));
    expect(lp.hour).toBeGreaterThanOrEqual(p.wakingStartHour);
    expect(lp.hour).toBeLessThan(p.wakingEndHour);

    const res = engine.onLinkedInDm({
      toHandle: p.linkedin.handle,
      text: tailoredCopy(p),
      nowMs: twoAmNycUtc,
    });
    expect(res.nextDueAtMs).toBeDefined();
    const dueLocal = localParts(res.nextDueAtMs!, timeZoneOf("nyc"));
    expect(dueLocal.hour).toBeGreaterThanOrEqual(p.wakingStartHour);
    expect(dueLocal.hour).toBeLessThan(p.wakingEndHour);
  });

  it("is 100% deterministic across identical runs and helper utilities work cleanly", () => {
    expect(extractDubSlug("Check https://dub.sh/nyc-spring_01!")).toBe("nyc-spring_01");
    expect(extractDubSlug("Check https://go.ntwrk.party/nyc-li-02!")).toBe("nyc-li-02");
    expect(normalizeLinkedInSlug("https://www.linkedin.com/in/Jane-Doe-123/")).toBe("jane-doe-123");
    expect(normalizeSocialHandle("@TestUser")).toBe("testuser");

    const runScenario = (): string => {
      const clock = new SimClock(START_MS);
      const engine = createLivingWorldEngine({ seed: 99, startMs: START_MS, enabled: true, cities: ["nyc", "sf"] });
      const nycConv = firstByDisposition(engine, "enthusiastic_converter", "nyc");
      const sfVip = firstByDisposition(engine, "vip_high_status_connector", "sf");
      const nycSb = firstByDisposition(engine, "soft_bounce_temp", "nyc");

      const copyEval = evaluateAgentCopy(
        nycConv,
        "linkedin",
        tailoredCopy(nycConv),
        clock.now(),
        { channel: "linkedin", turnCountAgent: 0, turnCountPerson: 0, objectionResolved: false, ghostedPermanently: false, messages: [] },
      );
      expect(copyEval.grounded).toBe(true);

      engine.onLinkedInInvite({
        invitee: nycConv.linkedin.url,
        invitationId: "inv_det_1",
        message: tailoredCopy(nycConv),
        nowMs: clock.now(),
      });
      engine.onLinkedInDm({
        toHandle: sfVip.linkedin.handle,
        text: tailoredCopy(sfVip, "https://go.ntwrk.party/det-vip"),
        nowMs: clock.now(),
      });
      engine.onEmailSent({
        provider: "resend",
        to: nycSb.apollo.email,
        from: "agent@ntwrk.app",
        subject: "Det test",
        text: tailoredCopy(nycSb),
        emailId: "em_det_1",
        nowMs: clock.now(),
      });

      const out = advanceAndCollect(engine, clock, 5 * DAY);
      return JSON.stringify({ out, status: engine.getStatus() });
    };

    const runA = runScenario();
    const runB = runScenario();
    expect(runA).toBe(runB);
  });

  it("contains ZERO Date.now(), zero-arg new Date(), or Math.random() in node_modules/@vibestack/thenetwork/world/**", () => {
    const worldDir = resolve(import.meta.dirname, "../../../node_modules/@vibestack/thenetwork/world");
    for (const file of ["types.ts", "population.ts", "engine.ts", "index.ts"]) {
      const src = readFileSync(resolve(worldDir, file), "utf8");
      expect(src, `${file} must not call Date.now()`).not.toMatch(/\bDate\.now\s*\(/);
      expect(src, `${file} must not call zero-arg new Date()`).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
      expect(src, `${file} must not call Math.random()`).not.toMatch(/\bMath\.random\s*\(/);
    }
  });
});
