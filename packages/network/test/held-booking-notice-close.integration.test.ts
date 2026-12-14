import { expect, test } from "vitest";
import { HOUR, SimClock, type Proposal } from "@thenetwork/core";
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
import { Mini } from "./mini.ts";

const nyHour = (t: number) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", hour: "2-digit" }).format(t));

// spec/meetingSettlement.md, "Claim a cancellation only for a member who received booking details"
test.runIf(pgAvailable)("a member whose booking notice waits for quiet hours hears that the meeting is off when the other member cancels", async () => {
  const url = await migratedDb("held_notice_close");
  const clock = new SimClock(Date.UTC(2026, 10, 16, 17));
  const app = APPS.friends;
  const networkId = "friends:nyc";
  const secret = "synthetic-held-notice-close-turn-secret";
  const people = [{ name: "Ari", e164: "+12125550391" }, { name: "Blair", e164: "+12125550392" }];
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
    tokens: "reviewer@friends:close-reviewer,safety@friends:close-safety",
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const request = (path: string, init: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer close-reviewer", "content-type": "application/json" };
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const answer = async (messageId: string, from: string, text: string) => {
    const input: TurnRequest = { app: app.id, from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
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
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const members = [];
    for (const person of people) {
      const joined = await service.accounts.join(app, { e164: person.e164, personId: null }, {
        firstName: person.name, age: 30, homeCity: "nyc", neighborhood: "Greenpoint", interests: ["climbing", "hiking"],
        consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.name}`);
      members.push({ id: joined.membership.memberId, name: person.name, age: 30 });
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/friends/members/${encodeURIComponent(joined.membership.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer close-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Held notice close fixture" }),
      });
    }
    const ids = members.map(member => member.id);
    const now = clock.now();
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(...ids);
    const proposal: Proposal = {
      id: "held-close", kind: "intro", participants: ids, alternates: [], objective: "a climbing session", category: "hobby", city: "nyc",
      window: { start: now + 24 * HOUR, end: now + 5 * 24 * HOUR }, score: 0.5, exploration: false, explanations: {}, generator: "player", createdAt: now,
      components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 },
    };
    await runtime().unitOfWork(net => {
      net.importState({ ...net.exportState(), members: fixture.net.exportState().members });
      net.submitProposal(proposal);
    });
    let review: ReviewItem | undefined;
    for (let i = 0; i < 48 && !review; i++) {
      await hour();
      await service.reviewJudgeTick();
      [review] = ((await (await request("/apps/friends/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
    }
    if (!review) throw new Error("The proposal did not reach review");
    expect((await request(`/apps/friends/review/${encodeURIComponent(review.oppId)}`, {
      method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: review.revision }),
    })).status).toBe(200);
    const oppId = review.oppId;
    const state = async () => (await runtime().pg.load())!;
    const probed = async (id: string) => (await state()).members.find(m => m.id === id)?.awaiting?.kind === "probe";
    const e164 = (id: string) => people[ids.indexOf(id)]!.e164;
    let first: string | undefined;
    for (let i = 0; i < 72 && !first; i++) { await hour(); for (const id of ids) if (!first && await probed(id)) first = id; }
    if (!first) throw new Error("No probe went out");
    const second = ids.find(id => id !== first)!;
    await answer("yes-first", e164(first), "yes");
    let secondProbed = false;
    for (let i = 0; i < 72 && !secondProbed; i++) { await hour(); secondProbed = await probed(second); }
    expect(secondProbed).toBe(true);
    // The second yes lands at 8:30 AM New York time, inside the first member's quiet hours (9 PM to 9 AM).
    while (nyHour(clock.now()) !== 8) clock.advance(HOUR);
    clock.advance(30 * 60_000);
    await answer("yes-second", e164(second), "yes");
    const booked = (await state()).opps.find(o => o.id === oppId)!;
    expect(booked.stage).toBe("scheduled");
    expect(booked.bookedTold).toEqual([second]);
    const before = calls.length;
    await answer("drop", e164(second), "Sorry, I can't make it anymore, count me out.");
    expect((await state()).opps.find(o => o.id === oppId)?.stage).toBe("closed");
    for (let i = 0; i < 48; i++) await hour();
    // The first member never got the booking notice, so no booked cancellation either: one neutral release after quiet hours.
    const toFirst = calls.slice(before).filter(call => call.to === e164(first!));
    const released = toFirst.filter(call => call.text.includes("That one didn't come together this time."));
    expect(released).toHaveLength(1);
    expect(nyHour(released[0]!.at)).toBeGreaterThanOrEqual(9);
    expect(toFirst.filter(call => /You're both in|this one is off/.test(call.text))).toEqual([]);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 600_000);
