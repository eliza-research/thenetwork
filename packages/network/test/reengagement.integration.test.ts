import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import type { EngineProposal } from "@thenetwork/engine";
import type { SendRequest } from "../../blooio/src/types.ts";
import { reengagementDeliveryPrefix } from "../../core/src/generated/outreachPolicy.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { inlineEngine } from "../src/tick-engine.ts";
import { Mini, START } from "./mini.ts";

// spec/outreachPolicy.md, "Re-engagement requires current evidence of silence"
test("a deferred re-engagement is discarded after a member answers, including across restart", async () => {
  const start = Date.UTC(2026, 10, 7, 15); // 10:00 New York, before the default send window.
  const world = new Mini([{ id: "quiet", name: "Quinn", age: 30 }, { id: "silent", name: "Sam", age: 31 }],
    { matchingEnabled: false, growth: false, plans: false });
  await world.onboard("quiet", "silent");
  const saved = world.net.exportState();
  for (const member of saved.members) {
    Object.assign(member, { onlyWhenAsked: true, outbound: 2, unsolStreak: 2, lastInbound: START, lastAskAt: START,
      openAskAt: undefined, awaiting: undefined, replies: [], heldHighAt: start - DAY });
  }
  world.net.importState(saved);
  world.clock.set(start);
  await world.net.tick(start);
  expect(world.net.exportState().deferred.filter(item => item.kind === "reengage").map(item => item.memberId).sort()).toEqual(["quiet", "silent"]);

  const sendAt = Math.max(...world.logs.filter(entry => entry.kind === "send_deferred" && entry.detail.kind === "reengage")
    .map(entry => entry.detail.until as number));
  world.clock.advance(HOUR);
  await world.say("quiet", "Thanks, all good.");
  world.restart();
  world.clock.set(sendAt);
  await world.net.tick(sendAt);
  expect(world.sent.filter(item => item.meta.reengagement).map(item => item.to)).toEqual(["silent"]);
});

test("only a top-quartile offer can trigger a new question after thirty days of silence", async () => {
  const ids = ["first", "second", "third", "fourth"];
  const world = new Mini([...ids, "peer"].map(id => ({ id, name: id, age: 30 })),
    { matchingEnabled: true, growth: false, plans: false });
  await world.onboard(...ids, "peer");
  const saved = world.net.exportState();
  for (const member of saved.members) {
    if (member.id === "peer") continue;
    Object.assign(member, { onlyWhenAsked: true, outbound: 2, unsolStreak: 2, lastInbound: START,
      lastAskAt: START, openAskAt: undefined, awaiting: undefined, replies: [] });
  }
  world.net.importState(saved);
  const now = Date.UTC(2026, 10, 7, 21);
  world.clock.set(now);
  await world.net.tick(now, async request => ({
    ...await inlineEngine(request),
    proposals: ids.map((id, index): EngineProposal => ({
      id, kind: "intro", category: "hobby", participants: [id, "peer"], alternates: [],
      roles: { [id]: "peer", peer: "peer" }, createdAt: now, expiresAt: now + DAY,
      objective: "a climbing session", city: "nyc", safetyClass: "low", threshold: 0.5,
      channels: [], judged: false, selectorRank: index + 1, selectionProbability: 1,
      score: 1 - index / 10, exploration: false, explanations: {}, generator: "shared_interest",
      components: { fit: 1, mutualBenefit: 1, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0,
        interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 1 },
    })),
  }), { matching: true });
  expect(world.sent.filter(item => item.meta.reengagement).map(item => item.to)).toEqual(["first"]);
});

