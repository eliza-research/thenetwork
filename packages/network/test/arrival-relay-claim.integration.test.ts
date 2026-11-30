import { expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import type { QueueRow } from "../../blooio/src/outbound-queue.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { arrivalRelayDeliveryPrefix } from "../src/network.ts";
import { Mini, type Spec } from "./mini.ts";

const START_MS = Date.UTC(2026, 10, 17, 20);

test.skipIf(!pgAvailable).each([
  { name: "live transactional", kind: "transactional" as QueueRow["kind"], claimAt: START_MS + 15 * MINUTE, mutate: "none" as const, sent: true },
  { name: "live proactive", kind: "proactive" as QueueRow["kind"], claimAt: START_MS - 10 * MINUTE, mutate: "none" as const, sent: true },
  { name: "live reply", kind: "reply" as QueueRow["kind"], claimAt: START_MS + 15 * MINUTE, mutate: "none" as const, sent: true },
  { name: "phase closed", kind: "transactional" as QueueRow["kind"], claimAt: START_MS + 70 * MINUTE, mutate: "none" as const, sent: false },
  { name: "meetup met", kind: "transactional" as QueueRow["kind"], claimAt: START_MS + 15 * MINUTE, mutate: "met" as const, sent: false },
  { name: "venue pivoted", kind: "transactional" as QueueRow["kind"], claimAt: START_MS + 15 * MINUTE, mutate: "pivot" as const, sent: false },
  { name: "member dropped", kind: "transactional" as QueueRow["kind"], claimAt: START_MS + 15 * MINUTE, mutate: "drop" as const, sent: false },
  { name: "panic halted", kind: "transactional" as QueueRow["kind"], claimAt: START_MS + 15 * MINUTE, mutate: "panic" as const, sent: false },
])(
  "a queued arrival relay rechecks phase, met status, venue, confirmation, and panic on real Postgres ($name)", async scenario => {
    const url = await migratedDb("arrival_relay_claim");
    const clock = new SimClock(START_MS - 80 * MINUTE);
    const app = APPS.friends;
    const appRuntime = "friends:nyc";
    const people = [
      { name: "Ari", e164: "+12125550971" },
      { name: "Bren", e164: "+12125550972" },
    ];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550970", clock, log: () => {}, provider: {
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
      const now = clock.now();
      const fixture = new Mini(members, { app: app.id, plans: false, growth: false, arrivalBriefs: true });
      fixture.clock.set(now);
      fixture.verify(...ids);
      await fixture.onboard(...ids);
      const oppId = fixture.propose(ids);
      await fixture.answerProbes(ids);
      const saved = fixture.net.exportState();
      const opp = saved.opps.find(o => o.id === oppId)!;
      expect(opp.stage).toBe("scheduled");
      opp.meetingAt = START_MS;
      const meetup = saved.meetups!.meetups.find(m => m.meetupId === oppId)!;
      meetup.startMs = START_MS;
      meetup.primaryVenueId = "venue-a";
      meetup.backupVenueId = "venue-b";
      meetup.activeVenueId = "venue-a";
      meetup.venueName = "Venue A";
      meetup.closed = false;
      meetup.met = false;

      const noticeId = `${arrivalRelayDeliveryPrefix}${encodeURIComponent(oppId)}:${encodeURIComponent("venue-a")}:${ids[1]}:1`;
      const body = "Ari is here near the front entrance.";

      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps, meetups: saved.meetups });
        rt.unit.sends.push({
          id: noticeId, memberId: ids[1], to: people[1]!.e164, body, kind: scenario.kind,
          type: "relay", oppId, proactive: scenario.kind === "proactive", system: false, ts: now,
        });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");

      if (scenario.mutate !== "none") {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          const currentMeetup = current.meetups!.meetups.find(m => m.meetupId === oppId)!;
          if (scenario.mutate === "met") {
            currentMeetup.met = true;
          } else if (scenario.mutate === "pivot") {
            currentMeetup.pivoted = true;
            currentMeetup.activeVenueId = "venue-b";
            currentMeetup.venueName = "Venue B";
          } else if (scenario.mutate === "drop") {
            currentMeetup.confirmed = [ids[0]];
          } else if (scenario.mutate === "panic") {
            current.relay = {
              ...(current.relay ?? { threads: [], log: [], swaps: [] }),
              panics: [{ memberId: ids[0], matchId: oppId, at: now }],
            };
          }
          net.importState(current);
        });
      }

      await adapter.queue.setLineSafety(undefined);
      clock.advance(scenario.claimAt - clock.now());
      if (scenario.kind === "reply") await adapter.engaged(people[1]!.e164);
      await rt.deliver();
      clock.advance(4 * MINUTE);
      await rt.deliver();
      clock.advance(4 * MINUTE);
      await rt.deliver();
      expect(await adapter.queue.statusOf(noticeId)).toBe(scenario.sent ? "sent" : "suppressed_ineligible");
      expect(calls.filter(call => call.idempotencyKey === `tn:${noticeId}`)).toHaveLength(scenario.sent ? 1 : 0);
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
);
