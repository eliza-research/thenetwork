import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { ChannelSendError, type SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { ReviewItem } from "../src/network.ts";

// The conversation streak (attention.canInterrupt: at most 1 message unanswered before a new interruption)
// and the two-unanswered rule keep the line's unanswered slots free. spec/outreachPolicy.md: "an unsent probe
// ... does not count" for the unanswered invitations. A text the queue ended without sending (the provider was
// down until the retries ran out) never reached the member, so it must not use a streak slot either. A text
// whose acceptance is unknown may have reached the member, so it still counts. A blocked number cannot be
// reached at all, so its texts still count and the streak keeps it out of new matches.
const invitation = "Quick check, no names yet";

test.runIf(pgAvailable).each([
  { name: "retries used up", failure: "retryable", status: "failed", next: 1 },
  { name: "acceptance unknown", failure: "unknown", status: "failed_unknown", next: 0 },
  { name: "number blocked", failure: "blocked", status: "blocked", next: 0 },
] as const)("invitations the provider did not take ($name) and the next invitation", async scenario => {
  const url = await migratedDb(`unsent_streak_${scenario.failure}`);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.ntwrk;
  const networkId = "ntwrk:nyc";
  const secret = "synthetic-unsent-streak-fixture-secret-2026";
  const people = ["Ari", "Blair", "Cam", "Dana"].map((first, i) => ({ first, e164: `+1212555083${i}` }));
  const calls: SendRequest[] = [];
  const attempts: SendRequest[] = [];
  let outage = false;
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550839", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      attempts.push(request);
      if (outage) throw new ChannelSendError("Fixture provider outage", scenario.failure, 503, "fixture_outage");
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter, notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@ntwrk:unsent-reviewer,safety@ntwrk:unsent-safety",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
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
      await say(`join-${index}-hello`, person.e164, "hello");
      const joined = await say(`join-${index}`, person.e164, `${person.first}, 30`);
      if (joined.outcome !== "handled" || !joined.memberId) throw new Error(`Fixture join refused for ${person.first}`);
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/ntwrk/members/${encodeURIComponent(joined.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer unsent-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Unsent streak fixture" }),
      });
      ids.push(joined.memberId);
    }
    await rt.identities();
    const [ari] = ids as [string];
    const staff = { authorization: "Bearer unsent-reviewer", "content-type": "application/json" };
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
    const toAri = (list: SendRequest[]) => list.filter(call => call.to === people[0]!.e164 && call.text.startsWith(invitation));

    // Blooio is down for the first two invitations to Ari.
    outage = true;
    expect(await propose(ids[1]!, "outage-first")).toBe(true);
    await run(4 * 24);
    expect(await propose(ids[2]!, "outage-second")).toBe(true);
    await run(4 * 24);
    expect(new Set(toAri(attempts).map(call => call.idempotencyKey)).size).toBe(2);
    expect(toAri(calls)).toEqual([]);
    const scoped = (rt as unknown as { scoped<T>(fn: (tx: (q: TemplateStringsArray, ...v: unknown[]) => Promise<T>) => Promise<T>): Promise<T> }).scoped;
    const ended = await scoped.call(rt, tx => tx`select status,sent_at from platform.outbound
      where member_id=${ari} and kind='proactive' order by created_at`) as { status: string; sent_at: Date | null }[];
    expect(ended).toEqual([{ status: scenario.status, sent_at: null }, { status: scenario.status, sent_at: null }]);

    // Blooio is back. With both invitations ended unsent, Ari has received no text since joining.
    outage = false;
    expect(await propose(ids[3]!, "after-outage")).toBe(scenario.next === 1);
    await run(24);
    expect(toAri(calls)).toHaveLength(scenario.next);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 300_000);
