import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { formatBackupVenuePivot } from "../src/copy.ts";
import { meetupPivotDeliveryPrefix } from "../src/network.ts";
import { Mini, type Spec } from "./mini.ts";

const START_MS = Date.UTC(2026, 10, 17, 20);
const MINUTE = 60000;

test.skipIf(!pgAvailable).each([
  { name: "wide pre-brief", claimAt: START_MS - 85 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: true },
  { name: "in phase", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: true },
  { name: "after arrival phase", claimAt: START_MS + 70 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: false },
  { name: "no-backup current", claimAt: START_MS + 20 * MINUTE, pivoted: false, noBackup: true, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: true },
  { name: "pivoted after no-backup notice", claimAt: START_MS + 20 * MINUTE, pivoted: false, noBackup: true, pivotBeforeClaim: true, dropRecipient: false, keyed: true, sent: false },
  { name: "post-pivot no-backup current", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: true, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: true },
  { name: "unconfirmed recipient", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: true, keyed: true, sent: false },
  { name: "legacy unprefixed post-pivot no-backup", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: true, pivotBeforeClaim: false, dropRecipient: false, keyed: false, sent: true },
] as const)(
  "a queued backup-pivot notice rechecks the phase and the venue ($name)", async scenario => {
    const url = await migratedDb("meetup_pivot_notice_claim");
    const clock = new SimClock(START_MS - 180 * MINUTE);
    const app = APPS.friends;
    const appRuntime = "friends:nyc";
    const people = [
      { name: "Ari", e164: "+12125550891" },
      { name: "Bren", e164: "+12125550892" },
    ];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550890", clock, log: () => {}, provider: {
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
      meetup.pivoted = scenario.pivoted;
      meetup.activeVenueId = scenario.pivoted ? "venue-b" : "venue-a";
      meetup.venueName = scenario.pivoted ? "Venue B" : "Venue A";
      meetup.closed = false;
      meetup.met = false;
      const noticeId = scenario.keyed
        ? `${meetupPivotDeliveryPrefix}${encodeURIComponent(meetup.activeVenueId)}:${ids[1]}:1`
        : "meetup-pivot-notice-fixture";
      const reportedVenue = scenario.pivoted ? "Venue B" : "Venue A";
      const body = scenario.noBackup
        ? `Heads up: ${reportedVenue} was reported closed and I don't have a verified backup nearby right now. Let me know if you pick another public spot nearby or want to reschedule.`
        : formatBackupVenuePivot("Venue A", "Venue B", "closed", { landmark: "near the main entrance" });
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps, meetups: saved.meetups });
        rt.unit.sends.push({ id: noticeId, memberId: ids[1], to: people[1]!.e164, body, kind: "transactional",
          type: "scheduling", oppId, proactive: false, system: false, ts: now });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");
      if (scenario.pivotBeforeClaim || scenario.dropRecipient) {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          const currentMeetup = current.meetups!.meetups.find(m => m.meetupId === oppId)!;
          if (scenario.pivotBeforeClaim) {
            currentMeetup.pivoted = true;
            currentMeetup.activeVenueId = "venue-b";
            currentMeetup.venueName = "Venue B";
          }
          if (scenario.dropRecipient) {
            currentMeetup.confirmed = [ids[0]];
          }
          net.importState(current);
        });
      }
      await adapter.queue.setLineSafety(undefined);
      clock.advance(scenario.claimAt - clock.now());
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
