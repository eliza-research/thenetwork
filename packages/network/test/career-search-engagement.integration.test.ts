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
import type { ReviewItem } from "../src/network.ts";

// spec/outreachPolicy.md, "Count a sent invitation at terminal expiry or after 72 hours":
// "A current message from the member's thread clears their unanswered entries, resets the
// thread counters, and updates the last engagement time." A Career job search text is the
// member's own signed thread message, like the settings texts in
// settings-command-engagement.integration.test.ts.
test.runIf(pgAvailable)("a Career member with two unanswered invitations who texts a job search gets the next invitation", async () => {
  const name = "career_search_engagement";
  const url = await migratedDb(name);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.career;
  const networkId = "career:nyc";
  const secret = `synthetic-career-search-engagement-${name}`;
  const people = ["Ari", "Blair", "Cam", "Dana"].map((first, i) => ({ first, e164: `+1212555069${i}` }));
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550689", clock, log: () => {}, provider: {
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
    tokens: "reviewer@career:search-reviewer",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer search-reviewer", "content-type": "application/json" };
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, text: string) => {
    const input: TurnRequest = { from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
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
    for (const [index, person] of people.entries()) {
      const joined = await say(`join-${index}`, person.e164, `join career\nMy name is ${person.first}. I am 30 years old.`);
      if (joined.outcome !== "handled" || !joined.memberId) throw new Error(`Fixture join refused for ${person.first}: ${JSON.stringify(joined)}`);
      ids.push(joined.memberId);
      await adapter.engaged(person.e164);
    }
    await rt.identities();
    const [ari] = ids as [string];
    // The one-text Career join leaves its welcome reply on each new thread. Start from a thread with
    // no unanswered texts, as after a member answers it, so only the invitations below count.
    await rt.unitOfWork(net => {
      const members = (net as unknown as { members: Map<string, { outbound: number }> }).members;
      for (const member of ids) members.get(member)!.outbound = 0;
    });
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
          id, kind: "intro", participants: [ari, other], alternates: [], objective: "a data analyst intro", category: "professional", city: "nyc",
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
      const items = ((await (await request("/apps/career/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
      const item = items.find(entry => entry.oppId === id);
      if (!item) throw new Error(`${id} did not reach review`);
      expect((await request(`/apps/career/review/${encodeURIComponent(id)}`, {
        method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: item.revision }),
      })).status).toBe(200);
      return true;
    };
    const probesToAri = async () => (await rt.scoped(tx => tx<{ id: string }[]>`select m.id from network.messages m
      join platform.outbound o on o.app_id=m.app_id and o.id=m.id
      where m.app_id='career' and m.member_id=${ari} and m.type='probe' and o.status='sent'`)).length;

    expect(await propose(ids[1]!, "search-first")).toBe(true);
    await run(4 * 24);
    expect(await probesToAri()).toBe(1);
    expect(await propose(ids[2]!, "search-second")).toBe(true);
    await run(4 * 24);
    expect(await probesToAri()).toBe(2);
    const paused = () => rt.unitOfWork(net => (net as unknown as { members: Map<string, { onlyWhenAsked: boolean }> }).members.get(ari)!.onlyWhenAsked);
    expect(await paused()).toBe(true);
    const search = await say("ari-search", people[0]!.e164, "CAREER JOB SEARCH data analyst; level 2; minimum $85k; mode remote; skills sql=3");
    expect(search).toMatchObject({ outcome: "handled", reason: "career_candidate_search" });
    expect((search as { replies: string[] }).replies[0]).toContain("CONFIRM CAREER JOB SEARCH");
    expect(await paused()).toBe(false);
    // A week later the first two invitations are out of the weekly invitation budget.
    await run(7 * 24);
    expect(await propose(ids[3]!, "search-next")).toBe(true);
    await run(24);
    expect(await probesToAri()).toBe(3);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 300_000);
