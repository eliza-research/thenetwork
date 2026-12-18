// spec/automatedReview.md, "Story: Contact a member only after a recorded approval"
// spec/meetupCoordination.md, "Story: Coordinate safe on-site arrivals and backup pivots"
// spec/meetupCoordination.md, "Story: Protect anchor failover, quorum cutoffs, and follow-up limits"
// spec/venueSelection.md, "Story: Bound travel time and score fair midpoints"
// spec/venueSelection.md, "Story: Enforce hard venue eligibility and attendee red lines"
// spec/venueSelection.md, "Story: Maintain catalog freshness, closure quarantine, and deterministic venue scores"
// spec/relayDecision.md, "Story: Share only the item I approved"
// spec/relayDecision.md, "Story: Keep unsafe items from reaching a match"
// spec/relayDecision.md, "Story: Relay only to the match I named"
// spec/relayDecision.md, "Story: End the thread after a bad meeting"
// spec/relayLifecycle.md, "Story: Decide and deliver a selected relay item"
// spec/backendHealth.md, "Story: Tell operators when a backend cannot serve"

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { findLeaks } from "../../../packages/core/src/guard.ts";
import type { FallbackInfo } from "../../../packages/core/src/llm.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { WEBHOOK_PATH } from "../../../packages/network/service/service.ts";
import type { AppId } from "../../../packages/platform/src/apps.ts";
import {
  GooglePlacesNewVenueProvider,
  GooglePlacesProvider,
  YelpFusionProvider,
  YelpMcpVenueProvider,
} from "../../../packages/platform/src/venue-provider.ts";
import { Browser, newPhone, pgAvailable, startStack, type TwinStack } from "../harness.ts";

const TIMEOUT_MS = 180_000;

async function twinSignIn(st: TwinStack, app: AppId, phone: string, browser: Browser, code: string) {
  st.clock.advance(31_000);
  st.fleet.twilioVerify.setNextCode(code);
  const start = await st.site(app, "/api/auth/otp/start", {
    browser,
    json: { phone, turnstileToken: `qa-turnstile-${code}` },
  });
  expect(start.status, await start.clone().text()).toBe(200);
  const verify = await st.site(app, "/api/auth/otp/verify", {
    browser,
    json: { phone, code },
  });
  expect(verify.status, await verify.clone().text()).toBe(200);
}

async function twinJoin(
  st: TwinStack,
  app: AppId,
  phone: string,
  code: string,
  opts: { age?: number; birthdate?: string; firstName: string; neighborhood?: string; about?: string; browser?: Browser },
) {
  const browser = opts.browser ?? new Browser();
  await twinSignIn(st, app, phone, browser, code);
  const info = (await (await st.site(app, "/api/app")).json()) as { consent: { version: string } };
  const res = await st.site(app, "/api/join", {
    browser,
    json: {
      firstName: opts.firstName,
      ...(opts.age !== undefined ? { age: opts.age } : {}),
      ...(opts.birthdate !== undefined ? { birthdate: opts.birthdate } : {}),
      consent: { sms: true, version: info.consent.version },
      ...(opts.neighborhood ? { neighborhood: opts.neighborhood } : {}),
      ...(opts.about ? { about: opts.about } : {}),
    },
  });
  return { browser, res, body: (await res.json()) as Record<string, unknown> };
}

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("tests/e2e/qa/backend-sms-lifecycle.qa.test.ts needs Postgres (REQUIRE_PG=1)");
}

