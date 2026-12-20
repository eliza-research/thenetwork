import { publicAppId } from "../../core/src/types.ts";
// spec/teenIntroSwitch.md, "Story: Stop teen introductions at once"
// spec/teenIntroSwitch.md, "Story: Stop each teen item that no longer passes the rule"
// spec/teenIntroSwitch.md, "Story: Judge each teen introduction with the strict rubric"
// spec/teenIntroSwitch.md, "Story: Meet only in public in the daytime"
// spec/teenIntroSwitch.md, "Story: Share only interests in a teen introduction"
// spec/matchLane.md, "Story: Friendship lanes offer teen introductions"
// spec/staffSafetyService.md, "Story: Resolve a minor signal without dismissing a valid concern"
// spec/safetyCase.md, "Story: Clear a mistaken minor signal after checking ages"
import { HOUR, MINUTE } from "../../core/src/clock.ts";
import { localParts } from "../../core/src/time.ts";
import { RELAY_PATH, TURN_PATH, TURN_RECEIPT_PATH, type RelaySendRequest, type RelaySendResponse, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { AppId } from "../../platform/src/apps.ts";
import { REVIEW_JUDGE_PROMPT_VERSION, SIM_REVIEW_JUDGE, type ReviewPacket } from "../../engine/src/reviewJudge.ts";
import { ALL_SEED_VENUES } from "../../core/src/cities.ts";
import { isVenueAllAges } from "../../core/src/venues.ts";
import { VENUES } from "../../network/src/geo.ts";
import { Browser, newPhone, pgAvailable, signIn, startStack, TURN_SECRET, webJoin, type Stack } from "./harness.ts";

import { teenPolicyReviewFixture } from "./teen-policy-review-fixture.ts";

const T = 240_000;

const ADMIN = "e2e-teen-admin-a-0123456789abcdef0123";
const SAFETY = "e2e-teen-safety-s-0123456789abcdef012";
const REVIEWER = "e2e-teen-reviewer-0123456789abcdef012";
const LOVE_SAFETY = "e2e-teen-love-safety-0123456789abcdef";
const FRIENDSHIP_SAFETY = "e2e-teen-friendship-safety-0123456789abc";

let st: Stack;
let sql: SQL;
let staffServer: HttpServer;
let classifications = 0;
const carrier: SendRequest[] = [];
const judgedPackets: ReviewPacket[] = [];
const liveReceiptPath = process.env.LT_CORE_12_REVIEW_RECEIPT;
const reviewFixture = liveReceiptPath ? teenPolicyReviewFixture(liveReceiptPath) : undefined;
const reviewActor = reviewFixture?.judge.reviewer ?? SIM_REVIEW_JUDGE;

async function staffAs(token: string, method: "GET" | "POST", path: string, body?: unknown) {
  const res = await fetch(new URL(path, staffServer.url), {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function birthdateJoin(app: AppId, phone: string, firstName: string, birthdate: string, extra: Record<string, string> = {}) {
  const b = new Browser();
  await signIn(st, app, phone, b);
  const info = (await (await st.site(app, "/api/app")).json()) as { consent: { version: string } };
  const res = await st.site(app, "/api/join", {
    browser: b, json: { firstName, birthdate, consent: { sms: true, version: info.consent.version }, interests: ["climbing", "board games"], ...extra },
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function confirmAges(app: "ntwrk" | "friendship", ...members: string[]) {
  for (const memberId of members) {
    const result = await staffAs(SAFETY, "POST", `/apps/${app}/members/${encodeURIComponent(memberId)}/verify`, {
      check: "age", result: "pass", note: "Synthetic age check completed",
    });
    expect(result).toMatchObject({ status: 200, body: { ok: true } });
  }
}

async function memberOf(phone: string, app: AppId = "friendship"): Promise<string> {
  const [row] = await sql<{ id: string }[]>`select m.id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id
    where m.app_id = ${app} and ph.e164 = ${phone}`;
  if (!row) throw new Error(`no ${app} member for ${phone}`);
  return row.id;
}

async function signedPost(path: typeof TURN_PATH | typeof RELAY_PATH, id: string, payload: TurnRequest | RelaySendRequest) {
  const body = JSON.stringify(payload);
  const response = await fetch(new URL(path, st.backendOrigin), {
    method: "POST", body, headers: { "content-type": "application/json",
      ...await svcSign(TURN_SECRET, { method: "POST", path, id, body, nowS: Math.floor(st.clock.now() / 1000) }) },
  });
  expect(response.status).toBe(200);
  return response;
}

async function signedTurn(app: AppId, phone: string, id: string, text: string): Promise<TurnResponse> {
  const payload: TurnRequest = { channel: "blooio", from: phone, to: null, messageId: id, text,
    receivedAt: st.clock.now(), transport: "imessage", app: publicAppId(app) };
  return (await signedPost(TURN_PATH, id, payload)).json() as Promise<TurnResponse>;
}

async function signedRelay(request: RelaySendRequest): Promise<RelaySendResponse> {
  return (await signedPost(RELAY_PATH, `${request.messageId}:relay`, request)).json() as Promise<RelaySendResponse>;
}

const runtimeOf = (app: AppId) => [...st.svc.runtimes.values()].find(r => r.app.id === app)!;
async function probeStatus(app: AppId, opp: string) {
  const queue = await sql`select m.type, o.status, o.attempts, o.note, o.next_attempt_at, o.last_error
    from network.messages m left join platform.outbound o on o.app_id=m.app_id and o.id=m.id
    where m.app_id=${app} and m.opportunity_id=${opp} and m.direction='outbound'`;
  const refusals = await sql`select type, payload->>'reason' as reason from network.events
    where app_id=${app} and at >= ${new Date(st.clock.now() - MINUTE)} and payload ? 'reason'`;
  return JSON.stringify({queue, refusals});
}
const teenItemsOf = async (memberId: string) =>
  ((await staffAs(REVIEWER, "GET", "/apps/friendship/review")).body.items as { oppId: string; revision: number; proposal: { participants: string[]; alternates: string[] }; teen?: { members: Record<string, unknown>[] } }[])
    .filter(i => i.proposal.participants.includes(memberId));
const pendingTeenItemsOf = (memberId: string) => runtimeOf("friendship").readState(n => n.exportState().opps
  .filter(o => o.stage === "review" && o.participants.includes(memberId))
  .map(o => ({ oppId: o.id, revision: o.review?.rerolls?.length ?? 0, proposal: { participants: [...o.participants], alternates: [...o.alternates] } })));
const switchRows = (network: string) => sql<{ ok: boolean; on: boolean }[]>`select ok, (detail->>'teenIntros')::boolean as on from network.staff_audit
  where target_id = ${`teen_intros_${network}`} and detail->>'phase' = 'result' order by at, id`;

async function startTeenFixture() {
  judgedPackets.length = 0;
  carrier.length = 0;
  classifications = 0;
  st = await startStack({
    relayClassifier: async () => { classifications++; return { flags: [], block: [] }; },
    simulatedOutbound: { line: "+12125550199", provider: {
      kind: "sim",
      async send(req) {
        expect(req.to).toMatch(/^\+121255501[0-9]{2}$/);
        carrier.push(req);
        return { providerMessageId: req.idempotencyKey, chatId: req.to, status: "sent", transport: "sim", historyRecorded: true };
      },
    } },
    reviewJudge: { reviewer: reviewActor, judge: async (packet, options) => {
      judgedPackets.push(packet);
      if (reviewFixture) return reviewFixture.judge.judge(packet, options);
      return { verdict: "approve", reason: "none", explanation: "e2e judgment", model: "simulated", promptVersion: REVIEW_JUDGE_PROMPT_VERSION };
    } },
    staffTokens: `admin@friendship:${ADMIN},admin@ntwrk:${ADMIN},admin@love:${ADMIN},safety@friendship:${SAFETY},safety@ntwrk:${SAFETY},reviewer@friendship:${REVIEWER},safety@love:${LOVE_SAFETY},safety@friendship:${FRIENDSHIP_SAFETY}`,
  });
  sql = new SQL({ url: st.url, max: 2 });
  staffServer = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => st.svc.fetch(req) });
}

async function closeTeenFixture() {
  await staffServer?.stop(true);
  await sql?.close();
  await st?.close();
}

describe.skipIf(!pgAvailable)("spec/friendIntroAge.md and spec/teenIntroSwitch.md on ntwrk", () => {
  beforeAll(startTeenFixture, T);
  afterAll(closeTeenFixture, T);

  test("a fresh ntwrk Friend pair books a public daytime meeting after both signed assents", async () => {
    const firstPhone = newPhone(), secondPhone = newPhone();
    const rt = runtimeOf("ntwrk");
    expect((await st.staff("/apps/ntwrk/matching", { on: false })).status).toBe(200);
    for (const [phone, name, birthday] of [[firstPhone, "Lena", "2010-03-15"], [secondPhone, "Rhea", "2009-06-01"]] as const) {
      expect((await st.staff("/apps/ntwrk/invite", { phone })).status).toBe(200);
      const joined = await birthdateJoin("ntwrk", phone, name, birthday, { homeCity: "nyc" });
      expect(joined.status, JSON.stringify({ error: joined.body.error, code: joined.body.code })).toBe(200);
      await signedTurn("ntwrk", phone, `signed-ntwrk-teen-area-${name}`, "Weekends mostly, I'm around Greenpoint. I like climbing and board games.");
      await signedTurn("ntwrk", phone, `signed-ntwrk-teen-size-${name}`, "One-on-one is good.");
    }
    const firstId = await memberOf(firstPhone, "ntwrk"), secondId = await memberOf(secondPhone, "ntwrk");
    const pair = [firstId, secondId].toSorted();
    const ready = () => rt.readState(net => net.packInput(st.clock.now()).members
      .filter(member => member.teenReady && pair.includes(member.id)).map(member => member.id));
    expect(await ready()).toEqual([]);
    await confirmAges("ntwrk", firstId);
    expect(await ready()).toEqual([firstId]);
    await confirmAges("ntwrk", secondId);
    const request = "Can you help me make a few new friends in the city?";
    expect(await signedTurn("ntwrk", secondPhone, "signed-ntwrk-teen-peer-request", request)).toMatchObject({ app: "ntwrk", memberId: secondId });
    expect((await rt.pg.load())?.requests).toContainEqual(expect.objectContaining({ memberId: secondId, kind: "people", desireId: "new_friendship" }));
    const input = await rt.readState(net => net.packInput(st.clock.now()));
    expect(input.members.filter(member => member.teenReady && pair.includes(member.id)).map(member => member.id).toSorted()).toEqual(pair);
    expect(input.edges.some(edge => edge.type === "avoid" && pair.includes(edge.from) && pair.includes(edge.to))).toBe(false);

    expect((await st.staff("/apps/ntwrk/matching", { on: true })).status).toBe(200);
    st.clock.advance(4 * HOUR);
    expect(await signedTurn("ntwrk", firstPhone, "signed-ntwrk-teen-request", request)).toMatchObject({ app: "ntwrk", memberId: firstId });
    await rt.tick();
    const state = await rt.pg.load();
    expect(state?.requests).toContainEqual(expect.objectContaining({ memberId: firstId, kind: "people", category: "social" }));
    const pending = state?.opps.filter(opp => opp.stage === "review" && opp.participants.includes(firstId));
    expect(pending).toHaveLength(1);
    const opp = pending![0]!;
    expect(opp.category).toBe("social");
    expect(opp.participants.toSorted()).toEqual(pair);
    const stored = async () => (await rt.pg.load())?.opps.find(current => current.id === opp.id);
    const messages = () => sql<{ member_id: string; type: string; body: string }[]>`select m.member_id, m.type, m.body from network.messages m
      join platform.outbound o on o.app_id = m.app_id and o.id = m.id
      where m.app_id = 'ntwrk' and m.opportunity_id = ${opp.id} and m.direction = 'outbound'
        and o.status in ('sent', 'delivered') order by m.ts, m.id`;
    expect(await messages()).toEqual([]);

    await st.svc.reviewJudgeTick();
    const packet = judgedPackets.find(candidate => candidate.oppId === opp.id);
    expect(packet?.rubric).toBe("minor");
    expect(packet?.roster.map(member => member.teen?.age).toSorted()).toEqual([16, 17]);
    expect((await stored())?.review).toMatchObject({ decision: "approve", approver: "judge", reviewer: reviewActor });
    st.clock.advance(HOUR);
    await rt.tick();
    expect((await stored())?.stage).toBe("probing");
    const firstMessages = await messages();
    expect(firstMessages.map(message => message.member_id), await probeStatus("ntwrk", opp.id)).toEqual([firstId]);
    expect(firstMessages[0]?.body).not.toMatch(/\b(?:Lena|Rhea)\b/);

    st.clock.advance(MINUTE);
    const firstYes = await signedTurn("ntwrk", firstPhone, "signed-ntwrk-teen-first-yes", "Yes, Saturday at 10am works for me.");
    expect(firstYes).toMatchObject({ outcome: "handled", app: "ntwrk", memberId: firstId });
    if (firstYes.outcome !== "handled") throw new Error("Expected the requester assent to be handled");
    expect(firstYes.replies.join("\n")).not.toMatch(/\b(?:Lena|Rhea)\b/);
    await rt.tick();
    expect(await stored()).toMatchObject({ stage: "probing", status: expect.arrayContaining([[firstId, "available"]]) });
    const beforeSecondYes = await messages();
    expect(beforeSecondYes.map(message => message.member_id)).toEqual([firstId, secondId]);
    expect(beforeSecondYes.every(message => ["probe", "scheduling"].includes(message.type) && !/\b(?:Lena|Rhea)\b/.test(message.body))).toBe(true);

    st.clock.advance(MINUTE);
    const messageId = "signed-ntwrk-teen-second-yes";
    const secondYes = await signedTurn("ntwrk", secondPhone, messageId, "Yes, Saturday at 10am works for me.");
    expect(secondYes).toMatchObject({ outcome: "handled", app: "ntwrk", memberId: secondId, accountEligible: true });
    if (secondYes.outcome !== "handled") throw new Error("Expected the peer assent to be handled");
    await rt.tick();
    const booked = await stored();
    expect(booked).toMatchObject({ stage: "scheduled", participants: expect.arrayContaining(pair) });
    expect(booked?.status.filter(([, status]) => status === "yes").map(([id]) => id).toSorted()).toEqual(pair);
    expect(booked?.meetingAt).toBeGreaterThan(st.clock.now());
    const meeting = localParts(booked!.meetingAt!, "America/New_York");
    const startMinute = meeting.hour * 60 + meeting.minute;
    expect(startMinute).toBeGreaterThanOrEqual(10 * 60);
    expect(startMinute + 2 * 60).toBeLessThanOrEqual(19 * 60);
    const bookedVenue = VENUES.find(place => place.id === booked?.venueId);
    const seededVenue = ALL_SEED_VENUES.find(place => place.id === booked?.venueId);
    expect(bookedVenue ? bookedVenue.allAges === true : seededVenue ? isVenueAllAges(seededVenue) : false).toBe(true);
    expect(secondYes.replies.join("\n")).toMatch(/\bLena\b/);
    expect(secondYes.replyIds).not.toHaveLength(0);
    const ack: TurnReceiptRequest = { channel: "blooio", messageId, replyIds: secondYes.replyIds, outcome: "accepted",
      providerMessageIds: secondYes.replyIds.map((_, index) => `simulated-ntwrk-teen-booking-${index}`), historyRecorded: true };
    const body = JSON.stringify(ack);
    const receipt = await fetch(new URL(TURN_RECEIPT_PATH, st.backendOrigin), { method: "POST", body,
      headers: { "content-type": "application/json", ...await svcSign(TURN_SECRET,
        { method: "POST", path: TURN_RECEIPT_PATH, id: `${messageId}:receipt`, body, nowS: Math.floor(st.clock.now() / 1000) }) } });
    expect({ status: receipt.status, body: await receipt.json() }).toEqual({ status: 200, body: { ok: true, replayed: false } });
    const reveals = (await messages()).filter(message => message.type === "proposal");
    expect(reveals.map(message => message.member_id).toSorted()).toEqual(pair);
    expect(reveals.find(message => message.member_id === firstId)?.body).toMatch(/\bRhea\b/);
    expect(reveals.find(message => message.member_id === secondId)?.body).toMatch(/\bLena\b/);
    reviewFixture?.complete("ntwrk", {
      probes: beforeSecondYes.length, signedAssents: booked?.status.filter(([, status]) => status === "yes").length ?? 0, reveals: reveals.length,
    });
  }, T);
});

describe.skipIf(!pgAvailable)("spec/teenIntroSwitch.md and spec/friendIntroAge.md through HTTP (owner decision 2026-11-22, answers A2 to A5)", () => {
  beforeAll(startTeenFixture, T);
  afterAll(closeTeenFixture, T);

  const scenarios = [
    { title: "signed Friendship books after both signed assents and relays only before staff stop", blockPeer: false, firstName: "Tess", peerName: "Uma" },
    { title: "signed Friendship closes on an explicit block before contacting the peer", blockPeer: true, firstName: "Pia", peerName: "Vera" },
  ];
  for (const { title, blockPeer, firstName, peerName } of scenarios) test(title, async () => {
    if (blockPeer) {
      st.clock.set(Date.UTC(2026, 9, 9, 13));
      expect((await st.staff("/apps/friendship/matching", { on: false })).status).toBe(200);
    }
    const p16 = newPhone(), p17 = newPhone(), pAdult = newPhone();
    expect((await birthdateJoin("friendship", p16, firstName, "2010-03-15")).status).toBe(200);
    expect((await birthdateJoin("friendship", p17, peerName, "2009-06-01")).status).toBe(200);
    expect((await webJoin(st, "friendship", pAdult, { age: 30, firstName: "Vic", interests: ["climbing", "board games"] })).res.status).toBe(200);
    const t16 = await memberOf(p16), t17 = await memberOf(p17), adult = await memberOf(pAdult);
    await confirmAges("friendship", t16, t17);
    expect((await sql`select birth_date from platform.people p join platform.phone_identities ph on ph.person_id = p.id where ph.e164 = ${p16}`)[0]).toEqual({ birth_date: 20100315 });

    for (const p of [p16, p17, pAdult]) {
      await st.text(p, "I want to find people to go climbing with this weekend, and to play board games.");
      await st.text(p, "Weekends mostly, I'm around Williamsburg.");
      await st.text(p, "One-on-one is good.");
    }
    for (const check of ["age", "liveness"]) {
      expect((await st.staff(`/apps/friendship/members/${adult}/verify`, { check, result: "pass", note: "e2e staff check" })).status).toBe(200);
    }
    expect((await st.staff("/apps/friendship/matching", { on: true })).status).toBe(200);
    expect(await runtimeOf("friendship").readState(n => n.teenIntrosEnabled())).toBe(true);
    expect(await runtimeOf("ntwrk").readState(n => n.teenIntrosEnabled())).toBe(true);
    expect(await runtimeOf("love").readState(n => n.teenIntrosEnabled())).toBe(false);
    expect((await staffAs(SAFETY, "GET", `/apps/friendship/safety/teen-age?memberId=${encodeURIComponent(t16)}`)).status).toBe(404);

    st.clock.advance(4 * HOUR);
    await st.text(p16, "Find me someone to go bouldering with in Brooklyn this Saturday afternoon");
    for (const r of st.svc.runtimes.values()) await r.tick();
    const [item] = await pendingTeenItemsOf(t16);
    expect(item).toBeDefined();
    expect([...item!.proposal.participants].sort()).toEqual([t16, t17].sort());
    expect(item!.proposal.alternates).not.toContain(adult);
    expect(await teenItemsOf(t16)).toEqual([]);

    if (!blockPeer) {
      expect((await staffAs(ADMIN, "POST", "/apps/love/teen-intros", { on: true })).body).toEqual({ ok: false, reason: "teen_intros_not_offered" });
      expect(await sql`select ok, detail->>'reason' as reason from network.staff_audit where target_id = 'teen_intros_love:nyc'`).toEqual([{ ok: false, reason: "teen_intros_not_offered" }]);
      expect((await staffAs(REVIEWER, "POST", "/apps/friendship/teen-intros", { on: false })).status).toBe(403);
    }

    const approve = { decision: "approve", revision: item!.revision };
    expect((await staffAs(REVIEWER, "POST", `/apps/friendship/review/${encodeURIComponent(item!.oppId)}`, approve)).body).toEqual({ ok: false, reason: "not_held_for_staff" });
    await st.svc.reviewJudgeTick();
    const packet = judgedPackets.find(p => p.oppId === item!.oppId);
    expect(packet?.rubric).toBe("minor");
    expect(packet?.ageFacts.codeChecks).toEqual(["teen_age_rule", "teen_place_all_ages", "teen_daytime_10_19", "no_adult_session_nearby"]);
    expect(packet?.roster.filter(m => m.teen).map(m => [m.firstName, m.teen!.age, m.teen!.apps?.includes("friendship")]).sort()).toEqual([[firstName, 16, true], [peerName, 17, true]]);
    expect(await runtimeOf("friendship").readState(n => n.exportState().opps.find(o => o.id === item!.oppId)?.review)).toMatchObject({ decision: "approve", approver: "judge", reviewer: reviewActor });
    expect(await runtimeOf("friendship").readState(n => n.teenItemCurrent(item!.oppId))).toBe(true);

    const rt = runtimeOf("friendship");
    const oppId = item!.oppId;
    const stored = async () => (await rt.pg.load())?.opps.find(o => o.id === oppId);
    const deliveredProbes = async () => (await sql<{ member_id: string }[]>`select m.member_id from network.messages m
      join platform.outbound o on o.app_id = m.app_id and o.id = m.id
      where m.app_id = 'friendship' and m.opportunity_id = ${oppId} and m.type in ('probe', 'scheduling') and m.direction = 'outbound'
        and o.status in ('sent', 'delivered') order by m.ts, m.id`).map(row => row.member_id);
    const reveals = () => sql<{ member_id: string }[]>`select member_id from network.messages
      where app_id = 'friendship' and opportunity_id = ${oppId} and type = 'proposal' and direction = 'outbound'`;
    st.clock.advance(HOUR);
    await rt.tick();
    expect((await stored())?.stage).toBe("probing");
    expect(await deliveredProbes(), await probeStatus("friendship", oppId)).toEqual([t16]);
    expect(await reveals()).toEqual([]);

    if (blockPeer) {
      for (const [phone, name, birthdate] of [[p16, firstName, "2010-03-15"], [p17, peerName, "2009-06-01"]] as const) {
        expect((await st.staff("/apps/ntwrk/invite", { phone })).status).toBe(200);
        expect((await birthdateJoin("ntwrk", phone, name, birthdate, { homeCity: "nyc" })).status).toBe(200);
      }
      const ntwrk = runtimeOf("ntwrk");
      const otherRequester = await memberOf(p16, "ntwrk"), otherPeer = await memberOf(p17, "ntwrk");
      const otherAppPair = [otherRequester, otherPeer].toSorted();
      const unconfirmed = await ntwrk.readState(net => net.packInput(st.clock.now()));
      expect(unconfirmed.members.some(m => otherAppPair.includes(m.id) && m.teenReady)).toBe(false);
      await confirmAges("ntwrk", ...otherAppPair);
      const input = await ntwrk.readState(net => net.packInput(st.clock.now()));
      expect(input.members.filter(member => member.teenReady && otherAppPair.includes(member.id)).map(member => member.id).toSorted()).toEqual(otherAppPair);
      expect(input.edges.some(edge => edge.type === "avoid" && edge.from !== edge.to && otherAppPair.includes(edge.from) && otherAppPair.includes(edge.to))).toBe(true);

      expect((await st.staff("/apps/ntwrk/matching", { on: true })).status).toBe(200);
      expect(await signedTurn("ntwrk", p16, "signed-teen-cross-app-request", "Find me someone to go bouldering with in Brooklyn this Saturday afternoon.")).toMatchObject({ app: "ntwrk", memberId: otherRequester });
      await ntwrk.tick();
      const otherState = await ntwrk.readState(net => net.exportState());
      expect(otherState.requests).toContainEqual(expect.objectContaining({ memberId: otherRequester, kind: "people" }));
      expect(otherState.opps.some(opp => otherAppPair.every(id => opp.participants.includes(id)))).toBe(false);

      st.clock.advance(MINUTE);
      expect(await signedTurn("friendship", p16, "signed-teen-first-probe-block", `Block ${peerName}.`)).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), memberId: t16 });
      expect(await sql`select from_id, to_id from network.edges where app_id = 'friendship' and type = 'blocked' and from_id = ${t16} and to_id = ${t17}`)
        .toEqual([{ from_id: t16, to_id: t17 }]);
      expect(await stored()).toMatchObject({ stage: "closed", closedReason: "blocked" });
      st.clock.advance(MINUTE);
      await signedTurn("friendship", p16, "signed-teen-blocked-assent", "Yes, Saturday at 10am works for me.");
      await rt.tick();
      expect(await stored()).toMatchObject({ stage: "closed" });
      expect((await stored())?.meetingAt).toBeUndefined();
      expect(await deliveredProbes()).toEqual([t16]);
      expect(await reveals()).toEqual([]);
      return;
    }

    st.clock.advance(MINUTE);
    expect(await signedTurn("friendship", p16, "signed-teen-consent-first", "Yes, Saturday at 10am works for me.")).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), memberId: t16 });
    await rt.tick();
    const first = await stored();
    expect(first?.status).toContainEqual([t16, "available"]);
    const refusals = (await sql<{ reason: string }[]>`select payload->>'reason' as reason from network.events
      where app_id = 'friendship' and type = 'send_refused' and payload->>'memberId' = ${t17}
        and at >= ${new Date(st.clock.now() - MINUTE)}`).map(row => row.reason);
    expect(await deliveredProbes(), `second teen probe refusals: ${refusals.join(", ")}`).toEqual([t16, t17]);
    expect(first?.stage).toBe("probing");
    expect(await reveals()).toEqual([]);

    st.clock.advance(MINUTE);
    expect(await signedTurn("friendship", p17, "signed-teen-consent-second", "Yes, Saturday at 10am works for me.")).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), memberId: t17 });
    await rt.tick();
    const booked = await stored();
    expect(booked).toMatchObject({ stage: "scheduled", participants: expect.arrayContaining([t16, t17]) });
    expect(booked?.meetingAt).toBeGreaterThan(st.clock.now());
    expect(booked?.status.filter(([, status]) => status === "yes").map(([id]) => id).toSorted()).toEqual([t16, t17].toSorted());
    expect((await reveals()).map(row => row.member_id).toSorted()).toEqual([t16, t17].toSorted());

    const openRelay = async (messageId: string, text: string): Promise<RelaySendRequest> => {
      st.clock.advance(MINUTE);
      const turn = await signedTurn("friendship", p16, messageId, text);
      expect(turn).toMatchObject({ outcome: "open", app: publicAppId("friendship"), memberId: t16, context: {
        activeItems: expect.arrayContaining([expect.objectContaining({ id: oppId })]),
      } });
      return { channel: "blooio", messageId, app: publicAppId("friendship"), memberId: t16, itemId: oppId, text };
    };
    const relayDeliveries = () => sql<{ status: string; history_recorded: boolean; provider_count: number }[]>`
      select status, history_recorded, jsonb_array_length(provider_message_ids)::int as provider_count
      from platform.outbound where app_id = 'friendship' and member_id = ${t17} and id like 'relay:%' order by id`;

    st.clock.advance(11 * MINUTE);
    expect(await relayDeliveries()).toEqual([]);
    expect(await signedTurn("friendship", p16, "signed-teen-relay-wrong-target", "Tell Nia I'm looking forward to climbing."))
      .toMatchObject({ outcome: "handled", app: publicAppId("friendship"), memberId: t16 });
    await openRelay("signed-teen-short-relay", `Tell ${peerName} hi`);
    const accepted = await openRelay("signed-teen-relay-before-stop", `Tell ${peerName} I'm looking forward to climbing.`);
    expect(await signedRelay(accepted)).toMatchObject({ decision: "pass", delivered: true, replayed: false });
    const delivered = await relayDeliveries();
    expect(delivered).toEqual([{ status: "sent", history_recorded: true, provider_count: 1 }]);
    expect(carrier.filter(row => row.to === p17 && row.text.includes("looking forward to climbing"))).toHaveLength(1);

    const blocked = await openRelay("signed-teen-relay-after-peer-block", `Tell ${peerName} I can bring water.`);
    const blocker = await st.svc.accounts.personFor(p17), blockedPerson = await st.svc.accounts.personFor(p16);
    if (!blocker || !blockedPerson) throw new Error("Both verified teens must retain their platform identities");
    await st.svc.people.block(blocker.id, blockedPerson.id, "ntwrk", st.clock.now());
    try {
      expect(await rt.readState(n => n.relayMatch(t16, oppId))).toBeUndefined();
      expect(await signedRelay(blocked)).toMatchObject({ decision: "block", delivered: false, replayed: false });
      expect(classifications).toBe(1);
      expect(await relayDeliveries()).toEqual(delivered);
      expect(carrier.filter(row => row.text.includes("bring water"))).toEqual([]);
    } finally {
      await sql`delete from platform.person_blocks where from_person=${blocker.id} and to_person=${blockedPerson.id} and origin_app='ntwrk'`;
    }
    const pending = await openRelay("signed-teen-relay-after-stop", `Tell ${peerName} I can bring my climbing shoes.`);

    expect((await staffAs(SAFETY, "POST", "/apps/friendship/teen-intros", { on: false })).body).toEqual({ ok: true });
    expect(await runtimeOf("friendship").readState(n => n.teenIntrosEnabled())).toBe(false);
    expect(await runtimeOf("ntwrk").readState(n => n.teenIntrosEnabled())).toBe(false);
    expect(await runtimeOf("friendship").readState(n => n.teenItemCurrent(item!.oppId))).toBe(false);
    expect(await stored()).toMatchObject({ stage: "closed" });
    expect(await signedRelay(pending)).toMatchObject({ decision: "block", delivered: false, replayed: false });
    expect(await relayDeliveries()).toEqual(delivered);
    expect(carrier.filter(row => row.text.includes("bring my climbing shoes"))).toEqual([]);
    expect(classifications).toBe(1);
    expect((await switchRows("friendship:nyc")).map(r => [r.ok, r.on])).toEqual([[true, false]]);
    expect((await switchRows("ntwrk:nyc")).map(r => [r.ok, r.on])).toEqual([[true, false]]);

    expect((await staffAs(SAFETY, "POST", "/apps/friendship/teen-intros", { on: true })).status).toBe(403);
    expect((await staffAs(ADMIN, "POST", "/apps/friendship/teen-intros", { on: true })).body).toEqual({ ok: true });
    expect(await runtimeOf("friendship").readState(n => n.teenIntrosEnabled())).toBe(true);
    expect(await runtimeOf("ntwrk").readState(n => n.teenIntrosEnabled())).toBe(true);
    expect((await switchRows("friendship:nyc")).map(r => [r.ok, r.on])).toEqual([[true, false], [true, true]]);
    expect((await switchRows("ntwrk:nyc")).map(r => [r.ok, r.on])).toEqual([[true, false], [true, true]]);
    expect(await stored()).toMatchObject({ stage: "closed" });
    await signedTurn("friendship", p16, "signed-teen-cleanup-16", "STOP");
    await signedTurn("friendship", p17, "signed-teen-cleanup-17", "STOP");
    reviewFixture?.complete("friendship", {
      probes: (await deliveredProbes()).length, signedAssents: booked?.status.filter(([, status]) => status === "yes").length ?? 0, reveals: (await reveals()).length,
    });
  }, T);

  test("a stop by a staff member who lacks the role on a teen network stops nothing, is refused and is audited for each network it cannot reach", async () => {
    const refusedRows = (actor: string) => sql<{ target_id: string; reason: string }[]>`select target_id, detail->>'reason' as reason from network.staff_audit
      where actor = ${actor} and target_id like 'teen_intros_%' and ok = false order by target_id`;
    const forbiddenActors = async (network: string) => (await sql<{ actor: string }[]>`select distinct actor from network.staff_audit
      where target_id = ${`teen_intros_${network}`} and ok = false and detail->>'reason' = 'forbidden'`).map(r => r.actor);
    const newActor = async (network: string, before: string[]) => {
      const added = (await forbiddenActors(network)).filter(a => !before.includes(a));
      expect(added).toHaveLength(1);
      return added[0]!;
    };
    expect(await runtimeOf("friendship").readState(n => n.teenIntrosEnabled())).toBe(true);
    expect(await runtimeOf("ntwrk").readState(n => n.teenIntrosEnabled())).toBe(true);
    const friendshipSwitchBefore = (await switchRows("friendship:nyc")).map(r => [r.ok, r.on]);
    const ntwrkSwitchBefore = (await switchRows("ntwrk:nyc")).map(r => [r.ok, r.on]);

    const friendshipRefusedBefore = await forbiddenActors("friendship:nyc");
    expect(await staffAs(LOVE_SAFETY, "POST", "/apps/love/teen-intros", { on: false })).toEqual({ status: 403, body: { ok: false, reason: "forbidden", code: "forbidden" } });
    expect(await runtimeOf("friendship").readState(n => n.teenIntrosEnabled())).toBe(true);
    expect(await runtimeOf("ntwrk").readState(n => n.teenIntrosEnabled())).toBe(true);
    const loveActor = await newActor("friendship:nyc", friendshipRefusedBefore);
    expect(await refusedRows(loveActor)).toEqual([{ target_id: "teen_intros_friendship:nyc", reason: "forbidden" }, { target_id: "teen_intros_ntwrk:nyc", reason: "forbidden" }]);

    const ntwrkRefusedBefore = await forbiddenActors("ntwrk:nyc");
    expect(await staffAs(FRIENDSHIP_SAFETY, "POST", "/apps/friendship/teen-intros", { on: false })).toEqual({ status: 403, body: { ok: false, reason: "forbidden", code: "forbidden" } });
    expect(await runtimeOf("friendship").readState(n => n.teenIntrosEnabled())).toBe(true);
    expect(await runtimeOf("ntwrk").readState(n => n.teenIntrosEnabled())).toBe(true);
    expect((await switchRows("friendship:nyc")).map(r => [r.ok, r.on])).toEqual(friendshipSwitchBefore);
    expect((await switchRows("ntwrk:nyc")).map(r => [r.ok, r.on])).toEqual(ntwrkSwitchBefore);
    const friendshipActor = await newActor("ntwrk:nyc", ntwrkRefusedBefore);
    expect(await refusedRows(friendshipActor)).toEqual([{ target_id: "teen_intros_ntwrk:nyc", reason: "forbidden" }]);
  }, T);

  test("an open report about a teen on friends.help takes the teen out of the ntwrk teen pool through platform.teen_pool_holds, and the other teen stays in it", async () => {
    const pIda = newPhone(), pJoy = newPhone();
    for (const [p, firstName, born] of [[pIda, "Ida", "2009-06-01"], [pJoy, "Joy", "2010-03-15"]] as const) {
      expect((await birthdateJoin("friendship", p, firstName, born)).status).toBe(200);
      expect((await st.staff("/apps/ntwrk/invite", { phone: p })).status).toBe(200);
      expect((await birthdateJoin("ntwrk", p, firstName, born, { homeCity: "nyc" })).status).toBe(200);
    }
    const idaN = await memberOf(pIda, "ntwrk"), joyN = await memberOf(pJoy, "ntwrk"), joyF = await memberOf(pJoy);
    await confirmAges("ntwrk", idaN, joyN);
    const ntwrkTeenReady = () => runtimeOf("ntwrk").unitOfWork(n => n.packInput(st.clock.now()).members
      .filter(m => m.teenReady === true && (m.id === idaN || m.id === joyN)).map(m => m.id).sort());
    const holds = () => sql<{ app_id: string }[]>`select h.app_id from platform.teen_pool_holds h join platform.people p on p.phone_hash = h.phone_hash
      join platform.phone_identities ph on ph.person_id = p.id where ph.e164 = ${pIda} order by h.app_id`;
    expect(await ntwrkTeenReady()).toEqual([idaN, joyN].sort());
    expect(await holds()).toEqual([]);

    let seq = 0;
    const sayOnFriendship = (body: string) => runtimeOf("friendship").unitOfWork(n => n.onInbound({ id: `e2e-teen-cross-${++seq}`, memberId: joyF, body, ts: st.clock.now(), channel: "sms" }));
    for (const body of ["hi!", "More time outdoors.", "Weekends, mostly.", "One-on-one is good."]) await sayOnFriendship(body);
    await sayOnFriendship("report Ida, she was rude to me");
    expect(await holds()).toEqual([{ app_id: "friendship" }]);
    expect(await ntwrkTeenReady()).toEqual([joyN]);
  }, T);

  test("a teen pair row in platform.teen_pair_avoid gives the ntwrk engine input an avoid edge between the two teens", async () => {
    const pKai = newPhone(), pLea = newPhone();
    for (const [p, firstName, born] of [[pKai, "Kai", "2009-08-01"], [pLea, "Lea", "2010-01-15"]] as const) {
      expect((await birthdateJoin("friendship", p, firstName, born)).status).toBe(200);
      expect((await st.staff("/apps/ntwrk/invite", { phone: p })).status).toBe(200);
      expect((await birthdateJoin("ntwrk", p, firstName, born, { homeCity: "nyc" })).status).toBe(200);
    }
    const kai = await memberOf(pKai, "ntwrk"), lea = await memberOf(pLea, "ntwrk");
    await confirmAges("ntwrk", kai, lea);
    const pair = [kai, lea].sort().join("|");
    const ntwrkInput = () => runtimeOf("ntwrk").unitOfWork(n => {
      const input = n.packInput(st.clock.now());
      return {
        ready: input.members.filter(m => m.teenReady === true && (m.id === kai || m.id === lea)).map(m => m.id).sort(),
        avoid: input.edges.filter(e => e.type === "avoid" && [e.from, e.to].sort().join("|") === pair).length,
      };
    });
    expect(await ntwrkInput()).toEqual({ ready: [kai, lea].sort(), avoid: 0 });
    const hashes = (await sql<{ phone_hash: string }[]>`select p.phone_hash from platform.people p join platform.phone_identities ph on ph.person_id = p.id
      where ph.e164 in ${sql([pKai, pLea])} order by p.phone_hash`).map(r => r.phone_hash);
    expect(hashes).toHaveLength(2);
    await sql`insert into platform.teen_pair_avoid (phone_hash_a, phone_hash_b, at) values (${hashes[0]!}, ${hashes[1]!}, ${new Date(st.clock.now())})`;
    const after = await ntwrkInput();
    expect(after.ready).toEqual([kai, lea].sort());
    expect(after.avoid).toBeGreaterThan(0);
  }, T);

  test("a minor report about a teen on friends.help writes no teen pool bar, keeps the teen out of the pool, and the staff teen doubt clear returns the teen to it", async () => {
    const pMia = newPhone(), pNoa = newPhone();
    for (const [p, firstName, born] of [[pMia, "Mia", "2009-08-01"], [pNoa, "Noa", "2010-01-15"]] as const) {
      expect((await birthdateJoin("friendship", p, firstName, born)).status).toBe(200);
    }
    const mia = await memberOf(pMia), noa = await memberOf(pNoa);
    await confirmAges("friendship", mia, noa);
    const ready = () => runtimeOf("friendship").unitOfWork(n => n.packInput(st.clock.now()).members
      .filter(m => m.teenReady === true && (m.id === mia || m.id === noa)).map(m => m.id).sort());
    const bars = () => sql<{ reason: string }[]>`select b.reason from platform.teen_pool_bars b join platform.people p on p.phone_hash = b.phone_hash
      join platform.phone_identities ph on ph.person_id = p.id where ph.e164 = ${pMia}`;
    const reportsAboutMia = () => runtimeOf("friendship").readState(n => n.safetyReports().filter(r => r.subjectId === mia).map(r => [r.kind, r.status]));
    expect(await ready()).toEqual([mia, noa].sort());

    let seq = 0;
    const sayOnFriendship = (body: string) => runtimeOf("friendship").unitOfWork(n => n.onInbound({ id: `e2e-teen-minor-${++seq}`, memberId: noa, body, ts: st.clock.now(), channel: "sms" }));
    for (const body of ["hi!", "More time outdoors.", "Weekends, mostly.", "One-on-one is good."]) await sayOnFriendship(body);
    await sayOnFriendship("report Mia, she's only 12");
    expect(await reportsAboutMia()).toEqual([["minor", "open"]]);
    expect(await bars()).toEqual([]);
    expect(await ready()).toEqual([noa]);

    const cleared = await staffAs(SAFETY, "POST", "/apps/friendship/safety/clear-minor", { memberId: mia, note: "checked the birth date with the member" });
    expect(cleared.status).toBe(200);
    expect(cleared.body.ok).toBe(true);
    expect(await reportsAboutMia()).toEqual([["minor", "dismissed"]]);
    expect(await bars()).toEqual([]);
    expect(await ready()).toEqual([mia, noa].sort());
  }, T);
});
