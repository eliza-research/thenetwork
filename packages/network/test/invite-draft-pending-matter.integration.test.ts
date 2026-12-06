import { expect, test } from "vitest";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { meetingFeedbackKey } from "../src/network.ts";
import { Mini, START } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });
const ASK = "My friend Sam would love this, can you invite them?";
const vouchQuestion = /How long and how well have you known Sam/;

async function bookedPair(name: string) {
  const url = await migratedDb(name);
  const sql = new SQL(url);
  const app = APPS.friends;
  const key = `synthetic-${name}-signing-key`;
  const staffToken = `synthetic-${name}-staff-token`;
  const clock = new SimClock(START);
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550390", clock, log: () => {}, provider: {
    kind: "sim",
    send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({ url, clock, log: () => {}, adapter: () => adapter, photoStorage: null,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: key }, networks: [{ id: "friends:nyc", matchingEnabled: false }],
    tokens: `safety@friends:${staffToken}` });
  await service.start();
  const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
  const phones = ["+12125550391", "+12125550392"];
  const members = [];
  for (const [index, e164] of phones.entries()) {
    const firstName = ["Ana Diaz", "Ben Ito"][index]!;
    const joined = await service.accounts.join(app, { e164, personId: null }, { firstName, age: 30, consent: { sms: true, wording: app.consent.text } });
    if (!joined.ok) throw new Error(`Fixture join refused for ${firstName}`);
    members.push(climber(joined.membership.memberId, firstName));
    for (const check of ["age", "liveness"]) {
      const response = await service.fetch(new Request(`http://127.0.0.1/apps/friends/members/${encodeURIComponent(joined.membership.memberId)}/verify`, {
        method: "POST", headers: { authorization: `Bearer ${staffToken}`, "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Invite draft pending matter fixture" }),
      }));
      expect(await response.json()).toEqual({ ok: true });
    }
  }
  const ids = members.map(member => member.id);
  const world = new Mini(members, { app: app.id, plans: false, growth: false });
  world.verify(...ids);
  await world.onboard(...ids);
  const oppId = world.propose(ids);
  await world.answerProbes(ids);
  const state = world.net.exportState();
  const meetingAt = state.opps.find(p => p.id === oppId)!.meetingAt!;
  const rt = service.runtimes.get("friends:nyc")!;
  clock.set(meetingAt - 3 * HOUR);
  for (const phone of phones) await adapter.engaged(phone);
  await sql`update network.members set prefs=prefs || ${{ quietHours: [0, 0] }}::jsonb where app_id=${app.id}`;
  const bookings = await rt.unitOfWork(net => {
    net.importState({ ...net.exportState(), members: state.members, opps: state.opps });
    return ids.map((memberId, index) => {
      const id = `fixture-pair-booking:${oppId}:${memberId}`;
      rt.unit.sends.push({ id, memberId, to: phones[index], kind: "transactional", type: "proposal", oppId,
        body: "Your climbing session is booked at the park.", bookingRoster: ids, proactive: false, system: false, ts: clock.now() });
      return id;
    });
  });
  for (const id of bookings) expect(await adapter.queue.statusOf(id)).toBe("sent");
  const turn = async (messageId: string, text: string) => {
    const body = JSON.stringify({ messageId, channel: "blooio", from: phones[0]!, to: null, text,
      transport: "imessage", receivedAt: clock.now(), app: app.id } satisfies TurnRequest);
    const headers = await svcSign(key, { method: "POST", path: TURN_PATH, body, id: messageId, nowS: Math.floor(clock.now() / 1000) });
    const response = await fetch(new URL(TURN_PATH, server.url), { method: "POST", headers, body });
    expect(response.status).toBe(200);
    return await response.json() as TurnResponse;
  };
  const opp = async () => (await rt.unitOfWork(net => net.exportState())).opps.find(p => p.id === oppId)!;
  const feedback = async () => (await rt.unitOfWork(net => net.exportState())).feedback.filter(f => f.opportunityId === oppId && f.from === ids[0]);
  const close = async () => { await server.stop(true); await service.close(); await sql.close(); await dropDb(url); };
  return { clock, calls, adapter, service, rt, phones, ids, oppId, meetingAt, turn, opp, feedback, close };
}

// spec/opportunityLifecycle.md, "An explicit cancellation selects the named upcoming meeting";
// spec/memberInvitation.md: an invite request opens a vouch draft that is valid for fifteen minutes.
test.skipIf(!pgAvailable).each([{ ask: false }, { ask: true }])("a signed cancellation of a booked meeting reaches the partner after an invite request $ask", async ({ ask }) => {
  const w = await bookedPair(`invite_draft_cancel_${ask}`);
  try {
    if (ask) {
      expect(await w.turn("synthetic-invite-request", ASK)).toMatchObject({ outcome: "handled", replies: [expect.stringMatching(vouchQuestion)] });
      w.clock.advance(5 * MINUTE);
    }
    const before = w.calls.length;
    const cancelled = await w.turn("synthetic-cancel", "I need to cancel today");
    expect(cancelled.replies ?? []).not.toContainEqual(expect.stringMatching(vouchQuestion));
    await w.rt.deliver();
    expect((await w.opp()).stage).toBe("closed");
    expect(w.calls.slice(before).map(call => call.to)).toContain(w.phones[1]);
    if (ask) {
      // The vouch draft is still open: the member can still answer how they know Sam.
      expect(await w.turn("synthetic-vouch", "3 years, well")).toMatchObject({ outcome: "handled", replies: [expect.stringContaining("Sam")] });
    }
  } finally { await w.close(); }
});

// spec/meetingSettlement.md, "A feedback reply needs receipt of its exact prompt"
test.skipIf(!pgAvailable).each([{ ask: false }, { ask: true }])("a signed answer to the meeting feedback question is recorded after an invite request $ask", async ({ ask }) => {
  const w = await bookedPair(`invite_draft_feedback_${ask}`);
  try {
    w.clock.set(w.meetingAt + 4 * HOUR);
    await w.service.tick();
    await w.rt.deliver();
    expect(await w.adapter.queue.statusOf(meetingFeedbackKey(w.oppId, w.ids[0]!))).toBe("sent");
    w.clock.advance(MINUTE);
    if (ask) {
      expect(await w.turn("synthetic-invite-request", ASK)).toMatchObject({ outcome: "handled", replies: [expect.stringMatching(vouchQuestion)] });
      w.clock.advance(5 * MINUTE);
      // Vouch-shaped text without a meeting verdict still answers the draft and records no feedback.
      for (const [id, text] of [["synthetic-partial-vouch", "she's great, 3 years"], ["synthetic-close", "we're close friends"]] as const) {
        expect(await w.turn(id, text)).toMatchObject({ outcome: "handled", replies: [expect.stringMatching(vouchQuestion)] });
      }
      expect(await w.feedback()).toEqual([]);
    }
    const answered = await w.turn("synthetic-feedback", "It was good, I'd meet again");
    expect(answered.replies ?? []).not.toContainEqual(expect.stringMatching(vouchQuestion));
    expect(await w.feedback()).toEqual([expect.objectContaining({ sentiment: "positive", wouldMeetAgain: true })]);
  } finally { await w.close(); }
});