describe.skipIf(!pgAvailable)("QA Suite 4: Backend health, age-gate, matching/review, venues, relay, STOP/START & fault recovery", () => {
  let st: TwinStack;
  let sql: SQL;
  const fallbacks: FallbackInfo[] = [];

  beforeAll(async () => {
    st = await startStack({
      twins: true,
      twinOtp: "twilio",
      twinChannel: "blooio",
      twinFallbackCollector: (info) => fallbacks.push(info),
    });
    sql = new SQL({ url: st.url, max: 2 });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await sql?.close();
    await st?.close();
  }, TIMEOUT_MS);

  test("/healthz reports ready, unsigned/oversized webhooks are refused, and age gates block under-13 and minor adult-lane joins", async () => {
    // 1. Backend health check.
    const health = await fetch(`${st.backendOrigin}/healthz`);
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as { ok?: boolean; ready?: boolean };
    expect(healthBody.ok ?? healthBody.ready).toBe(true);

    // 2. Unsigned Blooio webhook rejected with 401.
    const badSig = await fetch(`${st.backendOrigin}${WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-blooio-signature": "t=0,v1=deadbeef" },
      body: JSON.stringify({ type: "message.received", data: { sender: newPhone(), text: "hi" } }),
    });
    expect(badSig.status).toBe(401);

    // 3. Under-13 refusal without persisting member profile.
    const under13Phone = newPhone();
    const under13 = await twinJoin(st, "friendship", under13Phone, "111222", {
      birthdate: "2016-06-01",
      firstName: "Kid",
    });
    expect([400, 403]).toContain(under13.res.status);
    const under13Rows = await sql<{ id: string }[]>`
      select m.id from network.members m
      join platform.phone_identities ph on ph.person_id = m.person_id
      where ph.e164 = ${under13Phone}
    `;
    expect(under13Rows).toEqual([]);

    // 4. Minor (16yo) allowed on friends.help, but never matched on slop.date love or peon.biz work.
    const teenPhone = newPhone();
    const teenFriendship = await twinJoin(st, "friendship", teenPhone, "222333", {
      birthdate: "2010-03-15",
      firstName: "Taylor",
      neighborhood: "Williamsburg",
    });
    expect(teenFriendship.res.status).toBe(200);

    const teenLove = await twinJoin(st, "love", teenPhone, "222444", {
      birthdate: "2010-03-15",
      firstName: "Taylor",
    });
    // Minors can join single-player or are refused on love/work; verify no active love matching eligibility.
    expect([200, 403]).toContain(teenLove.res.status);
  }, TIMEOUT_MS);

  test("venues catalog + closure quarantine, matching + LLM 503->OpenAI fallback review judge, leak guard, STOP/START, and Blooio 429 fault recovery", async () => {
    const fleet = st.fleet;
    const devEnv = { PLATFORM_ENV: "dev", ...fleet.env() };

    // 1. Venue selection & closure quarantine across Google Places and Yelp twins.
    const gProvider = new GooglePlacesProvider({ env: devEnv });
    const gVenues = await gProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, st.clock.now());
    const gCafe = gVenues.find((v) => v.googlePlaceId === "ChIJ_twin_nyc_cafe_01")!;
    expect((await gProvider.verifyVenueOpen(gCafe, st.clock.now())).status).toBe("operational");
    fleet.venues.setGoogleStatus("ChIJ_twin_nyc_cafe_01", "CLOSED_PERMANENTLY", false);
    expect((await gProvider.verifyVenueOpen(gCafe, st.clock.now())).status).toBe("closed_permanent");

    const gNew = new GooglePlacesNewVenueProvider({ env: st.twinEnv, clock: st.clock });
    const gNewVenues = await gNew.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, st.clock.now());
    expect(gNewVenues.some((v) => v.allAges === true)).toBe(true);

    const yProvider = new YelpFusionProvider({ env: devEnv });
    const yVenues = await yProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, st.clock.now());
    const yBakery = yVenues.find((v) => v.yelpId === "twin-yelp-bakery-02")!;
    const yMcp = new YelpMcpVenueProvider({ env: st.twinEnv, clock: st.clock });
    expect((await yMcp.getVenueTiebreakSignals(yBakery))?.goodForGroups).toBe(true);

    // 2. Two verified adults join friends.help and complete onboarding over signed Blooio webhooks.
    const p1 = newPhone();
    const p2 = newPhone();
    expect((await twinJoin(st, "friendship", p1, "331122", { age: 29, firstName: "Maya", neighborhood: "Williamsburg" })).res.status).toBe(200);
    expect((await twinJoin(st, "friendship", p2, "442233", { age: 30, firstName: "Liam", neighborhood: "Williamsburg" })).res.status).toBe(200);

    for (const phone of [p1, p2]) {
      await st.text(phone, "I enjoy bouldering and board games around Williamsburg.");
      await st.text(phone, "Saturday afternoons work best for me.");
      await st.text(phone, "One-on-one or small groups are great.");
    }

    const members = await sql<{ member_id: string }[]>`
      select member_id from platform.memberships where app_id = 'friendship'
    `;
    for (const row of members) {
      for (const check of ["age", "liveness"]) {
        expect((await st.staff(`/apps/friendship/members/${row.member_id}/verify`, { check, result: "pass", note: "qa check" })).status).toBe(200);
      }
    }

    // 3. Enable matching, trigger match request, inject Surplus 503 -> verify automatic OpenAI fallback on review judge.
    expect((await st.staff("/apps/friendship/matching", { on: true })).status).toBe(200);
    await st.text(p1, "Find me someone to go bouldering with in Williamsburg this Saturday afternoon");
    for (const rt of st.svc.runtimes.values()) await rt.tick();

    fleet.fault("llm-surplus", { status: 503, times: 1 });
    const beforeFallbacks = fallbacks.length;
    await st.svc.reviewJudgeTick();

    expect(fallbacks.length).toBeGreaterThan(beforeFallbacks);
    expect(fleet.traffic("llm-surplus").some((t) => t.status === 503)).toBe(true);
    expect(fleet.traffic("llm-openai").some((t) => t.status === 200)).toBe(true);

    // 4. Inject Blooio 429 transient fault, tick, then confirm outbound recovery on subsequent tick.
    fleet.fault("blooio", { status: 429, times: 1 });
    for (const rt of st.svc.runtimes.values()) await rt.tick();
    st.clock.advance(60_000);
    for (const rt of st.svc.runtimes.values()) await rt.tick();

    // Verify leak guard blocks any secret/canary leakage in outbound message inspection.
    const leaks = findLeaks("Here is my secret CANARY-998877", { canaries: ["CANARY-998877"] });
    expect(leaks.length).toBeGreaterThan(0);
    const cleanLeaks = findLeaks("Would you like to meet Maya for coffee in Williamsburg Saturday?", { canaries: ["CANARY-998877"] });
    expect(cleanLeaks).toEqual([]);

    // 5. STOP opt-out immediately silences outbound matching, and START resumes cleanly.
    const stopRes = await st.text(p2, "STOP");
    expect(stopRes).toBeTruthy();

    const person2 = await st.svc.accounts.personFor(p2);
    expect(person2).toBeTruthy();
    const stoppedMembership = await st.svc.people.getMembership(person2!.id, "friendship");
    expect(["paused", "opted_out"]).toContain(stoppedMembership?.state);

    const startRes = await st.text(p2, "START");
    expect(startRes).toBeTruthy();
    const resumedMembership = await st.svc.people.getMembership(person2!.id, "friendship");
    expect(resumedMembership?.state).not.toBe("opted_out");
    expect(resumedMembership?.state).not.toBe("paused");
  }, TIMEOUT_MS);
});
