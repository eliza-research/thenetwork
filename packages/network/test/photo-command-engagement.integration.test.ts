import { expect, test, vi } from "vitest";
import { publicAppId, type AppId, DAY, HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { PHOTO_TEXT } from "../service/photoIntake.ts";
import { NetworkService } from "../service/service.ts";
import type { ReviewItem } from "../src/network.ts";

// spec/outreachPolicy.md, "Count a sent invitation at terminal expiry or after 72 hours":
// "A current message from the member's thread clears their unanswered entries, resets the
// thread counters, and updates the last engagement time." A photo text command (photoIntake.ts) is the
// member's own signed thread message, like the settings texts in settings-command-engagement.integration.test.ts.
// DELETE PHOTOS is read on every app line; the member here has no photos, so the answer is the "none" text.
// ADD PHOTOS is read on the love line only; with photo storage off, the answer is the "not adult" text.
const COMMANDS = [
  { label: "delete my photos", key: "photo_delete", text: "delete my photos", reply: PHOTO_TEXT.noneToDelete },
] as const;

async function boot(name: string, withLove: boolean) {
  const url = await migratedDb(name);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.ntwrk;
  const networkId = "ntwrk:nyc";
  const secret = `synthetic-photo-command-engagement-${name}`;
  const people = ["Ari", "Blair", "Cam", "Dana"].map((first, i) => ({ first, e164: `+1212555081${i}` }));
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550819", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  // Photo answers go out on the love runtime (service.ts photoIntake reply).
  const loveAdapter = new BlooioAdapter({ app: APPS.love.id, from: "+12125550829", clock, log: () => {}, provider: {
    kind: "sim", send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }),
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: (_net, rt) => rt.app.id === APPS.love.id ? loveAdapter : adapter, notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: withLove ? [{ id: networkId }, { id: "love:nyc", matchingEnabled: false }] : [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@ntwrk:photo-reviewer,safety@ntwrk:photo-safety",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, text: string, routed?: AppId) => {
    const input: TurnRequest = { from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now(), ...(routed ? { app: publicAppId(routed) } : {}) };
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
  await service.start();
  loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
  const close = async () => {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  };
  return { clock, people, calls, adapter, service, request, say, close, rt: service.runtimes.get(networkId)! };
}

/** Joins a person to an app by text and passes the staff age and liveness checks. */
async function join(f: Awaited<ReturnType<typeof boot>>, appId: "ntwrk" | "love", index: number) {
  const person = f.people[index]!;
  const routed = appId === "love" ? appId : undefined;
  await f.say(`${appId}-join-${index}-hello`, person.e164, appId === "ntwrk" ? "hello" : "love", routed);
  const joined = await f.say(`${appId}-join-${index}`, person.e164, `${person.first}, 30`, routed);
  if (joined.outcome !== "handled" || !joined.memberId) throw new Error(`Fixture join refused for ${person.first}: ${JSON.stringify(joined)}`);
  await f.adapter.engaged(person.e164);
  for (const check of ["age", "liveness"]) await f.request(`/apps/${appId}/members/${encodeURIComponent(joined.memberId)}/verify`, {
    method: "POST", headers: { authorization: "Bearer photo-safety", "content-type": "application/json" },
    body: JSON.stringify({ check, result: "pass", note: "Photo command engagement fixture" }),
  });
  return joined.memberId;
}

test.runIf(pgAvailable).each(COMMANDS)("a member with two unanswered invitations who texts $label gets the next invitation", async command => {
  const f = await boot(`command_engagement_${command.key}`, true);
  const { calls, people, rt, request, say, service, clock } = f;
  const staff = { authorization: "Bearer photo-reviewer", "content-type": "application/json" };
  try {
    const ids: string[] = [];
    for (const index of people.keys()) ids.push(await join(f, "ntwrk", index));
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

    expect(await propose(ids[1]!, "command-first")).toBe(true);
    await run(4 * 24);
    expect(invitationsToAri()).toHaveLength(1);
    expect(await propose(ids[2]!, "command-second")).toBe(true);
    await run(4 * 24);
    expect(invitationsToAri()).toHaveLength(2);
    const paused = () => rt.unitOfWork(net => (net as unknown as { members: Map<string, { onlyWhenAsked: boolean }> }).members.get(ari)!.onlyWhenAsked);
    expect(await paused()).toBe(true);
    const engaged = vi.spyOn(f.adapter, "engaged");
    const sent = await say("ari-command", people[0]!.e164, command.text);
    expect(sent).toMatchObject({ outcome: "handled", replies: [command.reply] });
    expect(engaged).toHaveBeenCalledTimes(1);
    expect(await paused()).toBe(false);
    await run(1);
    expect(await propose(ids[3]!, "command-next")).toBe(true);
    await run(24);
    expect(invitationsToAri()).toHaveLength(3);
  } finally {
    await f.close();
  }
}, 300_000);

test.runIf(pgAvailable)("a delete text with no answer (no love runtime) still marks the line engaged once", async () => {
  const f = await boot("command_engagement_photo_delete_no_answer", false);
  try {
    const ari = await join(f, "ntwrk", 0);
    await f.rt.identities();
    const engaged = vi.spyOn(f.adapter, "engaged");
    const sent = await f.say("ari-command", f.people[0]!.e164, "delete my photos");
    expect(sent).toMatchObject({ outcome: "handled", memberId: ari, replies: [] });
    expect(engaged).toHaveBeenCalledWith(f.people[0]!.e164);
    expect(await f.say("ari-command", f.people[0]!.e164, "delete my photos")).toEqual(sent);
    expect(engaged).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
}, 300_000);

test.runIf(pgAvailable)("a signed ADD PHOTOS on love with an answer counts as the member reply", async () => {
  const f = await boot("command_engagement_photo_add", true);
  try {
    const ari = await join(f, "love", 0);
    const love = f.service.runtimeFor("love")!;
    await love.identities();
    const lastInbound = () => love.unitOfWork(net =>
      (net as unknown as { members: Map<string, { lastInbound: number }> }).members.get(ari)!.lastInbound);
    const before = await lastInbound();
    f.clock.advance(HOUR);
    const sent = await f.say("ari-add-photos", f.people[0]!.e164, "ADD PHOTOS", "love");
    expect(sent).toMatchObject({ outcome: "handled", memberId: ari, replies: [PHOTO_TEXT.notAdult] });
    expect(await lastInbound()).toBeGreaterThan(before);
  } finally {
    await f.close();
  }
}, 300_000);
