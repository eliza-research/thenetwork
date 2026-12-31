import { expect, test, vi } from "vitest";
import { publicAppId, DAY, HOUR, SimClock } from "@thenetwork/core";
import type { plans } from "@thenetwork/engine";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { ConsentNetwork, ReviewItem } from "../src/network.ts";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { ALL_SEED_VENUES } from "../../core/src/cities.ts";
import { upsertVenue } from "../service/meetup-store.ts";

test.runIf(pgAvailable).each([
  { case: "backup capacity equal to the group", size: 3, backupCapacity: 3, closedHours: 0, grow: false },
  { case: "four people at a backup for six", size: 4, backupCapacity: 6, closedHours: 0, grow: false },
  { case: "backup closed at the first check", size: 3, backupCapacity: 6, closedHours: 8, grow: false },
  { case: "group grows past the booked venue", size: 4, backupCapacity: 6, closedHours: 0, grow: true },
])("a full booked venue moves to a backup that fits the group ($case)", async ({ size, backupCapacity, closedHours, grow }) => {
  const url = await migratedDb(`backup_pivot_hold_${size}_${backupCapacity}_${closedHours}_${grow ? "grow" : "base"}`);
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const app = APPS.friendship;
  const networkId = "friendship:nyc";
  const secret = "synthetic-backup-pivot-hold-turn-secret";
  const people = [
    { name: "Ari", e164: "+12125550481" },
    { name: "Blair", e164: "+12125550482" },
    { name: "Charlie", e164: "+12125550483" },
    { name: "Drew", e164: "+12125550484" },
  ].slice(0, size);
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550480", clock, log: () => {}, provider: {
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
    tokens: "reviewer@friendship:pivot-reviewer,safety@friendship:pivot-safety",
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const request = (path: string, init: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer pivot-reviewer", "content-type": "application/json" };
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
        method: "POST", headers: { authorization: "Bearer pivot-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Backup pivot fixture" }),
      });
    }
    const ids = members.map(member => member.id);
    const now = clock.now();
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(...ids);
    const stated = { windows: [{ start: now, end: now + 7 * DAY }], at: now - 1, until: now + 7 * DAY };
    const plan: plans.Plan = {
      id: "backup_pivot_hold", city: "nyc", activityId: "day_hike", venueId: "inwood-hill",
      place: { name: "Inwood Hill Park", area: "Inwood" }, window: { start: now + 5 * DAY, end: now + 5 * DAY + 4 * HOUR },
      invited: ids, alternates: [], partner: false, size: { min: 3, target: size, max: size }, quorum: 3,
      probeDeadline: now + 3 * DAY, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
    };
    let net!: ConsentNetwork;
    await runtime().unitOfWork(n => {
      net = n;
      n.importState({ ...n.exportState(), members: fixture.net.exportState().members.map(member => ({ ...member, stated })) });
      n["submitPlan"](plan, now);
    });
    await service.reviewJudgeTick();
    const [review] = ((await (await request("/apps/friendship/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
    if (!review) throw new Error("The plan did not reach review");
    expect((await request(`/apps/friendship/review/${encodeURIComponent(review.oppId)}`, {
      method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: review.revision }),
    })).status).toBe(200);
    // The grow case books at quorum first, so the booked venue holds a concurrent
    // hold for the smaller group before the last member joins and outgrows it.
    for (const [index, person] of people.entries()) {
      if (grow && index === people.length - 1) break;
      await answer(`yes-${index}`, person.e164, "yes");
    }
    const oppId = review.oppId;
    const booked = (await runtime().pg.load())?.opps.find(o => o.id === oppId);
    expect(booked).toMatchObject({ stage: "scheduled", venueId: "inwood-hill", backupVenueId: expect.any(String) });

    const backup = ALL_SEED_VENUES.find(venue => venue.id === booked!.backupVenueId)!;
    await upsertVenue(sql, { ...backup, walkInGroupCapacity: backupCapacity });
    await upsertVenue(sql, { ...backup, id: "inwood-hill", name: "Inwood Hill Park", neighborhood: "Inwood", walkInGroupCapacity: size - 1 });
    let pivots = 0;
    const pivot = net.pivotBookedOppToBackup.bind(net);
    vi.spyOn(net, "pivotBookedOppToBackup").mockImplementation((id, failedVenueId, backupVenueId) => {
      if (++pivots > 10) net["opps"].get(id)!.backupVenueId = undefined;
      return pivot(id, failedVenueId, backupVenueId);
    });
    if (grow) await answer(`yes-${people.length - 1}`, people[people.length - 1]!.e164, "yes");
    if (closedHours) {
      expect(backup.hours.length).toBeGreaterThan(0);
      clock.advance(closedHours * HOUR);
      await upsertVenue(sql, { ...backup, walkInGroupCapacity: backupCapacity, hours: backup.hours.map(slot => ({ ...slot, closeMin: 13 * 60 })) });
      await runtime().tick();
      expect(pivots).toBe(1);
      expect((await runtime().pg.load())?.opps.find(o => o.id === oppId)).toMatchObject({ venueId: "inwood-hill", backupVenueId: backup.id });
      await upsertVenue(sql, { ...backup, walkInGroupCapacity: backupCapacity });
      clock.advance(12 * HOUR);
    }
    await runtime().tick();
    expect(pivots).toBeLessThanOrEqual(closedHours ? 3 : 1);
    expect((await runtime().pg.load())?.opps.find(o => o.id === oppId)).toMatchObject({
      stage: "scheduled", venueId: backup.id, venue: backup.name, backupPivoted: true, scheduleRevision: 1,
    });
    expect(await sql`select venue_id, headcount from platform.venue_concurrent_holds
      where opportunity_id = ${oppId} and status = 'active'`).toEqual([{ venue_id: backup.id, headcount: size }]);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 300_000);
