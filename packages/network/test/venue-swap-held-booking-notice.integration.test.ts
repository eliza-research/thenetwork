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
import { ALL_SEED_VENUES } from "@thenetwork/core";
import { upsertVenues } from "../../platform/src/venue-store.ts";

const backupVenue = ALL_SEED_VENUES.find(venue => venue.id === "nyc-qahwah-house-williamsburg")!;
async function fillBookedVenue(sql: SQL, app: string, start: number, end: number) {
  await upsertVenues(sql, [backupVenue, { ...backupVenue, id: "inwood-hill", name: "Inwood Hill Park", neighborhood: "Inwood" }]);
  await sql`insert into platform.venue_concurrent_holds (id, app_id, venue_id, opportunity_id, window_start, window_end, headcount, status, updated_at)
    values ('hold:other-group', ${app}, 'inwood-hill', 'other-group', ${new Date(start)}, ${new Date(end)}, ${backupVenue.walkInGroupCapacity}, 'active', now())`;
}

test.runIf(pgAvailable).each(["venue objection", "backup pivot"])("members whose booking notice waits for quiet hours hear the booking and reminders after a venue swap (%s)", async trigger => {
  const size = 3;
  const pivot = trigger === "backup pivot";
  const url = await migratedDb(pivot ? "held_notice_pivot" : "held_notice_swap");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const app = APPS.friendship;
  const networkId = "friendship:nyc";
  const secret = "synthetic-held-notice-swap-turn-secret";
  const people = [
    { name: "Ari", e164: "+12125550381" },
    { name: "Blair", e164: "+12125550382" },
    { name: "Charlie", e164: "+12125550383" },
  ];
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550380", clock, log: () => {}, provider: {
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
    tokens: "reviewer@friendship:swap-reviewer,safety@friendship:swap-safety",
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const request = (path: string, init: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer swap-reviewer", "content-type": "application/json" };
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const answer = async (messageId: string, from: string, text: string, status = 200) => {
    const input: TurnRequest = { app: publicAppId(app.id), from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
    const response = await post(TURN_PATH, messageId, input);
    const outcome = await response.json() as TurnResponse;
    expect(response.status, `${messageId}: ${JSON.stringify(outcome)}`).toBe(status);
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
        method: "POST", headers: { authorization: "Bearer swap-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Venue swap fixture" }),
      });
    }
    const ids = members.map(member => member.id);
    const now = clock.now();
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(...ids);
    const stated = { windows: [{ start: now, end: now + 7 * DAY }], at: now - 1, until: now + 7 * DAY };
    const plan: plans.Plan = {
      id: "venue_swap_reminders", city: "nyc", activityId: "day_hike", venueId: "inwood-hill",
      place: { name: "Inwood Hill Park", area: "Inwood" }, window: { start: now + 5 * DAY, end: now + 5 * DAY + 4 * HOUR },
      invited: ids, alternates: [], partner: false, size: { min: 3, target: size, max: size }, quorum: 3,
      probeDeadline: now + 3 * DAY, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
    };
    if (pivot) await fillBookedVenue(sql, app.id, plan.window.start - HOUR, plan.window.end);
    await runtime().unitOfWork(net => {
      net.importState({ ...net.exportState(), members: fixture.net.exportState().members.map(member => ({ ...member, stated })) });
      net["submitPlan"](plan, now);
    });
    await service.reviewJudgeTick();
    const [review] = ((await (await request("/apps/friendship/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
    if (!review) throw new Error("The plan did not reach review");
    expect((await request(`/apps/friendship/review/${encodeURIComponent(review.oppId)}`, {
      method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: review.revision }),
    })).status).toBe(200);
    for (const [index, person] of people.entries()) {
      // Charlie completes the group at 8:30 AM New York time, inside the quiet hours (9 PM to 9 AM) of Ari and Blair.
      if (index === size - 1) clock.set(Date.UTC(2026, 10, 17, 13, 30));
      await answer(`yes-${index}`, person.e164, "yes", pivot && index === size - 1 ? 409 : 200);
    }
    const oppId = review.oppId;
    expect((await runtime().pg.load())?.opps.find(o => o.id === oppId)?.bookedTold).toEqual([ids[2]]);
    const before = calls.length;
    if (!pivot) await answer("swap", people[2]!.e164, "Can we go somewhere else? That place is too far for me.");
    const swapped = (await runtime().pg.load())?.opps.find(o => o.id === oppId);
    expect(swapped).toMatchObject({ stage: "scheduled", scheduleRevision: 1, ...(pivot ? { venue: backupVenue.name, backupPivoted: true } : {}) });
    expect(swapped?.venue).not.toBe("Inwood Hill Park");
    for (let hour = 0; hour < 6 * 24; hour++) {
      clock.advance(HOUR);
      await runtime().tick();
      await runtime().deliver();
    }
    expect((await runtime().pg.load())?.opps.find(o => o.id === oppId)?.bookedTold).toEqual(expect.arrayContaining(ids));
    for (const [index, person] of people.slice(0, 2).entries()) {
      const others = people.filter((_, other) => other !== index).map(other => other.name).join(", ");
      const texts = calls.slice(before).filter(call => call.to === person.e164).map(call => call.text);
      expect(texts).toEqual(expect.arrayContaining([expect.stringContaining(`Saturday 2 PM at ${swapped!.venue} (${swapped!.venueArea}), with ${others}.`)]));
      expect(texts.some(text => text.includes("Quick tweak"))).toBe(false);
    }
    for (const person of people) {
      expect(calls.slice(before).filter(call => call.to === person.e164).map(call => call.text))
        .toEqual(expect.arrayContaining([`Reminder: Saturday 2 PM at ${swapped!.venue}. Have fun! If something comes up, just tell me.`]));
    }
    expect(await sql`select id from platform.outbound where app_id=${app.id} and opportunity_id=${oppId}
      and status='suppressed_ineligible' and coalesce(note, last_error)='booking_reminder_changed'`).toHaveLength(0);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 300_000);

