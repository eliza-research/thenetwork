import { expect, test } from "vitest";
import { publicAppId, DAY, HOUR, SimClock, fromLocal } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { NetworkState } from "../src/network.ts";
import { Mini } from "./mini.ts";

// spec/outboundAdmission.md: after the unanswered limit, an agent-initiated row "waits for an answer".
// spec/meetingReschedule.md: "Queued offers and change notices require their exact current booking state at admission."
// The member who asked for the new time, at three unanswered texts when the last vote lands, must still
// learn the new time once they text again, before the original start; a cancelled booking sends no update.
// The fixture records the delivered booking notice, so the two Saturday reminders really go out: Ari's three
// unanswered texts are the acknowledgement of the request and those two reminders, all sent by the provider.
const tz = "America/New_York";
const day = (d: number, h: number) => fromLocal(2026, 11, d, h, tz);
const updated = /^Everyone agreed\. Your meeting is now /;

async function run(name: string, cancelFirst: boolean) {
  const url = await migratedDb(`reschedule_update_streak_${name}`);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const app = APPS.ntwrk;
  const networkId = "ntwrk:nyc";
  const secret = `synthetic-reschedule-update-streak-${name}`;
  const people = [{ name: "Ari", e164: "+12125550481" }, { name: "Blair", e164: "+12125550482" }];
  const calls: (SendRequest & { at: number })[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550480", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push({ ...request, at: clock.now() });
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    networks: [{ id: networkId, matchingEnabled: false }],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return fetch(new URL(path, loopback!.url), { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, text: string) => {
    const input: TurnRequest = { app: publicAppId(app.id), from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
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
  const advance = async (until: number) => {
    while (clock.now() < until) {
      clock.advance(Math.min(HOUR, until - clock.now()));
      await runtime().tick();
      await runtime().deliver();
    }
  };
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const members = [];
    for (const person of people) {
      const invited = await service.accounts.invite(app, person.e164);
      if (!invited) throw new Error(`Fixture invitation refused for ${person.name}`);
      const joined = await service.accounts.join(app, { e164: person.e164, personId: invited.personId }, {
        firstName: person.name, age: 31, homeCity: "nyc", neighborhood: "Inwood", interests: ["hiking"],
        consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.name}`);
      members.push({ id: joined.membership.memberId, name: person.name, age: 31 });
      await adapter.engaged(person.e164);
    }
    const [ari, blair] = members.map(member => member.id) as [string, string];
    const now = clock.now();
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(ari, blair);
    const stated = { windows: [{ start: now, end: now + 14 * DAY }], at: now - 1, until: now + 14 * DAY };
    const components = { fit: 1, mutualBenefit: 1, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0,
      interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 1 };
    const meetingAt = day(21, 13);
    const booking = {
      id: "hike-booking", origin: "engine", kind: "intro", participants: [ari, blair], alternates: [], primed: [], tags: [],
      review: { queuedAt: now, deadline: now + HOUR, decision: "approve", reviewer: "fixture" },
      status: [[ari, "yes"], [blair, "yes"]], explanations: {}, stage: "scheduled", createdAt: now, deadline: now + HOUR,
      score: 1, components, generator: "fixture", exploration: false, sameDay: false, contacted: [ari, blair], reminded: [],
      feedbackFrom: [], replacements: 0, bookedTold: [ari, blair], bookedAt: { [ari]: now, [blair]: now },
      category: "social", lane: "Friend", objective: "go hiking", detail: "Hike together",
      meetingAt, venue: "Inwood Hill Park", venueId: "inwood-hill", venueArea: "Inwood",
    } as unknown as NetworkState["opps"][number];
    await runtime().unitOfWork(net => {
      net.importState({ ...net.exportState(), members: fixture.net.exportState().members.map(member => ({ ...member, stated })), opps: [booking] });
    });
    // The booking notice each member received when the booking was made (the reminders wait on it).
    const sql = new SQL(url);
    try {
      for (const [index, id] of [ari, blair].entries()) {
        const noticeId = `booking-notice:${id}`, body = "You're booked: Saturday 1 PM at Inwood Hill Park.";
        await sql`insert into network.messages (id,app_id,member_id,direction,channel,body,type,status,opportunity_id,proactive,ts)
          values (${noticeId},${app.id},${id},'outbound','imessage',${body},'proposal','sent',${booking.id},false,${new Date(now)})`;
        await sql`insert into platform.outbound (id,app_id,member_id,line,to_address,kind,body,fingerprint,time_zone,status,
            next_attempt_at,created_at,updated_at,sent_at,opportunity_id)
          values (${noticeId},${app.id},${id},'+12125550480',${people[index]!.e164},'transactional',${body},${noticeId},${tz},'sent',
            ${new Date(now)},${new Date(now)},${new Date(now)},${new Date(now)},${booking.id})`;
      }
    } finally {
      await sql.close();
    }
    const unanswered = (id: string) => runtime().unitOfWork(net => net.memberList().find(member => member.id === id)!.outbound);
    const toAri = () => calls.filter(call => call.to === people[0]!.e164);

    // Ari asks for Sunday the day before; Blair says yes two hours before the original Saturday start.
    await advance(meetingAt - 25 * HOUR);
    const askedAt = clock.now();
    const asked = await say("ari-move", people[0]!.e164, "move it to Sunday at 2pm");
    expect(asked).toMatchObject({ outcome: "handled", replies: [expect.stringContaining("Your original booking stays unless everyone agrees")] });
    await advance(meetingAt - 2 * HOUR);
    const offer = calls.find(call => call.to === people[1]!.e164 && call.text.includes("RESCHEDULE YES"));
    expect(offer).toBeDefined();
    expect(await unanswered(ari)).toBe(3);
    // The acknowledgement went out as the signed reply (accepted receipt); the two reminders went out through the provider.
    expect(toAri().filter(call => call.at >= askedAt).map(call => call.text.split(" at ")[0])).toEqual(["Reminder: Saturday 1 PM", "Still good for Saturday 1 PM"]);
    const vote = /RESCHEDULE YES [a-p]{16}/.exec(offer!.text)![0];
    expect(await say("blair-yes", people[1]!.e164, vote)).toMatchObject({ outcome: "handled" });
    await advance(clock.now() + HOUR);
    const moved = await runtime().unitOfWork(net => net.exportState().opps.find(o => o.id === booking.id)!);
    expect(moved.meetingAt).toBe(day(22, 14));
    expect(toAri().filter(call => updated.test(call.text))).toEqual([]);

    if (cancelFirst) {
      expect(await say("blair-cancel", people[1]!.e164, "Please cancel my meeting on 2026-11-22 at 14:00")).toMatchObject({ outcome: "handled" });
      await advance(clock.now() + HOUR);
      expect(await runtime().unitOfWork(net => net.exportState().opps.find(o => o.id === booking.id)!.stage)).toBe("closed");
    }
    // Ari texts again before the original start.
    await say("ari-again", people[0]!.e164, "sounds good, see you soon");
    await runtime().tick();
    await runtime().deliver();
    await advance(meetingAt + 2 * HOUR);
    const held = await runtime().unitOfWork(net => net.exportState().deferred.filter(d => d.memberId === ari && d.o.hook?.t === "reschedule_updated"));
    return { updates: toAri().filter(call => updated.test(call.text)), sundayReminders: toAri().filter(call => call.text.startsWith("Reminder: Sunday")), meetingAt, held };
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}

test.runIf(pgAvailable)("the member who asked for a new time learns it after their next text, before the original start, when the update met the streak cap", async () => {
  const { updates, sundayReminders, meetingAt, held } = await run("reply", false);
  expect(updates).toHaveLength(1);
  expect(updates[0]!.text).toContain("Sunday");
  expect(updates[0]!.at).toBeLessThan(meetingAt);
  // The update is the booking notice for the new time, so the reminder for Sunday waits on it.
  expect(sundayReminders).toHaveLength(1);
  expect(held).toEqual([]);
}, 300_000);

test.runIf(pgAvailable)("a held time-change update does not go after the booking is cancelled", async () => {
  const { updates, held } = await run("cancelled", true);
  expect(updates).toEqual([]);
  expect(held).toEqual([]);
}, 300_000);
