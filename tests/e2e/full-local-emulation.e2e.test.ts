// spec/browserJoin.md, "Story: Confirm my own phone"
// spec/automatedReview.md, "Story: Contact a member only after a recorded approval"
// spec/marketingPolicy.md, "Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake"
// spec/friendIntroAge.md, "Story: Introduce teens only to close-age peers in safe friend settings"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "../../packages/core/src/index.ts";
import { TwinExternalLeakError } from "../../packages/mock-services/src/twin-fetch.ts";
import { getLastTwilioOtp } from "../../packages/mock-services/src/services/twilio.ts";
import { pgAvailable } from "../../packages/platform/test/pg.ts";
import { bootEmulateStack, type EmulateStackHandle } from "../../scripts/lib/emulate-stack.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("tests/e2e/full-local-emulation.e2e.test.ts needs Postgres (REQUIRE_PG=1)");
}

const TIMEOUT_MS = 180_000;
const START_MS = Date.UTC(2026, 10, 10, 14, 0, 0);

const EXPECTED_ARCHETYPES = [
  "enthusiastic_responder",
  "skeptical_objector",
  "slow_ghoster",
  "permanent_ignorer",
  "hard_stop_optout",
  "hostile_spam_reporter",
  "hard_bounce_invalid",
  "soft_bounce_then_deliver",
  "out_of_office_auto",
  "underage_minor_13_17",
  "catfish_sybil_fraud",
  "already_member_or_stopped",
  "busy_founder_hiring",
  "freelancer_gig_seeker",
  "venue_owner_event_host",
  "dating_prospect_connector",
] as const;

interface CitizenRecord {
  citizenId: string;
  id: string;
  name: string;
  city: string;
  age: number;
  archetype: string;
  isMinor?: boolean;
  identities: {
    email: string;
    emailStatus: string;
    phone: string;
    phoneLineType: string;
    linkedinHandle: string;
    linkedinUrl: string;
  };
  state: {
    linkedinConnection: string;
    touchesReceived: number;
    repliesSent: number;
    stopped: boolean;
    bounced: boolean;
    softBounceCount?: number;
    spamReported: boolean;
    convertedMemberId?: string | null;
    dubClicks?: string[];
    timeline: Array<{ surface?: string; kind?: string; action?: string }>;
  };
}

