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

const cases = [
  { publicEvent: true },
  { publicEvent: false },
] as const;

test.runIf(pgAvailable).each(cases)("a yes-sayer hears that the plan did not come together when the offer budget holds back the public event (event $publicEvent)", async ({ publicEvent }) => {
  const url = await migratedDb(`plan_event_fallback_${publicEvent}`);
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.friendship;
  const networkId = "friendship:nyc";
  const secret = "synthetic-plan-event-fallback-turn-secret";
  const people = [
    { name: "Ari", e164: "+12125550391" },
    { name: "Blair", e164: "+12125550392" },
    { name: "Charlie", e164: "+12125550393" },
  ];
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550390", clock, log: () => {}, provider: {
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
    tokens: "reviewer@friendship:event-reviewer,safety@friendship:event-safety",
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const request = (path: string, init: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer event-reviewer", "content-type": "application/json" };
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
    return outcome;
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
        method: "POST", headers: { authorization: "Bearer event-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Plan event fixture" }),
      });
    }
    const ids = members.map(member => member.id);
    const now = clock.now();
    if (publicEvent) {
      await sql`insert into network.public_event_imports (source, checked_at) values ('nyc-parks', ${new Date(now)})`;
      await sql`insert into network.public_events (source, source_id, city, source_url, title, venue, area, latitude, longitude, starts_at, ends_at, category, tags)
        values ('nyc-parks', '7001', 'nyc', 'https://www.nycgovparks.org/events/fixture-hike', 'Guided Forest Hike', 'Inwood Hill Park', 'Inwood',
          40.87, -73.92, ${new Date(now + 5 * DAY)}, ${new Date(now + 5 * DAY + 2 * HOUR)}, 'hobby', ${["hiking"]})`;
    }
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(...ids);
    const stated = { windows: [{ start: now, end: now + 8 * DAY }], at: now - 1, until: now + 8 * DAY };
    const plan: plans.Plan = {
      id: "plan_event_fallback", city: "nyc", activityId: "day_hike", venueId: "inwood-hill",
      place: { name: "Inwood Hill Park", area: "Inwood" }, window: { start: now + 6 * DAY, end: now + 6 * DAY + 4 * HOUR },
      invited: ids, alternates: [], partner: false, size: { min: 3, target: 3, max: 3 }, quorum: 3,
      probeDeadline: now + 3 * DAY + 12 * HOUR, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
    };
    await runtime().unitOfWork(net => {
      net.importState({ ...net.exportState(), members: fixture.net.exportState().members.map(member => ({
        ...member, stated, ...(member.id === ids[0] ? { unsol: { state: [now - DAY] } } : {}),
      })) });
      net["submitPlan"](plan, now);
    });
    await service.reviewJudgeTick();
    const [review] = ((await (await request("/apps/friendship/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
    if (!review) throw new Error("The plan did not reach review");
    expect((await request(`/apps/friendship/review/${encodeURIComponent(review.oppId)}`, {
      method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: review.revision }),
    })).status).toBe(200);
    const invited = () => calls.filter(call => call.to === people[0]!.e164 && call.text.includes("Want in?"));
    for (let hour = 0; hour < 24 && !invited().length; hour++) {
      clock.advance(HOUR);
      await runtime().tick();
      await runtime().deliver();
    }
    expect(invited()).toHaveLength(1);
    await answer("yes-ari", people[0]!.e164, "yes");
    const before = calls.length;
    for (let hour = 0; hour < 4 * 24; hour++) {
      clock.advance(HOUR);
      if (publicEvent && hour % 24 === 0) await sql`update network.public_event_imports set checked_at=${new Date(clock.now())}`;
      await runtime().tick();
      await runtime().deliver();
    }
    const opp = (await runtime().pg.load())?.opps.find(o => o.id === review.oppId);
    expect(opp?.stage).toBe("closed");
    const heard = () => calls.slice(before).filter(call => call.to === people[0]!.e164).map(call => call.text);
    expect(heard().some(text => text.includes("didn't come together"))).toBe(false);
    const next = await answer("ask-ari", people[0]!.e164, "Can you find me someone to go hiking with?");
    expect(next.outcome).toBe("handled");
    expect((next.outcome === "handled" ? next.replies.join(" ") : "").split("That plan didn't come together this time.").length - 1).toBe(1);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 300_000);
