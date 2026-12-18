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
import { localBookingStart } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

const tz = "America/New_York";
const day = (d: number, h: number) => fromLocal(2026, 11, d, h, tz);

type Case = { name: string; lane: "Friend" | "Cofounder"; proposedHour: number };

async function run({ name, lane, proposedHour }: Case) {
  const url = await migratedDb(`reschedule_near_work_intro_${lane.toLowerCase()}_${proposedHour}`);
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const app = APPS.ntwrk;
  const networkId = "ntwrk:nyc";
  const secret = `synthetic-reschedule-near-work-intro-${name}`;
  const people = [
    { name: "Ari", e164: "+12125550471" },
    { name: "Blair", e164: "+12125550472" },
    { name: "Casey", e164: "+12125550473" },
  ];
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550470", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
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
    const members = [];
    const intents: Record<string, string> = {};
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
      if (lane === "Cofounder") {
        expect(await answer(`intent-${person.name}`, person.e164, "I want a cofounder.")).toMatchObject({ outcome: "handled", reason: "cofounder_intent" });
        const [intent] = await sql<{ id: string }[]>`select id from network.intents where app_id=${app.id} and member_id=${joined.membership.memberId}`;
        if (!intent) throw new Error(`Missing fixture intent for ${person.name}`);
        intents[joined.membership.memberId] = intent.id;
      }
    }
    const [ari, blair, casey] = members.map(member => member.id) as [string, string, string];
    const now = clock.now();
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(ari, blair, casey);
    const stated = { windows: [{ start: now, end: now + 14 * DAY }], at: now - 1, until: now + 14 * DAY };
    const components = { fit: 1, mutualBenefit: 1, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0,
      interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 1 };
    const opp = (id: string, participants: string[], extra: Partial<NetworkState["opps"][number]>) => ({
      id, origin: "engine", kind: "intro", participants, alternates: [], primed: [], tags: [],
      review: { queuedAt: now, deadline: now + HOUR, decision: "approve", reviewer: "fixture" },
      status: participants.map(p => [p, "yes"]), explanations: {}, stage: "scheduled", createdAt: now, deadline: now + HOUR,
      score: 1, components, generator: "fixture", exploration: false, sameDay: false, contacted: participants, reminded: [],
      feedbackFrom: [], replacements: 0, bookedTold: participants, bookedAt: Object.fromEntries(participants.map(p => [p, now])),
      ...extra,
    }) as NetworkState["opps"][number];
    const followupDueAt = day(22, 10);
    const relayIntro = opp("cofounder-relay-intro", [ari, casey], {
      category: "professional", lane: "Cofounder",
      ...(lane === "Cofounder" ? { cofounderIntents: { [ari]: intents[ari]!, [casey]: intents[casey]! } } : {}), objective: "find a cofounder", detail: "Cofounder introduction",
      meetingAt: followupDueAt, followupAt: followupDueAt,
      workIntro: { introId: "cofounder-relay-intro", app: app.id, candidateId: ari, managerId: casey, candidateOptIn: true,
        managerOptIn: true, channel: "RelayShare", followupDueAt },
    });
    const meetingAt = day(21, 14);
    const booking = opp(`${lane.toLowerCase()}-booking`, [ari, blair], {
      category: lane === "Cofounder" ? "professional" : "social", lane,
      objective: lane === "Cofounder" ? "find a cofounder" : "go hiking", detail: lane === "Cofounder" ? "Cofounder introduction" : "Hike together",
      ...(lane === "Cofounder" ? { cofounderIntents: { [ari]: intents[ari]!, [blair]: intents[blair]! } } : {}),
      meetingAt, venue: "Inwood Hill Park", venueId: "inwood-hill", venueArea: "Inwood",
    });
    await runtime().unitOfWork(net => {
      net.importState({
        ...net.exportState(),
        members: fixture.net.exportState().members.map(member => ({ ...member, stated })),
        opps: [relayIntro, booking],
      });
    });

    const proposedAt = day(22, proposedHour);
    const before = calls.length;
    await answer("move", people[0]!.e164, `RESCHEDULE ${localBookingStart(meetingAt)} TO ${localBookingStart(proposedAt)}`);
    const saved = (await runtime().pg.load())?.opps.find(o => o.id === booking.id);
    for (let i = 0; i < 3; i++) await runtime().deliver();
    const offerRows = await sql<{ id: string; status: string; note: string | null }[]>`select id, status, coalesce(note, last_error) as note
      from platform.outbound where app_id=${app.id} and opportunity_id=${booking.id} and member_id=${blair} order by id`;
    const toBlair = calls.slice(before).filter(call => call.to === people[1]!.e164).map(call => call.text);
    return { toBlair, offerRows, draft: saved?.reschedule };
  } finally {
    await loopback?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}

for (const lane of ["Friend", "Cofounder"] as const) {
  test.runIf(pgAvailable)(`${lane}: the other member gets a reschedule offer near the follow-up of a relay-share work intro`, async () => {
    const { toBlair, offerRows, draft } = await run({ name: `${lane}-near`, lane, proposedHour: 12 });
    expect(draft).toBeDefined();
    expect(toBlair).toEqual([expect.stringContaining("RESCHEDULE YES")]);
    expect(offerRows.filter(row => row.status.startsWith("suppressed"))).toEqual([]);
  }, 300_000);

  test.runIf(pgAvailable)(`${lane}: control, a reschedule away from the follow-up reaches the other member`, async () => {
    const { toBlair, draft } = await run({ name: `${lane}-far`, lane, proposedHour: 16 });
    expect(draft).toBeDefined();
    expect(toBlair).toEqual([expect.stringContaining("RESCHEDULE YES")]);
  }, 300_000);
}