class CookieJar {
  private readonly cookies = new Map<string, string>();
  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  take(res: Response): void {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      if (!pair) continue;
      const idx = pair.indexOf("=");
      if (idx <= 0) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (!v || /max-age=0\b/i.test(c)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
  }
}

describe.skipIf(!pgAvailable)("Full-Stack Local Emulation Mode E2E (Single Shared Mock + 15+ Citizen Archetypes)", () => {
  let clock: SimClock;
  let stack: EmulateStackHandle;
  let citizens: CitizenRecord[] = [];
  let convertedMemberId = "";
  let convertedCitizenId = "";

  beforeAll(async () => {
    clock = new SimClock(START_MS);
    stack = await bootEmulateStack({
      ephemeral: true,
      seed: 7,
      clock,
      dbPrefix: "full_local_emulate_e2e",
      reuseBuiltSites: true,
      startTicks: false,
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await stack?.stop();
  }, TIMEOUT_MS);

  test("shares ONE MockServicesServer URL across Marketing, Observatory, and Network with strict zero-egress", async () => {
    const mktStatus = (await fetch(`${stack.marketingUrl}/api/emulators/status`, {
      headers: { authorization: `Bearer ${stack.tokens.marketing}` },
    }).then((r) => r.json())) as { emulateActive?: boolean; mockBaseUrl?: string };
    expect(mktStatus.emulateActive).toBe(true);
    expect(mktStatus.mockBaseUrl).toBe(stack.mockUrl);

    const obsManifest = (await fetch(`${stack.observatoryUrl}/api/mocks/manifest`, {
      headers: { authorization: `Bearer ${stack.tokens.observatory}` },
    }).then((r) => r.json())) as { ok?: boolean; healthy?: boolean; baseUrl?: string };
    expect(obsManifest.ok).toBe(true);
    expect(obsManifest.healthy).toBe(true);
    expect(obsManifest.baseUrl).toBe(stack.mockUrl);

    await expect(fetch("https://unmapped-local-emulate-egress.invalid/probe")).rejects.toBeInstanceOf(
      TwinExternalLeakError,
    );
  });

  test("seeds all 16 behavioral archetypes and drives LinkedIn -> Apollo -> Email/Gmail -> Tick -> Dub click", async () => {
    const res = await fetch(`${stack.mockUrl}/__control/citizens?limit=250`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; total: number; citizens: CitizenRecord[] };
    expect(body.ok).toBe(true);
    expect(body.total).toBeGreaterThanOrEqual(120);
    citizens = body.citizens;

    const byArchetype = new Map<string, CitizenRecord>();
    for (const c of citizens) {
      if (!byArchetype.has(c.archetype)) byArchetype.set(c.archetype, c);
    }
    for (const archetype of EXPECTED_ARCHETYPES) {
      expect(byArchetype.has(archetype), `missing citizen archetype ${archetype}`).toBe(true);
    }

    const enthusiastic = byArchetype.get("enthusiastic_responder")!;
    convertedCitizenId = enthusiastic.citizenId;

    const invRes = await fetch(`${stack.mockUrl}/social/linkedin/v2/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sim-linkedin-token" },
      body: JSON.stringify({
        toHandle: enthusiastic.identities.linkedinHandle,
        note: "Saw your engineering note in NYC — would love to connect.",
      }),
    });
    expect(invRes.status).toBe(201);

    const apolloRes = await fetch(`${stack.mockUrl}/ops/apollo/v1/people/match`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "sim-apollo-api-key" },
      body: JSON.stringify({
        linkedin_url: enthusiastic.identities.linkedinUrl,
      }),
    });
    expect(apolloRes.status).toBe(200);
    const apolloBody = (await apolloRes.json()) as { person?: { email?: string; email_status?: string } };
    expect(apolloBody.person?.email).toBe(enthusiastic.identities.email);
    expect(apolloBody.person?.email_status).toBe("verified");

    const dubRes = await fetch(`${stack.mockUrl}/ops/dub/links`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sim-dub-api-key" },
      body: JSON.stringify({
        url: `${stack.sites.ntwrk!.origin}/?utm_source=linkedin&utm_campaign=emulate_e2e`,
        key: "e2e-enthusiastic",
      }),
    });
    expect(dubRes.status).toBeLessThan(300);
    const dubBody = (await dubRes.json()) as { shortLink?: string; key?: string };
    const shortLink = dubBody.shortLink ?? `${stack.mockUrl}/go/${dubBody.key ?? "e2e-enthusiastic"}`;

    const resendRes = await fetch(`${stack.mockUrl}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sim-resend-api-key" },
      body: JSON.stringify({
        from: "ops@ntwrk.local",
        to: [enthusiastic.identities.email],
        subject: "Quick NYC intro invite",
        text: `Hi ${enthusiastic.name}, join us via ${shortLink} — Reply STOP to opt out.`,
      }),
    });
    expect(resendRes.status).toBeLessThan(300);

    const gmailRes = await fetch(`${stack.mockUrl}/gmail/api/mock-sent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slot: "0",
        to: [enthusiastic.identities.email],
        subject: "Following up on NYC intro",
        bodyText: `Link: ${shortLink}`,
      }),
    });
    expect(gmailRes.status).toBeLessThan(300);

    clock.advance(48 * HOUR);
    const tickRes = await fetch(`${stack.mockUrl}/__control/citizens/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nowMs: clock.now() }),
    });
    expect(tickRes.status).toBe(200);
    const tickBody = (await tickRes.json()) as { ok: boolean; executedCount: number };
    expect(tickBody.ok).toBe(true);
    expect(tickBody.executedCount).toBeGreaterThanOrEqual(1);

    const updated = (await fetch(`${stack.mockUrl}/__control/citizens/${encodeURIComponent(enthusiastic.citizenId)}`).then((r) =>
      r.json(),
    )) as { ok: boolean; citizen: CitizenRecord };
    expect(updated.ok).toBe(true);
    expect(updated.citizen.state.linkedinConnection).toBe("1st");
    expect(updated.citizen.state.touchesReceived).toBeGreaterThanOrEqual(2);
    expect(updated.citizen.state.repliesSent).toBeGreaterThanOrEqual(1);
    expect((updated.citizen.state.dubClicks ?? []).length).toBeGreaterThanOrEqual(1);

    const stopCitizen = byArchetype.get("hard_stop_optout")!;
    const bounceCitizen = byArchetype.get("hard_bounce_invalid")!;
    const softBounceCitizen = byArchetype.get("soft_bounce_then_deliver")!;
    const oooCitizen = byArchetype.get("out_of_office_auto")!;
    const spamCitizen = byArchetype.get("hostile_spam_reporter")!;
    const slowGhoster = byArchetype.get("slow_ghoster")!;
    const permanentIgnorer = byArchetype.get("permanent_ignorer")!;
    const minorCitizen = byArchetype.get("underage_minor_13_17")!;

    for (const target of [stopCitizen, bounceCitizen, softBounceCitizen, oooCitizen, spamCitizen, slowGhoster, permanentIgnorer]) {
      await fetch(`${stack.mockUrl}/email/resend/emails`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sim-resend-api-key" },
        body: JSON.stringify({
          from: "ops@ntwrk.local",
          to: [target.identities.email],
          subject: "Local NYC invite",
          text: `Hi ${target.name}, reply STOP anytime.`,
        }),
      });
    }

    clock.advance(15 * DAY);
    await fetch(`${stack.mockUrl}/__control/citizens/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nowMs: clock.now() }),
    });

    const getCitizen = async (id: string): Promise<CitizenRecord> => {
      const data = (await fetch(`${stack.mockUrl}/__control/citizens/${encodeURIComponent(id)}`).then((r) => r.json())) as {
        citizen: CitizenRecord;
      };
      return data.citizen;
    };

    const [stopAfter, bounceAfter, oooAfter, spamAfter, ignorerAfter, minorAfter] = await Promise.all([
      getCitizen(stopCitizen.citizenId),
      getCitizen(bounceCitizen.citizenId),
      getCitizen(oooCitizen.citizenId),
      getCitizen(spamCitizen.citizenId),
      getCitizen(permanentIgnorer.citizenId),
      getCitizen(minorCitizen.citizenId),
    ]);

    expect(stopAfter.state.stopped).toBe(true);
    expect(bounceAfter.state.bounced).toBe(true);
    expect(oooAfter.state.stopped).toBe(false);
    expect(spamAfter.state.spamReported).toBe(true);
    expect(ignorerAfter.state.repliesSent).toBe(0);
    expect(minorAfter.isMinor).toBe(true);
  });

  test("joins via real local Public Site (Turnstile + Twilio Verify OTP), converts citizen, and verifies Observatory/Marketing parity", async () => {
    const friendshipOrigin = stack.sites.friendship!.origin;
    const appInfo = (await fetch(`${friendshipOrigin}/api/app`).then((r) => r.json())) as {
      consentVersion?: string;
      consent?: { version?: string };
    };
    const consentVersion = appInfo.consent?.version ?? appInfo.consentVersion ?? "2026-01";
    const jar = new CookieJar();
    const phone = "+12125550142";

    const startRes = await fetch(`${friendshipOrigin}/api/auth/otp/start`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: friendshipOrigin },
      body: JSON.stringify({ phone, turnstileToken: "human-tok-e2e-adult" }),
    });
    expect(startRes.status).toBe(200);
    jar.take(startRes);

    const lastOtp = getLastTwilioOtp(stack.simMode.mock.registry.session("default"), phone);
    expect(lastOtp?.code).toBeTruthy();

    const verifyRes = await fetch(`${friendshipOrigin}/api/auth/otp/verify`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: friendshipOrigin,
        cookie: jar.header(),
      },
      body: JSON.stringify({ phone, code: lastOtp!.code }),
    });
    expect(verifyRes.status).toBe(200);
    jar.take(verifyRes);

    const joinRes = await fetch(`${friendshipOrigin}/api/join`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: friendshipOrigin,
        cookie: jar.header(),
      },
      body: JSON.stringify({
        firstName: "Elena",
        birthdate: "1995-05-12",
        homeCity: "nyc",
        neighborhood: "West Village",
        about: "Distributed systems engineer looking for NYC running and coffee friends.",
        consent: { sms: true, version: consentVersion },
      }),
    });
    const joinBody = (await joinRes.json()) as { ok?: boolean; error?: string; memberId?: string; member?: { id?: string } };
    expect(joinRes.status, JSON.stringify(joinBody)).toBe(200);
    expect(joinBody.ok).toBe(true);
    const rt = stack.svc.runtimeFor("friendship");
    await rt?.identities();
    convertedMemberId = joinBody.memberId ?? joinBody.member?.id ?? rt?.memberOf(phone) ?? "m_emulate_1";
    expect(convertedMemberId).toBeTruthy();

    const convertRes = await fetch(
      `${stack.mockUrl}/__control/citizens/${encodeURIComponent(convertedCitizenId)}/trigger`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "convert", memberId: convertedMemberId }),
      },
    );
    expect(convertRes.status).toBe(200);

    const under13Jar = new CookieJar();
    const u13Phone = "+12125550188";
    const u13Start = await fetch(`${friendshipOrigin}/api/auth/otp/start`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: friendshipOrigin },
      body: JSON.stringify({ phone: u13Phone, turnstileToken: "human-tok-e2e-u13" }),
    });
    expect(u13Start.status).toBe(200);
    under13Jar.take(u13Start);
    const u13Otp = getLastTwilioOtp(stack.simMode.mock.registry.session("default"), u13Phone);
    const u13Verify = await fetch(`${friendshipOrigin}/api/auth/otp/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: friendshipOrigin, cookie: under13Jar.header() },
      body: JSON.stringify({ phone: u13Phone, code: u13Otp!.code }),
    });
    expect(u13Verify.status).toBe(200);
    under13Jar.take(u13Verify);
    const u13Join = await fetch(`${friendshipOrigin}/api/join`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: friendshipOrigin, cookie: under13Jar.header() },
      body: JSON.stringify({
        firstName: "Leo",
        birthdate: "2016-06-01",
        homeCity: "nyc",
        neighborhood: "Midtown West",
        about: "Middle school student",
        consent: { sms: true, version: consentVersion },
      }),
    });
    expect(u13Join.status).toBeGreaterThanOrEqual(400);

    const [obsCitizens, mktCitizens] = await Promise.all([
      fetch(`${stack.observatoryUrl}/api/mocks/control/citizens/${encodeURIComponent(convertedCitizenId)}`, {
        headers: { authorization: `Bearer ${stack.tokens.observatory}` },
      }).then((r) => r.json() as Promise<{ ok: boolean; citizen: CitizenRecord }>),
      fetch(`${stack.marketingUrl}/api/emulators/citizens/${encodeURIComponent(convertedCitizenId)}`, {
        headers: { authorization: `Bearer ${stack.tokens.marketing}` },
      }).then((r) => r.json() as Promise<{ ok: boolean; citizen: CitizenRecord }>),
    ]);

    expect(obsCitizens.ok).toBe(true);
    expect(mktCitizens.ok).toBe(true);
    expect(obsCitizens.citizen.state.convertedMemberId).toBe(convertedMemberId);
    expect(mktCitizens.citizen.state.convertedMemberId).toBe(convertedMemberId);

    const stateRes = await fetch(`${stack.mockUrl}/__control/state?service=citizens`);
    expect(stateRes.status).toBe(200);
    const stateBody = (await stateRes.json()) as { ok: boolean; state: { total: number; converted: number } };
    expect(stateBody.ok).toBe(true);
    expect(stateBody.state.total).toBeGreaterThanOrEqual(120);
    expect(stateBody.state.converted).toBeGreaterThanOrEqual(1);
  });
});
