import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { ReviewItem } from "../src/network.ts";

// spec/outreachPolicy.md, "Count a sent invitation at terminal expiry or after 72 hours":
// "A current message from the member's thread clears their unanswered entries, resets the
// thread counters, and updates the last engagement time." A gathering RSVP text is
// the member's own signed thread message, like the settings texts in
// settings-command-engagement.integration.test.ts.
test.runIf(pgAvailable)("a member with two unanswered invitations who texts a gathering RSVP gets the next invitation", async () => {
  const name = "gathering_rsvp_engagement";
  const url = await migratedDb(name);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.ntwrk;
  const networkId = "ntwrk:nyc";
  const secret = `synthetic-gathering-rsvp-engagement-${name}`;
  const people = ["Ari", "Blair", "Cam", "Dana"].map((first, i) => ({ first, e164: `+1212555049${i}` }));
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550489", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@ntwrk:rsvp-reviewer,safety@ntwrk:rsvp-safety",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer rsvp-reviewer", "content-type": "application/json" };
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
      if (joined.outcome !== "handled" || !joined.memberId) throw new Error(`Fixture join refused for ${person.first}: ${JSON.stringify(joined)}`);
      ids.push(joined.memberId);
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/ntwrk/members/${encodeURIComponent(joined.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer rsvp-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Gathering RSVP engagement fixture" }),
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
      const items = ((await (await request("/apps/ntwrk/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
      const item = items.find(entry => entry.oppId === id);
      if (!item) throw new Error(`${id} did not reach review`);
      expect((await request(`/apps/ntwrk/review/${encodeURIComponent(id)}`, {
        method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: item.revision }),
      })).status).toBe(200);
      return true;
    };
    const invitationsToAri = () => calls.filter(call => call.to === people[0]!.e164 && call.text.startsWith("Quick check, no names yet"));

    expect(await propose(ids[1]!, "rsvp-first")).toBe(true);
    await run(4 * 24);
    expect(invitationsToAri()).toHaveLength(1);
    expect(await propose(ids[2]!, "rsvp-second")).toBe(true);
    await run(4 * 24);
    expect(invitationsToAri()).toHaveLength(2);
    const gatheringId = "8dc37920-c390-403b-8489-18bd4cc987ec";
    const startsAt = clock.now() + 20 * DAY;
    const sql = new SQL(url);
    try {
      await sql`insert into network.monthly_gatherings (app_id,id,city,month,venue_kind,venue_ref,venue_name,
        starts_at,ends_at,capacity,status,revision,created_by,created_at,reviewed_by,reviewed_at)
        values ('ntwrk',${gatheringId},'nyc','2026-12','curated','mccarren-park','McCarren Park',${new Date(startsAt)},
          ${new Date(startsAt + HOUR)},10,'approved',1,'creating-staff',${new Date(clock.now())},'reviewing-staff',${new Date(clock.now())})`;
    } finally {
      await sql.close();
    }
    const rsvp = await say("ari-rsvp", people[0]!.e164, `RSVP GATHERING ${gatheringId} 1 YES`);
    expect(rsvp).toMatchObject({ outcome: "handled", reason: "gathering_rsvp" });
    expect(rsvp.replies).toEqual(["Your gathering RSVP is recorded."]);
    await run(1);
    expect(await propose(ids[3]!, "rsvp-next")).toBe(true);
    await run(24);
    expect(invitationsToAri()).toHaveLength(3);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 300_000);

// A gathering RSVP turn can collect no reply (a stale revision, a full
// gathering, a withdrawal with no saved RSVP, an ineligible member). That
// turn keeps the direct engagement reset: the line streak clears even with
// no reply, like the no-reply home-help turn.
test.runIf(pgAvailable)("a gathering RSVP text that collects no reply still resets the line streak", async () => {
  const name = "gathering_rsvp_no_reply_engagement";
  const url = await migratedDb(name);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.ntwrk;
  const networkId = "ntwrk:nyc";
  const secret = `synthetic-gathering-rsvp-no-reply-${name}`;
  const e164 = "+12125550490";
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550489", clock, log: () => {}, provider: {
    kind: "sim", send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }),
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter, notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@ntwrk:rsvp-reviewer,safety@ntwrk:rsvp-safety",
  });
  let loopback: HttpServer | undefined;
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return fetch(new URL(path, loopback!.url), { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, text: string) => {
    const input: TurnRequest = { from: e164, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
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
    await say("join-hello", "hello");
    const joined = await say("join", "Ari, 30");
    if (joined.outcome !== "handled" || !joined.memberId) throw new Error(`Fixture join refused: ${JSON.stringify(joined)}`);
    await adapter.engaged(e164);
    await service.sql`update platform.line_conversations set unanswered = 3 where address = ${e164}`;
    const rsvp = await say("ari-rsvp-no-reply", "RSVP GATHERING 8dc37920-c390-403b-8489-18bd4cc987ec 1 YES");
    expect(rsvp).toMatchObject({ outcome: "handled", reason: "gathering_rsvp", replies: [] });
    const [row] = await service.sql<{ unanswered: number }[]>`select unanswered from platform.line_conversations where address = ${e164}`;
    expect(row?.unanswered).toBe(0);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 300_000);
