import { expect, test } from "vitest";
import { publicAppId, DAY, HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { meetingFeedbackKey } from "../src/network.ts";

const START = Date.UTC(2026, 10, 18, 19);

type Channel = "RelayShare" | "WarmEmail" | "ScheduledVideo";
type Case = { channel: Channel; lane?: "Cofounder" | "Gig"; checkAt?: "late" };

async function run({ channel, lane, checkAt }: Case) {
  const name = `${lane ?? "work"}_${channel}_${checkAt ?? "due"}`.toLowerCase();
  const url = await migratedDb(`work_intro_outcome_${name}`);
  const sql = new SQL(url);
  const clock = new SimClock(START);
  const app = lane === "Cofounder" ? APPS.ntwrk : APPS.career;
  const networkId = `${app.id}:nyc`;
  const secret = `synthetic-work-intro-outcome-${name}`;
  const people = [
    { name: "Sam", e164: "+12125550961", email: "sam@example.com" },
    { name: "Alex", e164: "+12125550962", email: "alex@example.com" },
  ];
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550960", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const stub: HttpServer = await serveHttp({ port: 0, hostname: "127.0.0.1", fetch: async req => {
    const path = new URL(req.url).pathname;
    if (path === "/work-email/send") return Response.json({ ok: true, id: "em_1", sentAt: clock.now() });
    if (path.startsWith("/video/meetings")) return Response.json({ ok: true, id: "vid_1", url: "https://meet.example.com/outcome-room-1" });
    return Response.json({ ok: false }, { status: 404 });
  } });
  const base = `http://127.0.0.1:${stub.port}`;
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter, notify: false,
    env: {
      PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret,
      ...(channel === "WarmEmail" ? { WORK_EMAIL_API_URL: `${base}/work-email`, WORK_EMAIL_API_KEY: "work-email-secret" } : {}),
      ...(channel === "ScheduledVideo" ? { VIDEO_MEETING_API_URL: `${base}/video`, VIDEO_MEETING_API_KEY: "video-secret" } : {}),
    },
    networks: [{ id: networkId, matchingEnabled: false }],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
  });
  let loopback: HttpServer | undefined;
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return fetch(new URL(path, loopback!.url), { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const answer = async (messageId: string, from: string, text: string) => {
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
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const rt = service.runtimes.get(networkId)!;
    const members: { id: string; name: string; age: number }[] = [];
    const intents: Record<string, string> = {};
    for (const person of people) {
      const invited = await service.accounts.invite(app, person.e164);
      const joined = await service.accounts.join(app, { e164: person.e164, personId: invited?.personId ?? null }, {
        firstName: person.name, age: 31, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.name}`);
      const id = joined.membership.memberId;
      members.push({ id, name: person.name, age: 31 });
      await adapter.engaged(person.e164);
      if (channel === "WarmEmail") {
        await rt.scoped(async tx => {
          await tx`insert into network.channel_identities (app_id, member_id, channel, address, is_primary)
            values (${app.id}, ${id}, 'email', ${person.email}, true) on conflict do nothing`;
        });
      }
      if (lane === "Cofounder") {
        expect(await answer(`intent-${person.name}`, person.e164, "I want a cofounder.")).toMatchObject({ outcome: "handled", reason: "cofounder_intent" });
        const [intent] = await sql<{ id: string }[]>`select id from network.intents where app_id=${app.id} and member_id=${id}`;
        intents[id] = intent!.id;
      }
    }
    await rt.identities();
    const ids = members.map(member => member.id);
    const [cand, mgr] = ids as [string, string];
    if (lane === "Cofounder") {
      await sql`update network.members set prefs = coalesce(prefs, '{}'::jsonb)
        || '{"categoriesOptIn":["professional","social"],"formats":["one_to_one","group"]}'::jsonb where app_id=${app.id}`;
      rt.invalidateSnapshotCache();
    }
    const oppId = `work-outcome-${name.replace(/_/g, "-")}`;
    const slot = START + 2 * DAY;
    await rt.unitOfWork(n => {
      const net = n as unknown as {
        members: Map<string, { stage: string; verified?: boolean }>;
        fromProposal(p: Record<string, unknown>, origin: string, now: number): void;
        reveal(o: ReturnType<typeof n.opps.get>): void;
      };
      for (const id of ids) {
        const m = net.members.get(id)!;
        m.stage = "active";
        m.verified = true;
      }
      net.fromProposal({
        id: oppId, kind: "intro", participants: [cand, mgr], alternates: [],
        objective: lane === "Cofounder" ? "find a cofounder" : "Staff engineer intro", category: "professional", city: "nyc",
        window: { start: clock.now(), end: clock.now() + 7 * DAY }, score: 0.9,
        components: { fit: 0.9, mutualBenefit: 0.9, warmPath: 0, novelty: 0.9, timingFit: 0.9, activationCost: 0,
          interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9 },
        exploration: false, explanations: { [cand]: "good fit", [mgr]: "good fit" }, generator: "test", createdAt: clock.now(),
      }, "player", clock.now());
      const opp = n.opps.get(oppId)!;
      if (lane) opp.lane = lane;
      if (lane === "Cofounder") opp.cofounderIntents = { [cand]: intents[cand]!, [mgr]: intents[mgr]! };
      if (!n.review(opp.id, "approve", { reviewer: "test-rev", revision: 0 })) opp.review = { ...opp.review!, decision: "approve", reviewer: "fixture" };
      opp.stage = "probing";
      for (const id of ids) {
        opp.primed.add(id);
        opp.contacted.add(id);
        opp.status.set(id, "available");
      }
      if (channel === "ScheduledVideo") opp.picks = { [cand]: [slot], [mgr]: [slot] };
      net.reveal(opp);
    });
    await rt.flushPendingWorkIntros();
    await rt.deliver();
    const booked = await rt.readState(n => {
      const o = n.opps.get(oppId)!;
      return { channel: o.workIntro?.channel, meetingAt: o.meetingAt, followupDueAt: o.workIntro?.followupDueAt };
    });
    expect(booked.channel).toBe(channel);
    const reveals = await sql<{ id: string; status: string; note: string | null }[]>`select o.id, o.status, coalesce(o.note, o.last_error) as note
      from platform.outbound o join network.messages m on m.app_id=o.app_id and m.id=o.id
      where o.app_id=${app.id} and o.opportunity_id=${oppId} and m.type='proposal' order by o.id`;
    let answered = false;
    const until = checkAt === "late" ? booked.followupDueAt! + 5 * DAY : booked.followupDueAt! + DAY;
    while (clock.now() < until) {
      clock.advance(HOUR);
      if (checkAt !== "late" || clock.now() >= booked.followupDueAt! + 4 * DAY) await rt.tick();
      await rt.deliver();
      const bounces = calls.filter(call => call.idempotencyKey.startsWith("tn:work-bounce:"));
      if (!answered && bounces.length === 2) {
        answered = true;
        for (const [i, person] of people.entries()) await answer(`bounce-reply-${i}`, person.e164, "Yes, it came through.");
      }
    }
    const state = await rt.readState(n => {
      const o = n.opps.get(oppId)!;
      return { stage: o.stage, feedbackSent: o.feedbackSent };
    });
    const keys = ids.map(id => meetingFeedbackKey(oppId, id, 0));
    const checkins = await sql<{ id: string; status: string; note: string | null }[]>`select id, status, coalesce(note, last_error) as note
      from platform.outbound where app_id=${app.id} and id in ${sql(keys)} order by id`;
    const delivered = calls.filter(call => keys.some(key => call.idempotencyKey === `tn:${key}`)).map(call => call.text);
    return { booked, reveals, answeredBounce: answered, state, checkins, delivered };
  } finally {
    await loopback?.stop(true);
    await service.close();
    await stub.stop(true);
    await sql.close();
    await dropDb(url);
  }
}

const cases: Case[] = [
  { channel: "RelayShare" },
  { channel: "WarmEmail" },
  { channel: "ScheduledVideo" },
  { channel: "RelayShare", lane: "Gig" },
  { channel: "RelayShare", lane: "Cofounder" },
];

for (const c of cases) {
  test.runIf(pgAvailable)(`${c.lane ?? "Work"} ${c.channel} intro: both members get the 7-day outcome check-in`, async () => {
    const result = await run(c);
    expect(result.reveals.map(row => row.status)).toEqual(["sent", "sent"]);
    expect(result.state).toEqual({ stage: "done", feedbackSent: true });
    expect(result.checkins.map(row => [row.status, row.note])).toEqual([["sent", null], ["sent", null]]);
    expect(result.delivered).toHaveLength(2);
  }, 600_000);
}

test.runIf(pgAvailable)("Work RelayShare intro: an outcome check-in first due after the four-day period does not go out", async () => {
  const result = await run({ channel: "RelayShare", checkAt: "late" });
  expect(result.checkins.filter(row => row.status === "sent")).toEqual([]);
  expect(result.delivered).toEqual([]);
}, 600_000);
