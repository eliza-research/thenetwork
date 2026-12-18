// spec/meetupArrival.md, "Story: Escalate no-shows and pivot to a verified backup venue"
import { expect, test } from "vitest";
import { publicAppId, DAY, MINUTE, SimClock, seedVenuesForCity } from "@thenetwork/core";
import { ChannelSendError, type SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter, DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini, type Spec } from "./mini.ts";

const START = Date.UTC(2026, 10, 17, 20);
const latePing = "Quick check: are you still able to make it? Let me know so I can update everyone.";
const waitingNotice = /^Still haven't heard back from the others\./;

test.skipIf(!pgAvailable).each([
  { name: "normal escalation timing", retryAt: null, checkIn: false, sentOnRetry: false },
  { name: "app leave forgets recorded cue", retryAt: null, checkIn: false, sentOnRetry: false, leaveAfterArrival: true },
  { name: "STOP leaves nobody waiting", retryAt: null, checkIn: false, sentOnRetry: false, stop: { at: 2, otherArrivalAt: 10, waitingFrom: 10 } },
  { name: "STOP leaves someone waiting", retryAt: null, checkIn: false, sentOnRetry: false, stop: { at: 2, otherArrivalAt: 1, waitingFrom: 0 } },
  { name: "STOP keeps prior notices one-shot", retryAt: null, checkIn: false, sentOnRetry: false, stop: { at: 19, otherArrivalAt: 20, waitingFrom: 20 } },
  { name: "partner remains absent at in-window retry", retryAt: 24, checkIn: false, sentOnRetry: true },
  { name: "partner checked in before retry", retryAt: 24, checkIn: true, sentOnRetry: false },
  { name: "arrival window ended before retry", retryAt: 46, checkIn: false, sentOnRetry: false },
  { name: "quiet hours end before the waiting notice", retryAt: null, checkIn: false, sentOnRetry: false, quietUntil: 15 },
  { name: "quiet recipient checked in before the window opened", retryAt: null, checkIn: false, sentOnRetry: false, quietUntil: 15, earlyTurn: "I just arrived." },
  { name: "quiet recipient stopped before the window opened", retryAt: null, checkIn: false, sentOnRetry: false, quietUntil: 15, earlyTurn: "STOP" },
  { name: "the venue pivots before the quiet window opened", retryAt: null, checkIn: false, sentOnRetry: false, quietUntil: 15, pivot: true },
  { name: "quiet hours end at the waiting notice", retryAt: null, checkIn: false, sentOnRetry: false, quietUntil: 18 },
  { name: "a temporarily refused quiet-hours ping cannot retry after escalation", retryAt: 24, checkIn: false, sentOnRetry: false, quietUntil: 15 },
  { name: "queued ping turns quiet and wakes before escalation", retryAt: null, checkIn: false, sentOnRetry: false, quietUntil: 15, quietAfterEnqueue: true },
  { name: "queued ping turns quiet and wakes after escalation", retryAt: null, checkIn: false, sentOnRetry: false, quietUntil: 20, quietAfterEnqueue: true },
  { name: "queued ping turns quiet, attempts once and cannot retry after escalation", retryAt: 24, checkIn: false, sentOnRetry: false, quietUntil: 15, quietAfterEnqueue: true },
  { name: "queued quiet ping cannot wake against a replacement venue", retryAt: null, checkIn: false, sentOnRetry: false, quietUntil: 15, quietAfterEnqueue: true, pivot: true },
  { name: "leaving clears the queued quiet ping's private context", retryAt: null, checkIn: false, sentOnRetry: false, quietUntil: 15, quietAfterEnqueue: true, earlyTurn: "leave friends.help" },
])("a booked no-show ping follows the current arrival state ($name)", async scenario => {
  const url = await migratedDb("meetup_no_show_ping");
  const sql = new SQL(url);
  const start = START + (scenario.quietUntil === undefined ? 0 : (60 - scenario.quietUntil) * MINUTE);
  const clock = new SimClock(start - 3 * DAY);
  const app = APPS.friendship;
  const runtimeId = "friendship:nyc";
  const secret = "synthetic-signed-no-show-fixture-2026";
  const firstPhone = "+12125550971", secondPhone = "+12125550972";
  const phones = scenario.leaveAfterArrival || scenario.stop
    ? [firstPhone, secondPhone, "+12125550973", "+12125550974"]
    : [firstPhone, secondPhone];
  const attemptedPings: SendRequest[] = [];
  const delivered: SendRequest[] = [];
  const adapter = new BlooioAdapter({
    app: app.id, from: "+12125550970", clock, log: () => {},
    provider: {
      kind: "sim",
      send: async request => {
        if (request.text === latePing) {
          attemptedPings.push(request);
          if (scenario.retryAt !== null && attemptedPings.length === 1) {
            const firstAttempt = scenario.quietUntil ?? 12;
            throw new ChannelSendError("Temporary fixture refusal", "retryable", 503, "fixture_retry", (scenario.retryAt - firstAttempt) * MINUTE);
          }
        }
        delivered.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    },
  });
  let drainQueue = true;
  if (scenario.quietAfterEnqueue) {
    const deliver = adapter.deliver.bind(adapter);
    adapter.deliver = messages => drainQueue ? deliver(messages) : Promise.resolve([]);
  }
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null,
    adapter: (_net, rt) => rt.id === runtimeId ? adapter : new DryRunAdapter(),
    networks: [
      { id: runtimeId, matchingEnabled: false },
      ...(scenario.leaveAfterArrival ? [{ id: "career:nyc", matchingEnabled: false }] : []),
    ],
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, network: { plans: false, growth: false },
  });
  let http: HttpServer | undefined;
  try {
    await service.start();
    const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
    http = server;
    const rt = service.runtimes.get(runtimeId)!;
    const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
    const members: Spec[] = [];
    for (const [index, e164] of phones.entries()) {
      const name = ["Ari", "Bren", "Cory", "Dale"][index]!;
      const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error("Fixture join refused");
      for (const check of ["age", "liveness"] as const) {
        expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
      }
      members.push({ id: joined.membership.memberId, name, age: 30, area: "Greenpoint", interests: ["climbing"] });
      await adapter.engaged(e164);
    }

    const ids = members.map(m => m.id);
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false, arrivalBriefs: true });
    fixture.clock.set(clock.now());
    fixture.verify(...ids);
    await fixture.onboard(...ids);
    const bookedPair = scenario.leaveAfterArrival ? ids.slice(0, 2) : ids;
    const oppId = fixture.propose(bookedPair);
    await fixture.answerProbes(bookedPair);
    const otherPair = ids.slice(2);
    const otherOppId = scenario.leaveAfterArrival ? fixture.propose(otherPair) : undefined;
    if (otherOppId) await fixture.answerProbes(otherPair);
    const saved = fixture.net.exportState();
    const opp = saved.opps.find(o => o.id === oppId);
    const meetup = saved.meetups?.meetups.find(m => m.meetupId === oppId);
    if (!opp || opp.stage !== "scheduled" || !meetup) throw new Error("Fixture appointment was not booked");
    opp.meetingAt = start;
    meetup.startMs = start;
    if (scenario.pivot) {
      const template = { ...seedVenuesForCity("nyc")[0]!, lastVerifiedAt: clock.now(), closureReports: 0 };
      const primary = { ...template, id: "late-ping-primary", name: "Front Cafe", address: "101 Fixture Street" };
      const backup = { ...template, id: "late-ping-backup", name: "Garden Cafe", address: "102 Fixture Street" };
      await service.meetup.upsertVenue(primary);
      await service.meetup.upsertVenue(backup);
      Object.assign(opp, { venueId: primary.id, venue: primary.name, venueArea: primary.neighborhood, backupVenueId: backup.id });
      Object.assign(meetup, { primaryVenueId: primary.id, activeVenueId: primary.id, backupVenueId: backup.id,
        venueName: primary.name, venueAddress: primary.address });
    }
    await rt.unitOfWork(net => net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps, meetups: saved.meetups }));

    const text = async (id: string, from: string, message: string) => {
      const body = JSON.stringify({
        app: publicAppId(app.id), from, messageId: id, text: message, channel: "blooio", transport: "imessage", receivedAt: clock.now(), to: null,
      } satisfies TurnRequest);
      const headers = await svcSign(secret, { method: "POST", path: TURN_PATH, id, body, nowS: Math.floor(clock.now() / 1_000) });
      const response = await fetch(new URL(TURN_PATH, server.url), { method: "POST", headers, body });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ outcome: "handled", app: publicAppId(app.id) });
    };
    const tick = async (minute: number) => {
      clock.set(start + minute * MINUTE);
      await rt.tick();
    };
    const pings = () => sql<{ id: string; status: string; member_id: string }[]>`
      select id, status, member_id from platform.outbound where app_id=${app.id} and body=${latePing}`;
    const waiting = () => delivered.filter(call => waitingNotice.test(call.text)).map(call => call.to);
    const absence = async () => (await rt.pg.load())?.members.find(member => member.id === ids[1]);
    clock.set(start);
    await text("arrival-a", firstPhone, scenario.leaveAfterArrival ? "I just arrived wearing a blue jacket." : "I just arrived.");
    const readMeetup = async () => (await rt.pg.load())?.meetups?.meetups.find(m => m.meetupId === oppId);
    const arrived = await readMeetup();
    expect(arrived?.arrivedIds).toEqual([ids[0]]);

    if (scenario.leaveAfterArrival) {
      const person = await service.accounts.personFor(firstPhone);
      if (!person) throw new Error("Fixture member has no verified phone owner");
      const otherMembership = await service.accounts.join(APPS.career, { e164: firstPhone, personId: person.id },
        { firstName: "Ari", age: 30, consent: { sms: true, wording: APPS.career.consent.text } });
      if (!otherMembership.ok || !arrived) throw new Error("Fixture memberships or recorded arrival are missing");
      expect(arrived.updates).toEqual([expect.objectContaining({ memberId: ids[0], safeOutfitCue: "blue jacket" })]);

      await text("app-leave-a", firstPhone, "leave friends.help");
      expect(await service.accounts.optedIn("friendship", firstPhone)).toBe(false);
      expect(await service.accounts.optedIn("career", firstPhone)).toBe(true);
      expect(await service.people.getMembership(person.id, "friendship")).toMatchObject({ memberId: ids[0], state: "removed" });
      expect(await service.people.getMembership(person.id, "career")).toMatchObject({ memberId: otherMembership.membership.memberId, state: "active" });
      const afterLeave = await rt.pg.load();
      if (!afterLeave?.meetups) throw new Error("Fixture arrival state is missing");
      expect(afterLeave.opps.some(item => item.id === oppId)).toBe(false);
      expect(afterLeave.meetups.meetups.find(item => item.meetupId === otherOppId)?.participants).toEqual(otherPair);
      expect(afterLeave.meetups.meetups.find(item => item.meetupId === oppId)).toBeUndefined();

      const legacyOnLeave = { ...arrived, closed: true, arrivedIds: [], confirmed: [ids[1]!] };
      await rt.pg.save({ ...afterLeave, meetups: { meetups: [...afterLeave.meetups.meetups, legacyOnLeave] } });
      expect((await rt.pg.load())?.meetups?.meetups.find(item => item.meetupId === oppId)?.updates).toEqual(arrived.updates);
      await tick(5);
      expect((await rt.pg.load())?.meetups?.meetups.map(item => item.meetupId)).toEqual([otherOppId]);
      return;
    }

    if (scenario.stop) {
      const { at, otherArrivalAt, waitingFrom } = scenario.stop;
      const arriveSecond = async () => {
        clock.set(START + otherArrivalAt * MINUTE);
        await text("arrival-b", secondPhone, "I just arrived.");
      };
      const anotherWaiting = otherArrivalAt < at;
      if (anotherWaiting) await arriveSecond();
      const pingRecipients = () => attemptedPings.map(call => call.to).sort();
      const priorEscalation = at > 18;
      const priorPings = priorEscalation ? phones.slice(1) : [];
      const priorWaiting = priorEscalation ? [firstPhone] : [];
      if (priorEscalation) {
        await tick(12);
        expect(pingRecipients()).toEqual(priorPings);
        await tick(18);
        expect(waiting()).toEqual(priorWaiting);
      }

      clock.set(START + at * MINUTE);
      await text("stop-a", firstPhone, "STOP");
      expect(await service.accounts.optedIn("friendship", firstPhone)).toBe(false);
      expect((await rt.pg.load())?.opps.find(o => o.id === oppId)?.stage).toBe("scheduled");
      expect(await readMeetup()).toMatchObject({ confirmed: ids.slice(1), arrivedIds: anotherWaiting ? [ids[1]] : [] });
      for (const [index, phone] of phones.slice(2).entries()) await text(`recent-reply-${index}`, phone, "Okay.");

      if (!anotherWaiting) await arriveSecond();
      if (!anotherWaiting && !priorEscalation) {
        await tick(12);
        const earlyPings = pingRecipients();
        await tick(18);
        expect({ pings: earlyPings, waiting: waiting() }).toEqual({ pings: [], waiting: [] });
      }

      const expectedPings = priorEscalation ? priorPings : phones.slice(2);
      const expectedWaiting = priorEscalation ? priorWaiting : [secondPhone];
      await tick(waitingFrom + 11);
      expect(pingRecipients()).toEqual(priorPings);
      await tick(waitingFrom + 12);
      expect(pingRecipients()).toEqual(expectedPings);
      await tick(waitingFrom + 17);
      expect(waiting()).toEqual(priorWaiting);
      await tick(waitingFrom + 18);
      expect(waiting()).toEqual(expectedWaiting);
      await tick(waitingFrom + 19);
      expect(waiting()).toEqual(expectedWaiting);
      expect(pingRecipients()).toEqual(expectedPings);
      return;
    }

    const setQuietHours = async () => {
      // spec/recipientEligibility.md, "Quiet hours hold every send that can wait"
      await text("quiet-b", secondPhone, "Set quiet hours from 3 pm to 4 pm");
      expect(await sql`select prefs->'quietHours' as quiet from network.members where app_id=${app.id} and id=${ids[1]!}`)
        .toEqual([{ quiet: [15, 16] }]);
    };
    if (scenario.quietUntil !== undefined && !scenario.quietAfterEnqueue) await setQuietHours();
    await tick(11);
    expect(await pings()).toEqual([]);
    if (scenario.quietAfterEnqueue) drainQueue = false;
    await tick(12);
    if (scenario.quietUntil !== undefined) {
      if (scenario.quietAfterEnqueue) {
        const [pending] = await pings();
        expect(pending).toMatchObject({ id: `meetup-no-show:${encodeURIComponent(oppId)}:${encodeURIComponent(ids[1]!)}:${opp.scheduleRevision ?? 0}`,
          member_id: ids[1], status: "pending" });
        const [context] = await sql<{ admission_context_hash: string | null }[]>`
          select admission_context_hash from platform.outbound where id=${pending!.id}`;
        expect(context?.admission_context_hash).toMatch(/^[0-9a-f]{64}$/);
        clock.set(start + 13 * MINUTE);
        await setQuietHours();
        drainQueue = true;
        await rt.deliver();
        expect(await sql`select status,attempts,quiet_held from platform.outbound where id=${pending!.id}`)
          .toEqual([{ status: "deferred_quiet_hours", attempts: 0, quiet_held: true }]);
      } else expect(await pings()).toEqual([]);
      expect(attemptedPings).toEqual([]);
      if (scenario.earlyTurn) {
        clock.set(start + 13 * MINUTE);
        await text("changed-b", secondPhone, scenario.earlyTurn);
        if (scenario.earlyTurn === "STOP") {
          expect(await sql`select opted_out from network.members where app_id=${app.id} and id=${ids[1]!}`).toEqual([{ opted_out: true }]);
        } else if (scenario.earlyTurn === "leave friends.help") {
          expect(await sql`select status,admission_context_hash from platform.outbound where app_id=${app.id} and opportunity_id=${oppId}
            and id like 'meetup-no-show:%'`).toEqual([{ status: "dropped_forgotten", admission_context_hash: null }]);
          await tick(scenario.quietUntil);
          expect(attemptedPings).toEqual([]);
          return;
        } else {
          expect((await rt.pg.load())?.meetups?.meetups.find(m => m.meetupId === oppId)?.checkedInIds).toEqual(ids);
        }
      }
      if (scenario.pivot) {
        clock.set(start + 13 * MINUTE);
        await text("venue-closed-a", firstPhone, "The cafe is closed today.");
        const current = (await rt.pg.load())?.meetups?.meetups.find(m => m.meetupId === oppId);
        expect(current).toMatchObject({ pivoted: true, activeVenueId: meetup.backupVenueId });
      }
      if (scenario.quietUntil > 18) await tick(18);
      await tick(scenario.quietUntil);
      if (scenario.quietUntil >= 18) expect(waiting()).toEqual([firstPhone]);
      if (scenario.earlyTurn || scenario.pivot || scenario.quietUntil >= 18) {
        await tick(46);
        if (scenario.quietAfterEnqueue) expect((await pings()).map(row => row.status)).toEqual(["suppressed_ineligible"]);
        else expect(await pings()).toEqual([]);
        expect(attemptedPings).toEqual([]);
        return;
      }
    }
    const [ping] = await pings();
    expect(ping).toMatchObject({ member_id: ids[1], status: scenario.retryAt === null ? "sent" : "retry_scheduled" });
    expect(attemptedPings.map(call => call.to)).toEqual([secondPhone]);
    if (scenario.quietAfterEnqueue) expect(await sql`select quiet_held from platform.outbound where id=${ping!.id}`).toEqual([{ quiet_held: true }]);

    if (scenario.retryAt === null) {
      await tick(17);
      expect(waiting()).toEqual([]);
      await tick(18);
      expect(waiting()).toEqual([firstPhone]);
      await tick(45);
      expect((await absence())?.provisionalNoShow).toBeFalsy();
      await tick(46);
      expect(await absence()).toMatchObject({ provisionalNoShow: true, strikes: 2 });
      await tick(47);
      expect(await absence()).toMatchObject({ provisionalNoShow: true, strikes: 2 });
      expect(attemptedPings).toHaveLength(1);
      expect(waiting()).toEqual([firstPhone]);
    } else {
      if (scenario.checkIn) {
        clock.set(start + 14 * MINUTE);
        await text("arrival-b", secondPhone, "I just arrived.");
        expect((await rt.pg.load())?.meetups?.meetups.find(m => m.meetupId === oppId)?.checkedInIds).toEqual(ids);
        await tick(18);
        expect(waiting()).toEqual([]);
      }
      clock.set(start + scenario.retryAt * MINUTE);
      await rt.deliver();
      expect(await adapter.queue.statusOf(ping!.id)).toBe(scenario.sentOnRetry ? "sent" : "suppressed_ineligible");
      expect(attemptedPings).toHaveLength(scenario.sentOnRetry ? 2 : 1);
      expect(delivered.filter(call => call.text === latePing).map(call => call.to)).toEqual(scenario.sentOnRetry ? [secondPhone] : []);
    }
  } finally {
    await http?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 60_000);
