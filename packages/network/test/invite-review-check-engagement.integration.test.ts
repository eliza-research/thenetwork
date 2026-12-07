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
// thread counters, and updates the last engagement time." A CHECK INVITE text is the
// member's own signed thread message, like the settings texts in
// settings-command-engagement.integration.test.ts.
test.runIf(pgAvailable)("a member with two unanswered invitations who texts CHECK INVITE gets the next invitation", async () => {
  const name = "invite_review_check_engagement";
  const url = await migratedDb(name);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.ntwrk;
  const networkId = "ntwrk:nyc";
  const secret = `synthetic-invite-review-check-engagement-${name}`;
  const people = ["Ari", "Blair", "Cam", "Dana"].map((first, i) => ({ first, e164: `+1212555049${i}` }));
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
    networks: [{ id: "friends:nyc" }, { id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@ntwrk:invite-review-reviewer,safety@ntwrk:invite-review-safety",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer invite-review-reviewer", "content-type": "application/json" };
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, text: string, forcedApp?: typeof app.id) => {
    const input: TurnRequest = { ...(forcedApp ? { app: forcedApp } : {}), from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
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
      if (joined.outcome !== "handled" || !joined.memberId) throw new Error(`Fixture join refused for ${person.first}: ${JSON.stringify(joined)}`);
      ids.push(joined.memberId);
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/ntwrk/members/${encodeURIComponent(joined.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer invite-review-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Invite review check engagement fixture" }),
      });
    }
    await rt.identities();
    const [ari] = ids as [string];

    const lookingFor = await say("ari-looking-for", people[0]!.e164, "I want more friends");
    expect(lookingFor.outcome).toBe("handled");
    if (lookingFor.outcome === "handled") expect(lookingFor.replies.join("\n")).not.toContain("what would you like more of");
    await say("ari-welcome", people[0]!.e164, "I like hiking", app.id);
    const asked = await say("ari-invite-ask", people[0]!.e164, "Can you invite my coworker Theo?", app.id);
    expect(asked.outcome).toBe("handled");
    if (asked.outcome === "handled") expect(asked.replies.join("\n")).toContain("how well");
    const readback = await say("ari-invite-facts", people[0]!.e164, "I met them once, three days ago.", app.id);
    expect(readback.outcome).toBe("handled");
    if (readback.outcome === "handled") expect(readback.replies.join("\n")).toContain("CONFIRM INVITE");
    const pending = await say("ari-invite-confirm", people[0]!.e164, "CONFIRM INVITE", app.id);
    expect(pending).toMatchObject({ outcome: "handled", reason: "member_invitation_review" });
    const [reviewId] = pending.outcome === "handled" ? pending.replies.join("\n").match(/mir_[0-9a-f]{32}/) ?? [] : [];
    expect(reviewId).toBeDefined();
    await say("ari-thanks", people[0]!.e164, "thanks", app.id);
    await say("ari-thanks-again", people[0]!.e164, "thanks", app.id);
    await adapter.engaged(people[0]!.e164);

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
        const members = (net as unknown as { members: Map<string, { stage: string; awaiting?: unknown }> }).members;
        for (const member of ids) { members.get(member)!.stage = "active"; members.get(member)!.awaiting = undefined; }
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
    const invitationsToAri = () => calls.filter(call => call.to === people[0]!.e164 && call.text.includes("Quick check, no names yet"));

    expect(await propose(ids[1]!, "invite-review-first")).toBe(true);
    await run(4 * 24);
    expect(invitationsToAri()).toHaveLength(1);
    expect(await propose(ids[2]!, "invite-review-second")).toBe(true);
    await run(4 * 24);
    expect(invitationsToAri()).toHaveLength(2);
    const checked = await say("ari-check-invite", people[0]!.e164, `CHECK INVITE ${reviewId}`, app.id);
    expect(checked).toMatchObject({ outcome: "handled", replies: ["Your invitation is still waiting for review."] });
    await run(1);
    expect(await propose(ids[3]!, "invite-review-next")).toBe(true);
    expect(checked).toMatchObject({ reason: "invite_review_check" });
    await run(24);
    expect(invitationsToAri()).toHaveLength(3);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 300_000);
