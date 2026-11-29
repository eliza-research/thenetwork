import { expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { bookedReminderKey } from "../src/network.ts";
import { Mini, type Spec } from "./mini.ts";

// spec/meetingSettlement.md, "A day-before reminder has its own send window": recheck the
// window, current schedule and accepted seat when a queued reminder is claimed. The reminder
// names the venue, so a venue change after queueing makes the named schedule stale.
test.skipIf(!pgAvailable).each(["current venue", "venue swapped", "prefixed current venue", "prefixed venue swapped", "at-venue current venue", "at-venue venue swapped"] as const)(
  "a queued booked reminder rechecks the named venue (%s)", async scenario => {
    const url = await migratedDb("reminder_venue_claim");
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friends;
    const appRuntime = "friends:nyc";
    const people = [
      { name: "Ari", e164: "+12125550881" },
      { name: "Bren", e164: "+12125550882" },
    ];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550880", clock, log: () => {}, provider: {
      kind: "sim", send: async request => {
        calls.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    } });
    const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
      env: { PLATFORM_ENV: "dev" }, network: { plans: false, growth: false } });
    try {
      await service.start();
      const rt = service.runtimes.get(appRuntime)!;
      const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
      const members: Spec[] = [];
      for (const { name, e164 } of people) {
        const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error("Fixture join was refused");
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        members.push({ id: joined.membership.memberId, name, age: 30, area: "Greenpoint", interests: ["climbing"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] });
        await adapter.engaged(e164);
      }
      const ids = members.map(m => m.id) as [string, string];
      const peer = ids[1];
      const now = clock.now();
      const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(...ids);
      await fixture.onboard(...ids);
      const oppId = fixture.propose([ids[0], ids[1]]);
      await fixture.answerProbes([ids[0], ids[1]]);
      const saved = fixture.net.exportState();
      const opp = saved.opps.find(o => o.id === oppId)!;
      expect(opp.stage).toBe("scheduled");
      opp.meetingAt = now + 20 * HOUR;
      const venueName = scenario.startsWith("at-venue") ? "The Shops at Columbus Circle" : "Venue A";
      opp.venue = venueName;
      opp.venueArea = "Area A";
      opp.venueId = "venue-a";
      opp.bookedTold = [...ids];
      opp.contacted = [...ids];
      // The booking notice already reached the peer; its receipt gates the reminder claim.
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps });
        rt.unit.sends.push({ id: "booking-notice-fixture", memberId: peer, to: people[1]!.e164,
          body: `You're on for tomorrow at ${venueName}.`, kind: "transactional", type: "proposal", oppId, proactive: false, system: false, ts: now });
      });
      await rt.deliver();
      expect(await adapter.queue.statusOf("booking-notice-fixture")).toBe("sent");
      // The day-before reminder naming the venue waits in the queue.
      const reminderId = bookedReminderKey("day-before-reminder", oppId, peer, 0);
      const prefix = scenario.startsWith("prefixed") ? "Got it, thanks. " : "";
      const body = `${prefix}Reminder: tomorrow at ${venueName}. Have fun! If something comes up, just tell me.`;
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        rt.unit.sends.push({ id: reminderId, memberId: peer, to: people[1]!.e164, body, kind: "transactional",
          type: "reminder", oppId, proactive: false, system: false, ts: now });
      });
      expect(await adapter.queue.statusOf(reminderId)).toBe("retry_scheduled");
      clock.advance(HOUR);
      if (scenario.endsWith("venue swapped")) {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          const booked = current.opps.find(o => o.id === oppId)!;
          booked.venue = scenario.startsWith("at-venue") ? "Columbus Circle" : "Venue B";
          booked.venueArea = "Area B";
          booked.venueId = "venue-b";
          net.importState(current);
        });
      }
      await adapter.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      await rt.deliver();
      const sent = scenario.endsWith("current venue");
      expect(await adapter.queue.statusOf(reminderId)).toBe(sent ? "sent" : "suppressed_ineligible");
      expect(calls.filter(call => call.idempotencyKey === `tn:${reminderId}`)).toHaveLength(sent ? 1 : 0);
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
);
