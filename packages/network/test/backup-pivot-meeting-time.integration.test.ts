import { expect, test } from "vitest";
import { publicAppId, DAY, HOUR, SimClock } from "@thenetwork/core";
import type { plans } from "@thenetwork/engine";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { ReviewItem } from "../src/network.ts";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { ALL_SEED_VENUES } from "../../core/src/cities.ts";
import { upsertVenue } from "../service/meetup-store.ts";

// A booking's venue hold can fail at night for a meeting the next morning. The
// backup venue was picked for the meeting time, so the pivot check must ask if
// the backup is open at the meeting time, not at the time of the check.
test.runIf(pgAvailable)("a hold that fails at night moves a morning meeting to its backup at once", async () => {
  const url = await migratedDb("backup_pivot_meeting_time");
  const sql = new SQL(url);
  // The group books at 15:00 in New York on Monday 16 November 2026 for 10:00 the next morning.
  const clock = new SimClock(Date.UTC(2026, 10, 16, 20));
  const meetingAt = Date.UTC(2026, 10, 17, 15);
  const app = APPS.friendship;
  const networkId = "friendship:nyc";
  const secret = "synthetic-backup-pivot-meeting-time-secret";
  const people = [
    { name: "Ari", e164: "+12125550491" },
    { name: "Blair", e164: "+12125550492" },
    { name: "Charlie", e164: "+12125550493" },
  ];
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550490", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0, plansConfig: { probeWindowHours: 6 } },
    tokens: "reviewer@friendship:pivot-time-reviewer,safety@friendship:pivot-time-safety",
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const request = (path: string, init: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer pivot-time-reviewer", "content-type": "application/json" };
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const answer = async (messageId: string, from: string, text: string) => {
    const input: TurnRequest = { app: publicAppId(app.id), from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
    const response = await post(TURN_PATH, messageId, input);
    const outcome = await response.json() as TurnResponse;
    expect(response.status, `${messageId}: ${JSON.stringify(outcome)}`).toBe(200);
    if (outcome.outcome === "handled" && outcome.replyIds.length) {
      await post(TURN_RECEIPT_PATH, `${messageId}:receipt`, {
        channel: input.channel, messageId, replyIds: outcome.replyIds,
        outcome: "accepted", providerMessageIds: outcome.replyIds.map(id => `sim:${id}`), historyRecorded: true,
      });
    }
  };
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const members = [];
    for (const person of people) {
      const joined = await service.accounts.join(app, { e164: person.e164, personId: null }, {
        firstName: person.name, age: 30, homeCity: "nyc", neighborhood: "Inwood", interests: ["hiking"],
        consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.name}`);
      members.push({ id: joined.membership.memberId, name: person.name, age: 30 });
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/friendship/members/${encodeURIComponent(joined.membership.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer pivot-time-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Backup pivot meeting time fixture" }),
      });
    }
    const ids = members.map(member => member.id);
    const now = clock.now();
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(...ids);
    const stated = { windows: [{ start: now, end: now + 7 * DAY }], at: now - 1, until: now + 7 * DAY };
    const plan: plans.Plan = {
      id: "backup_pivot_meeting_time", city: "nyc", activityId: "day_hike", venueId: "inwood-hill",
      place: { name: "Inwood Hill Park", area: "Inwood" }, window: { start: meetingAt, end: meetingAt + 3 * HOUR },
      invited: ids, alternates: [], partner: false, size: { min: 3, target: 3, max: 3 }, quorum: 3,
      probeDeadline: now + 6 * HOUR, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
    };
    await runtime().unitOfWork(n => {
      n.importState({ ...n.exportState(), members: fixture.net.exportState().members.map(member => ({ ...member, stated })) });
      n["submitPlan"](plan, now);
    });
    await service.reviewJudgeTick();
    const [review] = ((await (await request("/apps/friendship/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
    if (!review) throw new Error("The plan did not reach review");
    expect((await request(`/apps/friendship/review/${encodeURIComponent(review.oppId)}`, {
      method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: review.revision }),
    })).status).toBe(200);
    for (const [index, person] of people.entries()) await answer(`yes-${index}`, person.e164, "yes");
    const oppId = review.oppId;
    const booked = (await runtime().pg.load())?.opps.find(o => o.id === oppId);
    expect(booked).toMatchObject({ stage: "scheduled", venueId: "inwood-hill", meetingAt, backupVenueId: expect.any(String) });

    // The backup opens 10:00-22:00 every day: open for the meeting, closed at the night check.
    const seeded = ALL_SEED_VENUES.find(venue => venue.id === booked!.backupVenueId)!;
    const backup = { ...seeded, hours: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 10 * 60, closeMin: 22 * 60 })) };
    await upsertVenue(sql, backup);
    await upsertVenue(sql, { ...seeded, id: "inwood-hill", name: "Inwood Hill Park", neighborhood: "Inwood", walkInGroupCapacity: 2 });
    // The first hold check runs at 21:30, after the backup closes for the night.
    calls.length = 0;
    clock.set(Date.UTC(2026, 10, 17, 2, 30));
    await runtime().tick();
    expect((await runtime().pg.load())?.opps.find(o => o.id === oppId)).toMatchObject({
      stage: "scheduled", venueId: backup.id, venue: backup.name, backupPivoted: true, scheduleRevision: 1,
    });
    while (clock.now() < meetingAt - 30 * 60_000) {
      clock.advance(30 * 60_000);
      await runtime().tick();
    }
    for (const person of people) {
      expect(calls.some(call => call.to === person.e164 && call.text.includes(backup.name)), person.name).toBe(true);
    }
  } finally {
    await loopback?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 300_000);