test.skipIf(!pgAvailable)("the persisted queue keeps re-engagement current after a profile submission and discards it after a signed reply", async () => {
  const url = await migratedDb("reengagement");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 7, 21)); // 16:00 New York, inside the send window.
  const app = APPS.friends;
  const secret = "synthetic-reengagement-signing-key";
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550580", clock, log: () => {},
    provider: { kind: "sim", async send(request) {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent", acceptedAt: clock.now() };
    } },
  });
  const service = new NetworkService({ url, clock, photoStorage: null, notify: false, log: () => {}, adapter: () => adapter,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "friends:nyc", matchingEnabled: false }], network: { plans: false, growth: false, runHour: 16 },
  });
  try {
    await service.start();
    const members = [];
    for (const [name, e164] of [["Ari", "+12125550581"], ["Bea", "+12125550582"]] as const) {
      const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error(`Fixture join refused for ${name}: ${joined.error}`);
      members.push({ id: joined.membership.memberId, personId: joined.membership.personId, name, e164, age: 30 });
    }
    const [responded, silent] = [members[0]!, members[1]!];
    const mini = new Mini(members, { app: app.id });
    await mini.onboard(responded.id, silent.id);
    const rt = service.runtimeFor(app.id)!;
    const saved = mini.net.exportState().members.map(member => ({ ...member, onlyWhenAsked: true, outbound: 2, unsolStreak: 2,
      unanswered: 2, pendingAsks: [{ kind: "probe" as const, at: START - HOUR }, { kind: "probe" as const, at: START }],
      lastInbound: START, lastAskAt: START, openAskAt: undefined, awaiting: undefined, replies: [], heldHighAt: clock.now() - DAY }));
    await rt.unitOfWork(net => net.importState({ ...net.exportState(), members: saved }));
    await adapter.lineSafety("review", "fixture");
    await service.tick();
    const queued = await sql<{ id: string; member_id: string }[]>`select id, member_id from network.messages
      where app_id=${app.id} and id like ${`${reengagementDeliveryPrefix}%`} order by member_id`;
    expect(queued).toHaveLength(2);
    const attempted = () => calls.filter(call => call.idempotencyKey.startsWith(`tn:${reengagementDeliveryPrefix}`)).map(call => call.to);
    expect(attempted()).toEqual([]);
    for (const row of queued) expect(await adapter.queue.statusOf(row.id)).toBe("retry_scheduled");

    clock.advance(HOUR);
    const reload = (id: string) => rt.readState(net => net.exportState().members.find(member => member.id === id)!);
    const beforeProfile = await reload(silent.id);
    expect(await service.submitProfile(silent.personId, app.id, silent.e164, "Can you remember that I enjoy climbing and live music?")).toBe("accepted");
    const afterProfile = await reload(silent.id);
    expect(afterProfile).toMatchObject({
      onlyWhenAsked: true, unanswered: 2, pendingAsks: beforeProfile.pendingAsks, outbound: beforeProfile.outbound,
      unsolStreak: beforeProfile.unsolStreak, lastInbound: START, msgsIn: beforeProfile.msgsIn, replies: beforeProfile.replies,
    });
    expect(afterProfile.askAt).toBe(beforeProfile.askAt);
    expect(afterProfile.askUsed).toBe(beforeProfile.askUsed);
    expect(afterProfile.openAskAt).toBe(beforeProfile.openAskAt);
    expect(afterProfile.reengaged).toBe(beforeProfile.reengaged);
    expect(afterProfile.learned.interests).toEqual(expect.arrayContaining(["climbing", "live_music"]));
    const turn: TurnRequest = { app: app.id, messageId: "reengagement-reply", channel: "blooio", from: responded.e164, to: null,
      transport: "imessage", text: "Thanks, all good.", receivedAt: clock.now() };
    const body = JSON.stringify(turn);
    const headers = await svcSign(secret, { method: "POST", path: TURN_PATH, id: turn.messageId, body, nowS: Math.floor(clock.now() / 1000) });
    expect((await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers, body }))).status).toBe(200);
    expect(await reload(responded.id)).toMatchObject({ onlyWhenAsked: false, unanswered: 0, pendingAsks: [], lastInbound: clock.now() });
    await adapter.queue.setLineSafety(undefined);
    clock.advance(HOUR);
    await rt.deliver();
    await rt.deliver();
    for (const row of queued) {
      const [stored] = await sql`select status,note,last_error from platform.outbound where id=${row.id}`;
      expect(stored?.status, JSON.stringify(stored)).toBe(row.member_id === responded.id ? "suppressed_ineligible" : "sent");
    }
    expect(attempted()).toEqual([silent.e164]);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
