import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ALL_SEED_VENUES, HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { seedCity } from "../db/city-seed.ts";
import { NetworkService } from "../service/service.ts";

const T = 60_000;
const WED_14_NYC = Date.UTC(2026, 9, 14, 18, 0, 0);

// spec/externalEventBridge.md, "Cancel when the anchor drops or when quorum stays too low at 24 hours
// before start". The T-24h sweep cancels its events on Luma or Meetup too. An event cancelled because its
// only anchor left the app gets the same status (cancelled_no_anchor) and must also be cancelled there, or
// external guests still see a live event page.
describe.skipIf(!pgAvailable)("external event cancelled by an anchor leave is cancelled on the provider", () => {
  let dbUrl = "";
  let sql!: SQL;

  beforeAll(async () => {
    dbUrl = await migratedDb("ext_event_anchor_leave_provider_cancel");
    sql = new SQL({ url: dbUrl, max: 6 });
    await seedCity(sql, "nyc");
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  }, T);

  const cases = [
    { platform: "luma" as const, externalId: "evt-luma-anchor-1", phone: "+12125550191", attendeePhone: "+12125550192", cancel: "anchor leaves" as const },
    { platform: "meetup" as const, externalId: "evt-meetup-anchor-1", phone: "+12125550193", attendeePhone: "+12125550194", cancel: "anchor leaves" as const },
    // Control: the T-24h low-quorum cancel of the same kind of event already reaches the provider on develop.
    { platform: "luma" as const, externalId: "evt-luma-quorum-1", phone: "+12125550195", attendeePhone: "+12125550196", cancel: "T-24h low quorum" as const },
  ];

  for (const c of cases) {
    test(`${c.cancel}: the cancelled ${c.platform} event is cancelled on ${c.platform}`, async () => {
      const calls: { url: string; body: string }[] = [];
      const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = typeof init?.body === "string" ? init.body : "";
        calls.push({ url, body });
        if (url.endsWith("/v1/events/cancel/request")) return Response.json({ cancellation_token: "tok-1" });
        if (url.endsWith("/v1/events/cancel")) return Response.json({ ok: true });
        if (body.includes("cancelEvent")) return Response.json({ data: { cancelEvent: { event: { id: c.externalId }, errors: [] } } });
        return Response.json({});
      }) as typeof fetch;
      const clock = new SimClock(WED_14_NYC);
      const svc = new NetworkService({
        url: dbUrl,
        clock,
        env: { PLATFORM_ENV: "dev", LUMA_API_KEY: "luma-test-key", MEETUP_OAUTH_ACCESS_TOKEN: "meetup-test-token" },
        networks: [{ id: "friendship:nyc" }],
        reviewJudge: simulatedServiceJudge({ exceptions: true }),
        externalEventFetch: fetchStub,
        log: () => {},
      });
      await svc.start();
      try {
        const join = (e164: string, firstName: string, age: number) => svc.accounts.join(APPS.friendship, { e164, personId: null }, {
          firstName, age, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
        });
        const anchor = await join(c.phone, "Eva", 28);
        const attendee = await join(c.attendeePhone, "Dan", 29);
        expect(anchor.ok && attendee.ok).toBe(true);
        if (!anchor.ok || !attendee.ok) return;
        const venue = ALL_SEED_VENUES.find(v => v.city === "nyc" && v.walkInGroupCapacity >= 8)!;
        await svc.meetup.upsertVenue(venue);
        const startAt = clock.now() + (c.cancel === "anchor leaves" ? 72 : 30) * HOUR;
        const id = `ev-${c.externalId}`;
        await svc.meetup.upsertExternalEvent({
          id,
          city: "nyc",
          appId: "friendship",
          source: "host_native",
          platform: c.platform,
          externalEventId: c.externalId,
          title: "East Village Board Games",
          venueId: venue.id,
          startAt,
          endAt: startAt + 2 * HOUR,
          anchorMemberId: anchor.membership.memberId,
          confirmedNetworkAnchors: 1,
          confirmedNetworkTotal: 2,
          approvedExternalCap: 4,
          externalCrowdDisclosed: true,
          reviewApproved: true,
          status: "draft",
        });
        const pub = await svc.meetup.publishExternalEvent("friendship", id, clock.now());
        expect(pub.ok).toBe(true);
        await svc.meetup.upsertMeetupArrival("friendship", {
          opportunityId: id,
          memberId: attendee.membership.memberId,
          state: "en_route",
          updatedAt: clock.now(),
        });
        calls.length = 0;

        if (c.cancel === "anchor leaves") {
          const person = await svc.accounts.personFor(c.phone);
          expect(await svc.accounts.leave(APPS.friendship, { e164: c.phone, personId: person!.id })).toBe(true);
          // The hourly T-24h sweep runs too; it only looks at published events, so it cannot repair this.
          clock.advance(HOUR);
        } else {
          clock.advance(7 * HOUR);
        }
        await svc.runExternalEventT24QuorumHook();

        const [event] = await sql<{ status: string }[]>`select status from platform.external_events where id = ${id}`;
        const providerCancels = calls.filter(x => c.platform === "luma"
          ? x.url.endsWith("/v1/events/cancel") && x.body.includes(c.externalId)
          : x.body.includes("cancelEvent") && x.body.includes(c.externalId)).length;
        expect({ status: event?.status, providerCancels }).toEqual({
          status: c.cancel === "anchor leaves" ? "cancelled_no_anchor" : "cancelled_low_quorum",
          providerCancels: 1,
        });
      } finally {
        await svc.close();
      }
    }, T);
  }
});
