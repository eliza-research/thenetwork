import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { brandOf, copyFor } from "../src/copy.ts";
import type { ReviewItem } from "../src/network.ts";

// spec/outreachPolicy.md, "Pause new offers after two unanswered invitations":
// "A current message from the member's thread clears their unanswered entries, resets the
// thread counters, and updates the last engagement time." A SHARE or UNSHARE reply
// (spec/baseProfileShare.md) is the member's own signed thread message, like the settings
// texts in settings-command-engagement.integration.test.ts.
const cases = [
  { text: "SHARE", pendingShare: true },
  { text: "UNSHARE", pendingShare: false },
];

test.runIf(pgAvailable).each(cases)("a member with an unanswered invitation who texts $text gets the next invitation", async ({ text, pendingShare }) => {
  const name = `share_reply_engagement_${text.toLowerCase()}`;
  const url = await migratedDb(name);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.friends;
  const networkId = "friends:nyc";
  const secret = `synthetic-share-reply-engagement-${name}`;
  const people = ["Ari", "Blair", "Cam"].map((first, i) => ({ first, e164: `+1212555049${i}` }));
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550489", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter, notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@friends:share-reviewer,safety@friends:share-safety",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer share-reviewer", "content-type": "application/json" };
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, body: string) => {
    const input: TurnRequest = { app: app.id, from, messageId, text: body, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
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
    const rt = service.runtimes.get(networkId)!;
    const ids: string[] = [];
    for (const person of people) {
      const joined = await service.accounts.join(app, { e164: person.e164, personId: null }, {
        firstName: person.first, age: 30, homeCity: "nyc", neighborhood: "Inwood", interests: ["hiking"],
        consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.first}`);
      ids.push(joined.membership.memberId);
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/friends/members/${encodeURIComponent(joined.membership.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer share-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Share reply engagement fixture" }),
      });
    }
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
      const items = ((await (await request("/apps/friends/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
      const item = items.find(entry => entry.oppId === id);
      if (!item) throw new Error(`${id} did not reach review`);
      expect((await request(`/apps/friends/review/${encodeURIComponent(id)}`, {
        method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: item.revision }),
      })).status).toBe(200);
      return true;
    };
    const invitationsToAri = () => calls.filter(call => call.to === people[0]!.e164 && call.text.startsWith("Quick check, no names yet"));

    expect(await propose(ids[1]!, "share-first")).toBe(true);
    await run(4 * 24);
    expect(invitationsToAri()).toHaveLength(1);
    if (pendingShare) await service.people.putPending({
      phoneHash: service.accounts.phoneHash(people[0]!.e164), kind: "share", app: app.id, name: null, age: null, at: clock.now(),
    });
    const reply = await say("ari-share", people[0]!.e164, text);
    const copy = copyFor(brandOf(app));
    expect(reply).toMatchObject({ outcome: "handled", reason: "profile_share", replies: [pendingShare ? copy.shareDone : copy.unshareDone] });
    await run(1);
    expect(await propose(ids[2]!, "share-next")).toBe(true);
    await run(24);
    expect(invitationsToAri()).toHaveLength(2);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 300_000);
