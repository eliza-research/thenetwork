import { expect, test } from "vitest";
import { publicAppId, DAY, MINUTE, SimClock } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import type { QueueRow } from "../../blooio/src/outbound-queue.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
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
  { name: "same-venue reschedule with an older queued row", kind: "transactional" as QueueRow["kind"], claimAt: START_MS + DAY + 15 * MINUTE, mutate: "reschedule" as const, sent: false },
  { name: "legacy queued cue with overlapping booking windows", kind: "transactional" as QueueRow["kind"], claimAt: START_MS - 15 * MINUTE, mutate: "reschedule" as const, rescheduledStart: START_MS - 30 * MINUTE, sent: false },
  { name: "same-venue reschedule after a signed cue", claimAt: START_MS + DAY + 15 * MINUTE, mutate: "reschedule" as const, signedRevision: 0, sent: false },
  { name: "new signed cue after reschedule", claimAt: START_MS + 45 * MINUTE, mutate: "none" as const, signedRevision: 1, sent: true },
  { name: "member dropped", kind: "transactional" as QueueRow["kind"], claimAt: START_MS + 15 * MINUTE, mutate: "drop" as const, sent: false },
  { name: "panic halted", kind: "transactional" as QueueRow["kind"], claimAt: START_MS + 15 * MINUTE, mutate: "panic" as const, sent: false },
])(
  "a queued arrival relay rechecks schedule, phase, met status, venue, confirmation, and panic on real Postgres ($name)", async scenario => {
    const url = await migratedDb("arrival_relay_claim");
    const sql = new SQL(url);
    const clock = new SimClock(START_MS - 80 * MINUTE);
    const turnSecret = "synthetic-arrival-relay-revision-signing-key";
    const app = APPS.friendship;
    const appRuntime = "friendship:nyc";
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
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: turnSecret }, network: { plans: false, growth: false } });
    let signedServer: HttpServer | undefined;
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
      if (scenario.signedRevision !== undefined) opp.scheduleRevision = scenario.signedRevision;
      const meetup = saved.meetups!.meetups.find(m => m.meetupId === oppId)!;
      meetup.startMs = START_MS;
      meetup.primaryVenueId = "venue-a";
      meetup.backupVenueId = "venue-b";
      meetup.activeVenueId = "venue-a";
      meetup.venueName = "Venue A";
      meetup.closed = false;
      meetup.met = false;

      const fixtureNoticeId = `${arrivalRelayDeliveryPrefix}${encodeURIComponent(oppId)}:${encodeURIComponent("venue-a")}:${ids[1]}:1`;
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps, meetups: saved.meetups });
        if (scenario.kind !== undefined) rt.unit.sends.push({
          id: fixtureNoticeId, memberId: ids[1], to: people[1]!.e164, body: "Ari is here near the front entrance.", kind: scenario.kind,
          type: "relay", oppId, proactive: scenario.kind === "proactive", system: false, ts: now,
        });
      });
      let noticeId = fixtureNoticeId;
      if (scenario.signedRevision !== undefined) {
        clock.set(START_MS - 15 * MINUTE);
        const input: TurnRequest = {
          messageId: "fixture-arrival-blue-jacket", channel: "blooio", transport: "imessage",
          app: publicAppId(app.id), receivedAt: clock.now(), from: people[0]!.e164, to: null, text: "I'm here wearing a blue jacket.",
        };
        const body = JSON.stringify(input);
        const headers = await svcSign(turnSecret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) });
        signedServer = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
        const response = await fetch(`http://127.0.0.1:${signedServer.port}${TURN_PATH}`, {
          method: "POST", headers: { "content-type": "application/json", ...headers }, body,
        });
        expect(response.status).toBe(200);
        await response.json();
        const queueRows = await sql<{ id: string; body: string }[]>`select id, body from network.messages
          where app_id=${app.id} and opportunity_id=${oppId} and member_id=${ids[1]} and type='relay'`;
        expect(queueRows).toHaveLength(1);
        expect(queueRows[0]?.body).toContain("blue jacket");
        noticeId = queueRows[0]!.id;
      }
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
          } else if (scenario.mutate === "reschedule") {
            const currentBooking = current.opps.find(item => item.id === oppId)!;
            currentBooking.scheduleRevision = (currentBooking.scheduleRevision ?? 0) + 1;
            currentBooking.meetingAt = scenario.rescheduledStart ?? START_MS + DAY;
            currentMeetup.startMs = currentBooking.meetingAt;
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
      await signedServer?.stop(true);
      await service.close();
      await sql.close();
      await dropDb(url);
    }
  },
);
