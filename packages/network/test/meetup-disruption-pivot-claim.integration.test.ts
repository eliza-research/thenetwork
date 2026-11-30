import { expect, test } from "vitest";
import { DAY, MINUTE, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { meetupPivotDeliveryPrefix } from "../src/network.ts";
import { Mini, type Spec } from "./mini.ts";

const START_MS = Date.UTC(2026, 10, 17, 20);

test.skipIf(!pgAvailable).each([
  { name: "closed in phase", claimAt: START_MS + 20 * MINUTE, sent: true, closed: true },
  { name: "closed after arrival phase", claimAt: START_MS + 70 * MINUTE, sent: false, closed: true },
  { name: "full in phase", claimAt: START_MS + 20 * MINUTE, sent: true, closed: false },
])(
  "a fallback venue disruption pivot emits keyed reply and transactional rows checked on real Postgres ($name)", async scenario => {
    const url = await migratedDb("meetup_disruption_pivot_claim");
    const clock = new SimClock(START_MS - 45 * MINUTE);
    const app = APPS.ntwrk;
    const appRuntime = "ntwrk:sf";
    const people = [
      { name: "Iris Park", e164: "+14155550981" },
      { name: "Owen Cruz", e164: "+14155550982" },
    ];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+14155550980", clock, log: () => {}, provider: {
      kind: "sim", send: async request => {
        calls.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    } });
    const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
      env: { PLATFORM_ENV: "dev" }, network: { plans: false, growth: false, engine: { cities: ["sf"] } } });
    try {
      await service.start();
      const rt = service.runtimes.get(appRuntime)!;
      const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
      const members: Spec[] = [];
      for (const { name, e164 } of people) {
        const invite = await service.accounts.invite(app, e164);
        if (!invite) throw new Error("Fixture invite was missing");
        const joined = await service.accounts.join(app, { e164, personId: invite.personId }, { firstName: name, age: 30, homeCity: "sf", consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error(`Fixture join was refused: ${joined.error}`);
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        members.push({ id: joined.membership.memberId, name, age: 30, area: "Mission", interests: ["coffee", "books"], skills: ["writing"], quietHours: [23, 7] });
        await adapter.engaged(e164);
      }
      const ids = members.map(m => m.id) as [string, string];
      const fixture = new Mini(members, { app: app.id, city: "sf", engine: { cities: ["sf"] }, arrivalBriefs: true });
      for (const m of fixture.members) m.homeCity = "sf";
      for (const p of fixture.presence) p.city = "sf";
      fixture.clock.set(START_MS - 3 * DAY);
      fixture.verify(...ids);
      await fixture.onboard(...ids);
      const oppId = fixture.propose(ids, { category: "social", objective: "Morning coffee chat" });
      await fixture.runUntil(() => fixture.net.opps.has(oppId), 2 * DAY);
      await fixture.answerProbes(ids);
      const saved = fixture.net.exportState();
      const opp = saved.opps.find(o => o.id === oppId)!;
      expect(opp.stage).toBe("scheduled");
      const primary = fixture.net.venues.getVenue(opp.venueId!);
      const backup = fixture.net.venues.getVenue(opp.backupVenueId!);
      if (!primary || !backup) throw new Error("Fixture booking needs a primary and backup venue");
      await service.meetup.upsertVenue(primary);
      await service.meetup.upsertVenue(backup);
      expect((await service.meetup.listVenues("sf", "active")).some(venue => venue.id === primary.id)).toBe(true);
      expect(opp.backupVenueId).toBeDefined();
      const expectedPrefix = `${meetupPivotDeliveryPrefix}${encodeURIComponent(opp.backupVenueId!)}:`;
      opp.meetingAt = START_MS;
      const meetup = saved.meetups!.meetups.find(m => m.meetupId === oppId)!;
      meetup.startMs = START_MS;
      meetup.backupVenueId = undefined;

      await adapter.queue.setLineSafety("review");
      const queued: { id: string; kind: string; memberId: string }[] = [];
      await rt.unitOfWork(async net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps, meetups: saved.meetups });
        const inbound = { id: "disrupt-claim-1", member_id: ids[0], direction: "inbound", channel: "imessage",
          body: scenario.closed ? "The cafe is closed today!" : "This cafe is completely packed, no tables left!",
          status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(clock.now()) };
        rt.unit.inbound = inbound;
        rt.replyingTo = ids[0];
        try {
          await net.onInbound({
            id: inbound.id, memberId: ids[0], body: inbound.body,
            ts: clock.now(), channel: "imessage",
          });
        } finally {
          rt.replyingTo = undefined;
        }
        for (const send of rt.unit.sends) {
          if (send.oppId === oppId && send.id.startsWith(expectedPrefix)) {
            queued.push({ id: send.id, kind: send.kind, memberId: send.memberId });
          }
        }
      });

      const replyRow = queued.find(item => item.memberId === ids[0]);
      const peerRow = queued.find(item => item.memberId === ids[1]);
      expect(replyRow?.kind).toBe("reply");
      expect(peerRow?.kind).toBe("transactional");
      expect(await adapter.queue.statusOf(replyRow!.id)).toBe("retry_scheduled");
      expect(await adapter.queue.statusOf(peerRow!.id)).toBe("retry_scheduled");

      const runtimeVenue = await rt.readState(net => net.venues.getVenue(primary.id));
      const expectedStatus = scenario.closed ? {
        status: "suspect_closed",
        closureReports: 1,
        quarantinedUntil: clock.now() + 7 * DAY,
      } : { status: "active", closureReports: 0 };
      expect(runtimeVenue).toMatchObject(expectedStatus);
      const catalogVenue = (await service.meetup.listVenues("sf")).find(venue => venue.id === primary.id);
      expect(catalogVenue).toMatchObject(expectedStatus);

      await adapter.queue.setLineSafety(undefined);
      clock.advance(scenario.claimAt - clock.now());
      await adapter.engaged(people[0]!.e164);
      await rt.deliver();
      clock.advance(4 * MINUTE);
      await rt.deliver();
      clock.advance(4 * MINUTE);
      await rt.deliver();

      for (const item of [replyRow!, peerRow!]) {
        expect(await adapter.queue.statusOf(item.id)).toBe(scenario.sent ? "sent" : "suppressed_ineligible");
        expect(calls.filter(call => call.idempotencyKey === `tn:${item.id}`)).toHaveLength(scenario.sent ? 1 : 0);
      }
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
);
