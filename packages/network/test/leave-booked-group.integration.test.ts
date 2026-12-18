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
  { size: 4, notice: "The rest of you are still on.", reminder: true },
  { size: 3, notice: "this one is off now", reminder: false },
] as const;

test.runIf(pgAvailable).each(cases)("the others in a booked group of $size hear the truth when one member leaves the app", async ({ size, notice, reminder }) => {
  await leaveGroup(size, "booked", notice, reminder);
}, 300_000);

test.runIf(pgAvailable)("the others in a group plan that is still asking get booked when one invitee leaves the app", async () => {
  await leaveGroup(4, "probing", "You're in", true);
}, 300_000);

async function leaveGroup(size: 3 | 4, phase: "booked" | "probing", notice: string, reminder: boolean) {
  const url = await migratedDb(`leave_${phase}_group_${size}`);
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const app = APPS.friendship;
  const networkId = "friendship:nyc";
  const secret = "synthetic-leave-booked-group-turn-secret";
  const people = [
    { name: "Ari", e164: "+12125550381" },
    { name: "Blair", e164: "+12125550382" },
    { name: "Charlie", e164: "+12125550383" },
    { name: "Drew", e164: "+12125550384" },
  ].slice(0, size);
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
    tokens: "reviewer@friendship:leave-reviewer,safety@friendship:leave-safety",
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const request = (path: string, init: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer leave-reviewer", "content-type": "application/json" };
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
        method: "POST", headers: { authorization: "Bearer leave-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Leave fixture" }),
      });
    }
    const ids = members.map(member => member.id);
    const leaver = ids[2]!;
    const now = clock.now();
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(...ids);
    const stated = { windows: [{ start: now, end: now + 7 * DAY }], at: now - 1, until: now + 7 * DAY };
    const plan: plans.Plan = {
      id: "leave_booked_group", city: "nyc", activityId: "day_hike", venueId: "inwood-hill",
      place: { name: "Inwood Hill Park", area: "Inwood" }, window: { start: now + 5 * DAY, end: now + 5 * DAY + 4 * HOUR },
      invited: ids, alternates: [], partner: false, size: { min: 3, target: size, max: size }, quorum: 3,
      probeDeadline: now + 3 * DAY, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
    };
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
    const before = phase === "probing" ? calls.length : 0;
    let lastYesReplies: string[] = [];
    if (phase === "probing") {
      for (const index of [0, 1]) await answer(`yes-${index}`, people[index]!.e164, "yes");
      expect((await runtime().pg.load())?.opps.find(o => o.id === review.oppId)).toMatchObject({ stage: "probing" });
      await answer("leave", people[2]!.e164, "leave friends");
      const lastYes = await answer("yes-3", people[3]!.e164, "yes");
      lastYesReplies = lastYes.outcome === "handled" ? lastYes.replies : [];
    } else {
      for (const [index, person] of people.entries()) await answer(`yes-${index}`, person.e164, "yes");
      expect((await runtime().pg.load())?.opps.find(o => o.id === review.oppId)).toMatchObject({ stage: "scheduled", bookedTold: expect.arrayContaining(ids) });
      for (const [index, person] of people.entries()) if (index !== 2) await answer(`thanks-${index}`, person.e164, "Great, see you there.");
    }
    const after = phase === "probing" ? before : calls.length;
    if (phase === "booked") await answer("leave", people[2]!.e164, "leave friends");
    for (let hour = 0; hour < 5 * 24; hour++) {
      clock.advance(HOUR);
      await runtime().tick();
      await runtime().deliver();
    }
    const others = people.filter((_, index) => index !== 2);
    const heard = (person: typeof people[number]) => calls.slice(after).filter(call => call.to === person.e164).map(call => call.text);
    for (const person of phase === "probing" ? people.slice(0, 2) : others) {
      expect(heard(person)).toEqual(expect.arrayContaining([expect.stringContaining(notice)]));
    }
    if (phase === "probing") expect([...lastYesReplies, ...heard(people[3]!)]).toEqual(expect.arrayContaining([expect.stringContaining(notice)]));
    for (const person of others) expect(heard(person).some(text => text.startsWith("Reminder:"))).toBe(reminder);
    const state = await runtime().pg.load();
    if (phase === "probing") expect(state?.opps.find(o => o.id === review.oppId)).toMatchObject({ stage: "scheduled", participants: ids.filter(id => id !== leaver) });
    expect(JSON.stringify({ ...state, declinedIds: [] })).not.toContain(leaver);
    expect(await sql`select 1 from network.participations where app_id=${app.id} and member_id=${leaver}`).toHaveLength(0);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}
