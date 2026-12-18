import { expect, test } from "vitest";
import { publicAppId, HOUR, SimClock, type Proposal } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { ReviewItem } from "../src/network.ts";
import { copy } from "../src/copy.ts";
import { Mini } from "./mini.ts";

const nyHour = (t: number) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", hour: "2-digit" }).format(t));
const release = "That one didn't come together this time.";
const people = [{ name: "Ari", e164: "+12125550391" }, { name: "Blair", e164: "+12125550392" }, { name: "Cam", e164: "+12125550393" }];

/**
 * Books `size` members through the real service. The last yes lands at 8:30 AM New York time, inside the quiet hours
 * (9 PM to 9 AM) of each earlier member, so their booking notice waits; members at `noQuiet` have no quiet hours.
 */
async function heldBooking(db: string, size: number, noQuiet: number[]) {
  const url = await migratedDb(db);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 17));
  const app = APPS.friendship;
  const networkId = "friendship:nyc";
  const secret = "synthetic-held-notice-close-turn-secret";
  const roster = people.slice(0, size);
  const calls: (SendRequest & { at: number })[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550390", clock, log: () => {}, provider: {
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
    tokens: "reviewer@friendship:close-reviewer,safety@friendship:close-safety",
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer close-reviewer", "content-type": "application/json" };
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
  const hour = async () => { clock.advance(HOUR); await runtime().tick(); await runtime().deliver(); };
  const reviews = async () => ((await (await request("/apps/friendship/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
  const decide = async (item: ReviewItem, decision: "approve" | "reject") => expect((await request(`/apps/friendship/review/${encodeURIComponent(item.oppId)}`, {
    method: "POST", headers: staff, body: JSON.stringify({ decision, revision: item.revision }),
  })).status).toBe(200);
  const state = async () => (await runtime().pg.load())!;
  const stop = async () => {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  };
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const members = [];
    for (const person of roster) {
      const joined = await service.accounts.join(app, { e164: person.e164, personId: null }, {
        firstName: person.name, age: 30, homeCity: "nyc", neighborhood: "Greenpoint", interests: ["climbing", "hiking"],
        consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.name}`);
      members.push({ id: joined.membership.memberId, name: person.name, age: 30 });
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/friendship/members/${encodeURIComponent(joined.membership.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer close-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Held notice close fixture" }),
      });
    }
    const ids = members.map(member => member.id);
    const e164 = (id: string) => roster[ids.indexOf(id)]!.e164;
    const now = clock.now();
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(...ids);
    const proposal: Proposal = {
      id: "held-close", kind: size > 2 ? "group" : "intro", participants: ids, alternates: [], objective: "a climbing session", category: "hobby", city: "nyc",
      window: { start: now + 24 * HOUR, end: now + 5 * 24 * HOUR }, score: 0.5, exploration: false, explanations: {}, generator: "player", createdAt: now,
      components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 },
    };
    await runtime().unitOfWork(net => {
      net.importState({ ...net.exportState(), members: fixture.net.exportState().members });
      net.submitProposal(proposal);
    });
    for (const index of noQuiet) await answer(`quiet-off-${index}`, roster[index]!.e164, "quiet hours off");
    let review: ReviewItem | undefined;
    for (let i = 0; i < 48 && !review; i++) {
      await hour();
      await service.reviewJudgeTick();
      [review] = await reviews();
    }
    if (!review) throw new Error("The proposal did not reach review");
    await decide(review, "approve");
    const oppId = review.oppId;
    const probed = async (id: string) => (await state()).members.find(m => m.id === id)?.awaiting?.kind === "probe";
    const yes: string[] = [];
    while (yes.length < ids.length) {
      let next: string | undefined;
      for (let i = 0; i < 72 && !next; i++) { await hour(); for (const id of ids) if (!next && !yes.includes(id) && await probed(id)) next = id; }
      if (!next) throw new Error(`No probe went out after ${yes.length} yes`);
      if (yes.length === ids.length - 1) {
        while (nyHour(clock.now()) !== 8) clock.advance(HOUR);
        clock.advance(30 * 60_000);
      }
      await answer(`yes-${yes.length}`, e164(next), "yes");
      yes.push(next);
    }
    const booked = (await state()).opps.find(o => o.id === oppId)!;
    expect(booked.stage).toBe("scheduled");
    return { clock, adapter, calls, runtime, service, answer, hour, reviews, decide, state, e164, ids, oppId, yes, booked, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const drop = "Sorry, I can't make it anymore, count me out.";

// spec/meetingSettlement.md, "Claim a cancellation only for a member who received booking details"
test.runIf(pgAvailable)("a member whose booking notice waits for quiet hours hears that the meeting is off when the other member cancels", async () => {
  const { calls, state, answer, hour, e164, oppId, yes, booked, stop } = await heldBooking("held_notice_close", 2, []);
  try {
    const [first, second] = yes as [string, string];
    expect(booked.bookedTold).toEqual([second]);
    const before = calls.length;
    await answer("drop", e164(second), drop);
    expect((await state()).opps.find(o => o.id === oppId)?.stage).toBe("closed");
    for (let i = 0; i < 48; i++) await hour();
    // The first member never got the booking notice, so no booked cancellation either: one neutral release after quiet hours.
    const toFirst = calls.slice(before).filter(call => call.to === e164(first));
    const released = toFirst.filter(call => call.text.includes(release));
    expect(released).toHaveLength(1);
    expect(nyHour(released[0]!.at)).toBeGreaterThanOrEqual(9);
    expect(toFirst.filter(call => /You're both in|this one is off/.test(call.text))).toEqual([]);
  } finally { await stop(); }
}, 600_000);

// The reviewer's case: the meeting starts at 8:45 AM and the other member cancels at 8:30 AM. The release waits for the end of
// quiet hours (9 AM), after the start. Its neutral text claims no meeting, so it still goes.
test.runIf(pgAvailable)("the release still goes when quiet hours hold it until after the meeting start", async () => {
  const { clock, adapter, calls, runtime, answer, hour, e164, yes, booked, stop } = await heldBooking("held_notice_close_late", 2, []);
  try {
    const [first, second] = yes as [string, string];
    const start = clock.now() + 15 * 60_000;
    await runtime().unitOfWork(net => {
      const state = net.exportState();
      net.importState({ ...state, opps: state.opps.map(o => o.id === booked.id ? { ...o, meetingAt: start } : o) });
    });
    const before = calls.length;
    await answer("drop", e164(second), drop);
    for (let i = 0; i < 24; i++) await hour();
    const released = calls.slice(before).filter(call => call.to === e164(first) && call.text.includes(release));
    expect(await adapter.queue.statusOf(`opportunity-release:${booked.id}:${first}`)).toBe("sent");
    expect(released).toHaveLength(1);
    expect(released[0]!.at).toBeGreaterThan(start);
  } finally { await stop(); }
}, 600_000);

// A group of three: the two members left get an offer to meet as two. It waits in review and is rejected before it asks them.
test.runIf(pgAvailable)("a held member hears the release when the offer to meet as two closes before it asks them; a told member gets none", async () => {
  const { calls, service, state, answer, hour, reviews, decide, e164, ids, oppId, yes, booked, stop } = await heldBooking("held_notice_close_group", 3, [1]);
  try {
    const dropper = yes[2]!;
    const told = ids[1]!;
    const held = ids.find(id => id !== told && id !== dropper)!;
    expect(dropper).not.toBe(told);
    expect(booked.bookedTold).toEqual(expect.arrayContaining([told, dropper]));
    expect(booked.bookedTold).not.toContain(held);
    const before = calls.length;
    await answer("drop", e164(dropper), drop);
    const pivot = (await state()).opps.find(o => o.pivotFromGroup === oppId);
    expect(pivot?.stage).toBe("review");
    let item: ReviewItem | undefined;
    for (let i = 0; i < 12 && !item; i++) {
      await service.reviewJudgeTick();
      item = (await reviews()).find(r => r.oppId === pivot!.id);
      if (!item) await hour();
    }
    if (!item) throw new Error("The offer to meet as two did not reach review");
    await decide(item, "reject");
    for (let i = 0; i < 48; i++) await hour();
    const toHeld = calls.slice(before).filter(call => call.to === e164(held));
    expect(toHeld.filter(call => call.text.includes(release))).toHaveLength(1);
    expect(toHeld.filter(call => /You're both in|this one is off|one-on-one/.test(call.text))).toEqual([]);
    const toTold = calls.slice(before).filter(call => call.to === e164(told));
    expect(toTold.filter(call => call.text.includes(copy.dropNotice("", false)))).toHaveLength(1);
    expect(toTold.filter(call => call.text.includes(release))).toEqual([]);
  } finally { await stop(); }
}, 600_000);

// spec/meetingSettlement.md: the queue admits that release only for a seat whose member did not get the booking details.
test.runIf(pgAvailable)("the queue refuses a release row for a member who got the booking details", async () => {
  const { clock, adapter, calls, runtime, answer, hour, e164, ids, oppId, yes, booked, stop } = await heldBooking("held_notice_close_told", 3, [1]);
  try {
    const told = ids[1]!;
    expect(booked.bookedTold).toContain(told);
    expect(yes[2]).not.toBe(told);
    const before = calls.length;
    await answer("drop", e164(yes[2]!), drop);
    const staleId = `opportunity-release:${oppId}:${told}`;
    await runtime().unitOfWork(() => {
      runtime().unit.sends.push({ id: staleId, memberId: told, to: e164(told), kind: "transactional", body: copy.declinedQuiet,
        type: "cancellation", oppId, proactive: false, system: false, ts: clock.now() });
    });
    await hour();
    expect(await adapter.queue.statusOf(staleId)).toBe("suppressed_ineligible");
    expect(calls.slice(before).filter(call => call.to === e164(told) && call.text.includes(release))).toEqual([]);
  } finally { await stop(); }
}, 600_000);
