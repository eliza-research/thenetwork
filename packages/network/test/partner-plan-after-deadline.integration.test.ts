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
import { interruptionSampleBucket } from "../src/interruption-feedback.ts";
import type { ReviewItem } from "../src/network.ts";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

// A partner plan follows the plan probe deadline rule: the earlier of probeWindowHours after it is made
// and deadlineBeforeStartHours before the start (engine config.ts). A group plan that closes at its own
// deadline with two yeses cannot start a partner plan that still has time to ask anyone, so the two
// yes-sayers get the next fallback (docs/network.md "Falls short": a public event, then next week).
test.runIf(pgAvailable)("two yeses of a group plan that closes at its probe deadline get the public event, not a partner plan that cannot ask", async () => {
  const url = await migratedDb("partner_plan_after_deadline");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.ntwrk;
  const networkId = "ntwrk:nyc";
  const secret = "synthetic-partner-plan-after-deadline";
  const people = [
    { name: "Ari", e164: "+12125550681" },
    { name: "Blair", e164: "+12125550682" },
    { name: "Charlie", e164: "+12125550683" },
    { name: "Dana", e164: "+12125550684" },
  ];
  const calls: (SendRequest & { at: number })[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550680", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push({ ...request, at: clock.now() });
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@ntwrk:partner-reviewer",
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const request = (path: string, init: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer partner-reviewer", "content-type": "application/json" };
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, text: string) => {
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
  const advance = async (until: number) => {
    while (clock.now() < until) {
      clock.advance(Math.min(HOUR, until - clock.now()));
      await runtime().tick();
      await runtime().deliver();
    }
  };
  const approve = async () => {
    await service.reviewJudgeTick();
    const [item] = ((await (await request("/apps/ntwrk/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
    if (!item) return undefined;
    expect((await request(`/apps/ntwrk/review/${encodeURIComponent(item.oppId)}`, {
      method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: item.revision }),
    })).status).toBe(200);
    return item.oppId;
  };
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const members = [];
    for (const person of people) {
      const invited = await service.accounts.invite(app, person.e164);
      if (!invited) throw new Error(`Fixture invitation refused for ${person.name}`);
      const joined = await service.accounts.join(app, { e164: person.e164, personId: invited.personId }, {
        firstName: person.name, age: 30, homeCity: "nyc", neighborhood: "Gowanus", interests: ["climbing"],
        consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.name}`);
      members.push({ id: joined.membership.memberId, name: person.name, age: 30 });
      await adapter.engaged(person.e164);
    }
    const ids = members.map(member => member.id);
    const now = clock.now();
    const start = now + 3 * DAY;
    await sql`insert into network.public_event_imports (source, checked_at) values ('nyc-parks', ${new Date(now)})`;
    await sql`insert into network.public_events (source, source_id, city, source_url, title, venue, area, latitude, longitude, starts_at, ends_at, category, tags)
      values ('nyc-parks', '7101', 'nyc', 'https://www.nycgovparks.org/events/fixture-climb', 'Intro Climbing Night', 'Red Hook Recreation Center', 'Red Hook',
        40.67, -74.01, ${new Date(now + 4 * DAY)}, ${new Date(now + 4 * DAY + 2 * HOUR)}, 'hobby', ${["climbing"]})`;
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(...ids);
    const stated = { windows: [{ start: now, end: now + 7 * DAY }], at: now - 1, until: now + 7 * DAY };
    const plan: plans.Plan = {
      id: "partner_after_deadline", city: "nyc", activityId: "bouldering",
      place: { name: "Brooklyn Boulders", area: "Gowanus" }, window: { start, end: start + 2 * HOUR },
      invited: ids, alternates: [], partner: false, size: { min: 3, target: 4, max: 4 }, quorum: 3,
      probeDeadline: start - 30 * HOUR, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
    };
    await runtime().unitOfWork(net => {
      net.importState({ ...net.exportState(), members: fixture.net.exportState().members.map(member => ({ ...member, stated })) });
      net["submitPlan"](plan, now);
    });
    const group = await approve();
    if (!group) throw new Error("The group plan did not reach review");
    const yesSayers = people.filter((_, index) => interruptionSampleBucket(app.id, ids[index]!, group) !== 0).slice(0, 2);
    expect(yesSayers).toHaveLength(2);
    const invited = (person: { e164: string }) => calls.some(call => call.to === person.e164 && call.text.includes("Want in?"));
    await advance(now + 6 * HOUR);
    expect(yesSayers.every(invited)).toBe(true);
    for (const person of yesSayers) await say(`yes-${person.name}`, person.e164, "yes");
    const mark = calls.length;
    for (let at = clock.now() + HOUR; clock.now() < plan.probeDeadline + 12 * HOUR; at += HOUR) {
      if (at % DAY < HOUR) await sql`update network.public_event_imports set checked_at=${new Date(at)}`;
      await advance(at);
    }
    const state = (await runtime().pg.load())!;
    expect(state.opps.find(o => o.id === group)!.stage).toBe("closed");
    const partnerPlans = state.opps.filter(o => o.plan?.partner).map(o => ({ stage: o.stage, probeDeadline: o.plan!.probeDeadline, createdAt: o.createdAt }));
    const heard = (person: { e164: string }) => calls.slice(mark).filter(call => call.to === person.e164).map(call => call.text);
    const event = (text: string) => text.startsWith("That plan didn't come together, but Intro Climbing Night is on");
    expect({ partnerPlans, eventTexts: yesSayers.map(person => heard(person).filter(event).length) })
      .toEqual({ partnerPlans: [], eventTexts: [1, 1] });
  } finally {
    await loopback?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 300_000);
