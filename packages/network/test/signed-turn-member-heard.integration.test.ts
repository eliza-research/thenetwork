import { expect, test } from "vitest";
import { publicAppId, type AppId, DAY, HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import type { PeopleStore } from "../../platform/src/store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { phoneChangeLinkReply } from "../service/phone-change-link.ts";
import { PHOTO_TEXT } from "../service/photoIntake.ts";
import { PHOTO_RELAY_TEXT } from "../service/photoRelayFlow.ts";
import { NetworkService } from "../service/service.ts";
import type { ReviewItem } from "../src/network.ts";

// spec/outreachPolicy.md, "Pause new offers after two unanswered invitations":
// "A current message from the member's thread clears their unanswered entries, resets the
// thread counters, and updates the last engagement time." Each signed text counts once,
// whether the Network reads it or a command answers it before the Network.
const CASES = [
  // Answered outside the Network, not counted on develop.
  { label: "show my profile", text: "show my profile", reply: /^Here is your saved The Network profile/ },
  { label: "UNSHARE", text: "UNSHARE", reply: /^Done\. Nothing is shared/ },
  { label: "my domains", text: "my domains", reply: /^Active domains: / },
  { label: "CHECK INVITE", text: `CHECK INVITE mir_${"0".repeat(32)}`, reply: /^I couldn't find a current invitation/ },
  // Already counted on develop: still exactly once.
  { label: "change my number", text: "change my number", reply: phoneChangeLinkReply(`https://${APPS.ntwrk.domain}`) },
  { label: "a plain message the Network reads", text: "Sounds good, thanks for checking in", reply: undefined },
] as const;

async function boot(name: string) {
  const url = await migratedDb(name);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const networkId = "ntwrk:nyc";
  const secret = `synthetic-signed-heard-${name}`;
  const people = ["Ari", "Blair", "Cam", "Dana"].map((first, i) => ({ first, e164: `+1212555071${i}` }));
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: APPS.ntwrk.id, from: "+12125550719", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  // Photo answers go out on the love runtime (service.ts photoIntake and photoRelayFlow replies).
  const loveAdapter = new BlooioAdapter({ app: APPS.love.id, from: "+12125550729", clock, log: () => {}, provider: {
    kind: "sim", send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }),
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: (_net, rt) => rt.app.id === APPS.love.id ? loveAdapter : adapter, notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }, { id: "love:nyc", matchingEnabled: false }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@ntwrk:heard-reviewer,safety@ntwrk:heard-safety",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, text: string, o: { receivedAt?: number; app?: AppId } = {}) => {
    const input: TurnRequest = { from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: o.receivedAt ?? clock.now(),
      ...(o.app ? { app: publicAppId(o.app) } : {}) };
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
  /** Joins a person to an app by text and passes the staff age and liveness checks. */
  const join = async (appId: "ntwrk" | "love", index: number) => {
    const person = people[index]!;
    const app = appId === "love" ? appId : undefined;
    await say(`${appId}-join-${index}-hello`, person.e164, appId === "ntwrk" ? "hello" : "love", { app });
    const joined = await say(`${appId}-join-${index}`, person.e164, `${person.first}, 30`, { app });
    if (joined.outcome !== "handled" || !joined.memberId) throw new Error(`Fixture join refused for ${person.first}: ${JSON.stringify(joined)}`);
    await adapter.engaged(person.e164);
    for (const check of ["age", "liveness"]) await request(`/apps/${appId}/members/${encodeURIComponent(joined.memberId)}/verify`, {
      method: "POST", headers: { authorization: "Bearer heard-safety", "content-type": "application/json" },
      body: JSON.stringify({ check, result: "pass", note: "Signed heard fixture" }),
    });
    return joined.memberId;
  };
  await service.start();
  loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
  const close = async () => {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  };
  return { clock, people, calls, service, request, say, join, close, rt: service.runtimes.get(networkId)! };
}

const memberState = (rt: { unitOfWork<T>(fn: (n: unknown) => T): Promise<T> }, id: string) => rt.unitOfWork(net => {
  const m = (net as { members: Map<string, { onlyWhenAsked: boolean; msgsIn: number; replies?: number[] }> }).members.get(id)!;
  return { paused: m.onlyWhenAsked, msgsIn: m.msgsIn, replies: m.replies?.length ?? 0 };
});

test.runIf(pgAvailable).each(CASES)("a member with two unanswered invitations who texts $label is heard once and gets the next invitation", async c => {
  const f = await boot(`signed_heard_${c.label.replace(/\W+/g, "_").toLowerCase()}`);
  const { clock, people, calls, service, request, say, rt } = f;
  const staff = { authorization: "Bearer heard-reviewer", "content-type": "application/json" };
  try {
    const ids: string[] = [];
    for (const index of people.keys()) ids.push(await f.join("ntwrk", index));
    await rt.identities();
    const [ari] = ids as [string];
    const run = async (hours: number) => {
      for (let hour = 0; hour < hours; hour++) {
        clock.advance(HOUR);
        await rt.tick();
        await rt.deliver();
      }
    };
    const propose = async (other: string, id: string) => {
      const created = await rt.unitOfWork(net => {
        const now = clock.now();
        const members = (net as unknown as { members: Map<string, { stage: string }> }).members;
        for (const member of ids) members.get(member)!.stage = "active";
        (net as unknown as { fromProposal(p: Record<string, unknown>, origin: string, now: number): unknown }).fromProposal({
          id, kind: "intro", participants: [ari, other], alternates: [], objective: "a hike", category: "social", city: "nyc",
          window: { start: now, end: now + 7 * DAY }, score: 0.9,
          components: { fit: 0.9, mutualBenefit: 0.9, warmPath: 0, novelty: 0.9, timingFit: 0.9, activationCost: 0,
            interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9 },
          exploration: false, explanations: { [ari]: "good fit", [other]: "good fit" }, generator: "test", createdAt: now,
        }, "player", now);
        return net.opps.has(id);
      });
      if (!created) return false;
      await rt.tick();
      await service.reviewJudgeTick();
      const items = ((await (await request("/apps/ntwrk/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
      const item = items.find(entry => entry.oppId === id);
      if (!item) throw new Error(`${id} did not reach review`);
      expect((await request(`/apps/ntwrk/review/${encodeURIComponent(id)}`, {
        method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: item.revision }),
      })).status).toBe(200);
      return true;
    };
    const invitationsToAri = () => calls.filter(call => call.to === people[0]!.e164 && call.text.startsWith("Quick check, no names yet"));

    expect(await propose(ids[1]!, "heard-first")).toBe(true);
    await run(4 * 24);
    expect(invitationsToAri()).toHaveLength(1);
    expect(await propose(ids[2]!, "heard-second")).toBe(true);
    await run(4 * 24);
    expect(invitationsToAri()).toHaveLength(2);
    const before = await memberState(rt, ari);
    expect(before.paused).toBe(true);

    const at = clock.now();
    const sent = await say("ari-text", people[0]!.e164, c.text, { receivedAt: at });
    console.log(`[heard] ${c.label}: ${JSON.stringify({ outcome: sent.outcome, reason: "reason" in sent ? sent.reason : undefined, replies: sent.outcome === "handled" ? sent.replies : [] })}`);
    expect(sent.outcome, JSON.stringify(sent)).toBe("handled");
    if (sent.outcome === "handled" && c.reply !== undefined) {
      if (typeof c.reply === "string") expect(sent.replies).toEqual([c.reply]);
      else expect(sent.replies[0]).toMatch(c.reply);
    }
    const after = await memberState(rt, ari);
    expect.soft(after.msgsIn - before.msgsIn, "the text counts exactly once").toBe(1);
    expect.soft(after.replies - before.replies, "one reply time is recorded").toBe(1);
    expect.soft(after.paused, "the reply ends the two-invitation pause").toBe(false);

    // A replay of the same signed turn is not a second message.
    const replay = await say("ari-text", people[0]!.e164, c.text, { receivedAt: at });
    expect(replay.outcome).toBe(sent.outcome);
    expect.soft((await memberState(rt, ari)).msgsIn - before.msgsIn, "a replay does not count again").toBe(1);

    await run(1);
    expect(await propose(ids[3]!, "heard-next"), "the next proposal is created").toBe(true);
    await run(24);
    expect(invitationsToAri(), "the next invitation goes out").toHaveLength(3);
  } finally {
    await f.close();
  }
}, 300_000);

// Love photo texts: NO PHOTOS (photoIntake.consentAnswer) was not counted on develop.
// PHOTOS OK (photoRelayFlow.turn) counts itself on develop; the turn must still count once.
const PHOTO_CASES = [
  { label: "NO PHOTOS after the photo consent ask", text: "NO PHOTOS", consentAsked: true, reply: PHOTO_TEXT.declined },
  { label: "PHOTOS OK to the photo relay", text: "photos ok", consentAsked: false, reply: PHOTO_RELAY_TEXT.photosOk },
] as const;

test.runIf(pgAvailable).each(PHOTO_CASES)("a love member who texts $label is heard once", async c => {
  const f = await boot(`signed_heard_love_${c.consentAsked ? "consent" : "relay"}`);
  try {
    const ari = await f.join("love", 0);
    const love = f.service.runtimeFor("love")!;
    await love.identities();
    if (c.consentAsked) {
      const internals = f.service as unknown as { people: PeopleStore; phoneKey(e164: string): string };
      await internals.people.putPending({ phoneHash: internals.phoneKey(f.people[0]!.e164), kind: "photo_consent", app: "love", name: null, age: null, at: f.clock.now() });
    }
    f.clock.advance(HOUR);
    const before = await memberState(love, ari);
    const at = f.clock.now();
    const sent = await f.say("ari-photo-text", f.people[0]!.e164, c.text, { receivedAt: at, app: "love" });
    console.log(`[heard] ${c.label}: ${JSON.stringify({ outcome: sent.outcome, reason: "reason" in sent ? sent.reason : undefined, replies: sent.outcome === "handled" ? sent.replies : [] })}`);
    expect(sent).toMatchObject({ outcome: "handled", memberId: ari, replies: [c.reply] });
    const after = await memberState(love, ari);
    expect.soft(after.msgsIn - before.msgsIn, "the text counts exactly once").toBe(1);
    expect.soft(after.replies - before.replies, "one reply time is recorded").toBe(1);
    expect(await f.say("ari-photo-text", f.people[0]!.e164, c.text, { receivedAt: at, app: "love" })).toEqual(sent);
    expect.soft((await memberState(love, ari)).msgsIn - before.msgsIn, "a replay does not count again").toBe(1);
  } finally {
    await f.close();
  }
}, 300_000);

// Review question (STOP, safety): texts that are not a command answered before the Network.
// The Network reads each one (onInbound counts it, as on develop), so the turn is already heard and
// the service adds no second count. After STOP the member is opted out, so the turn is not an
// eligible member turn and the service does not count it either.
const READ_CASES = [
  { label: "STOP", text: "STOP", eligible: false },
  { label: "HELP", text: "HELP", eligible: true },
  { label: "a safety text", text: "I feel unsafe right now", eligible: true },
] as const;

test.runIf(pgAvailable).each(READ_CASES)("a member who texts $label is counted once, by the Network only", async c => {
  const f = await boot(`signed_heard_read_${c.label.replace(/\W+/g, "_").toLowerCase()}`);
  try {
    const ari = await f.join("ntwrk", 0);
    await f.rt.identities();
    f.clock.advance(HOUR);
    const before = await memberState(f.rt, ari);
    const at = f.clock.now();
    const sent = await f.say("ari-read-text", f.people[0]!.e164, c.text, { receivedAt: at });
    console.log(`[heard] ${c.label}: ${JSON.stringify({ outcome: sent.outcome, reason: "reason" in sent ? sent.reason : undefined, eligible: "accountEligible" in sent ? sent.accountEligible : undefined, replies: sent.outcome === "handled" ? sent.replies : [] })}`);
    expect(sent).toMatchObject({ outcome: "handled", accountEligible: c.eligible });
    expect.soft((await memberState(f.rt, ari)).msgsIn - before.msgsIn, "the text counts exactly once").toBe(1);
    expect(await f.say("ari-read-text", f.people[0]!.e164, c.text, { receivedAt: at })).toEqual(sent);
    expect.soft((await memberState(f.rt, ari)).msgsIn - before.msgsIn, "a replay does not count again").toBe(1);
  } finally {
    await f.close();
  }
}, 300_000);

// Review question (rollback): `turn.heard` is set inside a unit of work. If that unit fails, the error ends
// the turn before the service count step, nothing is collected, and a later turn has a new InboundTurn.
const ROLLBACK_CASES = [
  { label: "a plain message the Network reads", text: "Sounds good, thanks for checking in" },
  { label: "show my profile", text: "show my profile" },
] as const;

test.runIf(pgAvailable).each(ROLLBACK_CASES)("a failed unit for $label sends nothing and counts nothing; the next text counts once", async c => {
  const f = await boot(`signed_heard_rollback_${c.label.replace(/\W+/g, "_").toLowerCase()}`);
  try {
    const ari = await f.join("ntwrk", 0);
    await f.rt.identities();
    f.clock.advance(HOUR);
    const before = await memberState(f.rt, ari);
    const sentBefore = f.calls.length;
    // Fail the next stored save of the ntwrk Network: the unit that reads or answers this text rolls back.
    const store = f.rt.store;
    const save = store.save.bind(store);
    let failures = 0;
    store.save = async state => {
      if (failures++ === 0) throw new Error("synthetic save failure");
      return save(state);
    };
    const input: TurnRequest = { from: f.people[0]!.e164, messageId: "ari-failed-text", text: c.text, channel: "blooio", transport: "imessage", to: null, receivedAt: f.clock.now() };
    const body = JSON.stringify(input);
    const auth = await svcSign(`synthetic-signed-heard-signed_heard_rollback_${c.label.replace(/\W+/g, "_").toLowerCase()}`, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(f.clock.now() / 1000) });
    const failed = await f.request(TURN_PATH, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
    const failedBody = await failed.json();
    console.log(`[heard] rollback ${c.label}: ${failed.status} ${JSON.stringify(failedBody)} saves=${failures}`);
    store.save = save;
    expect(failures, "the injected save failure ran").toBeGreaterThanOrEqual(1);
    expect(failed.status).toBe(409);
    expect(failedBody).toMatchObject({ error: "turn_unresolved" });
    const [row] = await (f.service as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => Promise<{ status: string; replies: unknown[] }[]> })
      .sql`select status, replies from platform.inbound where id = ${"msg:blooio:ari-failed-text"}`;
    expect(row, "no reply is kept for the failed turn").toMatchObject({ status: "unresolved", replies: [] });
    expect(f.calls.length - sentBefore, "nothing is sent").toBe(0);
    expect((await memberState(f.rt, ari)).msgsIn - before.msgsIn, "the rolled-back count is not kept").toBe(0);

    f.clock.advance(HOUR);
    const next = await f.say("ari-next-text", f.people[0]!.e164, c.text);
    expect(next.outcome).toBe("handled");
    expect((await memberState(f.rt, ari)).msgsIn - before.msgsIn, "the next text counts exactly once").toBe(1);
  } finally {
    await f.close();
  }
}, 300_000);
