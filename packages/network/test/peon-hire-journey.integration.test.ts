import { afterAll, beforeAll, expect, test } from "vitest";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem, REVIEW_JUDGE_PROMPT_VERSION, simulatedServiceJudge, type ReviewJudge } from "../../engine/src/reviewJudge.ts";
import { dropTestDb, pgAvailable, testDb } from "../../../apps/observatory/test/pg.ts";
import { BlooioAdapter, DryRunAdapter, type Delivery, type Outbound } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";

const secret = "peon-hire-journey-signed-fixture";
const startAt = Date.UTC(2026, 10, 12, 17);
let clock = new SimClock(startAt);
let url: string, db: SQL, service: NetworkService;
const accepted = new Set<string>();
let turnId = 0;
let holdQueue = false;

class HoldingCarrier extends BlooioAdapter {
  override async deliver(messages: Outbound[]): Promise<Delivery[]> { return holdQueue ? [] : super.deliver(messages); }
}

function start(reviewJudge: ReviewJudge = holdEveryItem.judge) {
  service = new NetworkService({ url, clock, instance: "peon-hire-journey", log: () => {}, photoStorage: null, notify: false,
    tokens: "admin:adm-tok,safety:saf-tok", env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge,
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "peon:nyc" }],
    adapter: (_net, rt) => rt.app.id === "peon" ? new HoldingCarrier({ from: "+12125550100", clock, app: "peon",
      log: () => {}, provider: { kind: "sim", send: async request => {
        accepted.add(request.idempotencyKey);
        return { providerMessageId: request.idempotencyKey, status: "sent" };
      } },
    }) : new DryRunAdapter(() => {}),
  });
  return service.start();
}

async function turn(from: string, text: string) {
  const messageId = `hire-${++turnId}`;
  const payload: TurnRequest = { messageId, from, text, receivedAt: clock.now(), channel: "blooio", to: null, transport: "sms" };
  const body = JSON.stringify(payload);
  const res = await service.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", body, headers: {
    "content-type": "application/json",
    ...await svcSign(secret, { method: "POST", path: TURN_PATH, id: messageId, body, nowS: Math.floor(clock.now() / 1000) }),
  } }));
  const out = { status: res.status, body: await res.json() };
  clock.advance(MINUTE);
  return out;
}

const staff = (path: string, body?: object, token = "adm-tok") => service.fetch(new Request(`http://127.0.0.1/apps/peon${path}`, {
  method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
}));

beforeAll(async () => {
  if (!pgAvailable) return;
  url = await testDb();
  db = new SQL({ url, max: 2 });
  await start();
}, 120_000);

afterAll(async () => {
  await service?.close();
  await db?.close();
  await dropTestDb();
});

async function join(phone: string, line: string) {
  const r = await turn(phone, `join peon\n${line}`);
  return { body: r.body, id: (await service.memberApps(phone))[0]?.memberId as string | undefined };
}
async function postOnLine(phone: string, role: string) {
  const readBack = await turn(phone, `We're hiring a ${role}, level 2, 3 openings, $90k-$125k, remote. Must have SQL level 2`);
  expect(readBack.body.replies[0]).toMatch(/^Here's your job post: .*Reply yes to post it/);
  const saved = await turn(phone, "yes");
  expect(saved.body.replies[0]).toMatch(new RegExp(`^Posted: ${role}\\.`));
}
const verify = async (memberId: string, company: string) =>
  expect(await (await staff(`/employers/${memberId}/verify`, { company, note: "Verified by a staff reviewer." })).json()).toEqual({ ok: true });
async function saveSearch(phone: string, role: string) {
  const draft = await turn(phone, `PEON JOB SEARCH ${role}; level 2; minimum $85,000; mode remote; skills sql=4`);
  const proof = /CONFIRM PEON JOB SEARCH search_[a-p]{16}/.exec(draft.body.replies?.[0] ?? "")?.[0];
  return proof ? (await turn(phone, proof)).body.replies : draft.body.replies;
}
type ReviewItem = { oppId: string; revision: number; proposal: { participants: string[] } };
const reviewItems = async () => (await (await staff("/review")).json()).items as ReviewItem[];
const decide = async (item: ReviewItem) =>
  (await staff(`/review/${encodeURIComponent(item.oppId)}`, { decision: "approve", revision: item.revision })).json();
const messagesOf = (oppId: string) => db`select m.member_id as "to", m.type, m.body, o.status from network.messages m
  left join platform.outbound o on o.app_id=m.app_id and o.id=m.id where m.app_id='peon' and m.opportunity_id=${oppId} order by m.ts, m.id`;
const stateOf = async (oppId: string) => (await db`select state from network.opportunities where app_id='peon' and id=${oppId}`)[0]?.state;
const searches = (memberId: string) => db`select status from network.intents where app_id='peon' and member_id=${memberId} and details='peon:search'`;
const runtime = () => service.runtimeFor("peon")!;
async function matchingDay(phones: readonly string[], runJudge = true) {
  const queue = (runtime().adapter as BlooioAdapter).queue;
  for (const phone of phones) await queue.inbound(phone);
  const day = Math.floor((clock.now() + 24 * HOUR) / (24 * HOUR)) * 24 * HOUR + 19 * HOUR;
  clock.advance((day >= clock.now() + 24 * HOUR ? day : day + 24 * HOUR) - clock.now());
  await runtime().tick();
  if (runJudge) for (let run = 0; run < 3; run++) await service.reviewJudgeTick();
  return reviewItems();
}
const pairOf = (items: ReviewItem[], candidate: string, employer: string) =>
  items.find(item => item.proposal.participants.includes(candidate) && item.proposal.participants.includes(employer));

test.skipIf(!pgAvailable)("a posting confirmed on the line reaches an introduction only after review and both yeses", async () => {
  const employerPhone = "+12125550191", candidatePhone = "+12125550192", minorPhone = "+12125550193", unknownAgePhone = "+12125550194";
  expect((await staff("/matching", { on: true })).status).toBe(200);
  const employer = (await join(employerPhone, "My name is Sam. I am 36 years old.")).id!;
  await postOnLine(employerPhone, "data analyst");
  await verify(employer, "Acme");
  const candidate = (await join(candidatePhone, "My name is Rae. I am 29 years old.")).id!;
  expect(await saveSearch(candidatePhone, "data analyst")).toEqual(["I saved your Peon job search. I'll ask you before any introduction."]);

  const minor = (await join(minorPhone, "My name is Kim. I am 16 years old.")).id!;
  expect(await saveSearch(minorPhone, "data analyst")).toEqual([]);
  expect(await searches(minor)).toEqual([]);
  const unknownAge = await join(unknownAgePhone, "My name is Uma.");
  expect(unknownAge.body).toMatchObject({ reason: "onboarding_asked", memberId: null });
  expect(unknownAge.id).toBeUndefined();
  expect(await saveSearch(unknownAgePhone, "data analyst")).toEqual([]);
  expect(await db`select 1 from network.intents where app_id='peon' and details='peon:search' and member_id<>${candidate}`).toEqual([]);

  const items = await matchingDay([employerPhone, candidatePhone, minorPhone, unknownAgePhone]);
  const item = pairOf(items, candidate, employer)!;
  expect(item).toBeDefined();
  expect(items.flatMap(i => i.proposal.participants)).not.toContain(minor);
  await runtime().deliver();
  expect(await messagesOf(item.oppId)).toEqual([]);

  expect(await decide(item)).toEqual({ ok: true });
  await runtime().deliver();
  const first = await messagesOf(item.oppId);
  expect(first).toEqual([expect.objectContaining({ to: candidate, type: "probe", status: "sent" })]);
  expect(first[0]!.body).not.toContain("Sam");

  await turn(candidatePhone, "Yes");
  await runtime().deliver();
  const employerProbe = (await messagesOf(item.oppId)).find(m => m.to === employer);
  expect(employerProbe).toMatchObject({ type: "probe", status: "sent" });
  expect(employerProbe!.body).not.toContain("Rae");

  const intro = await turn(employerPhone, "Yes");
  expect(intro.body.replies[0]).toContain("Rae");
  await runtime().deliver();
  const introductions = (await messagesOf(item.oppId)).filter(m => m.type === "proposal");
  expect(introductions).toHaveLength(2);
  expect(introductions).toEqual(expect.arrayContaining([
    expect.objectContaining({ to: candidate, body: expect.stringContaining("Sam"), status: "sent" }),
    expect.objectContaining({ to: employer, body: expect.stringContaining("Rae") }),
  ]));
  expect(await stateOf(item.oppId)).toBe("SCHEDULED");
}, 300_000);

test.skipIf(!pgAvailable)("an unverified employer, a ban, a posting closed during review and STOP from either side stop the introduction", async () => {
  const roles = ["software engineer", "accountant", "registered nurse", "customer support", "sales rep"] as const;
  const [unverified, banned, closed, candidateStop, employerStop] = roles.map((role, n) => ({
    role, employerPhone: `+121255502${String(n * 2).padStart(2, "0")}`, candidatePhone: `+121255502${String(n * 2 + 1).padStart(2, "0")}`,
    employer: "", candidate: "",
  }));
  const cases = [unverified!, banned!, closed!, candidateStop!, employerStop!];
  for (const [n, c] of cases.entries()) {
    c.employer = (await join(c.employerPhone, `My name is Em${"abcde"[n]}. I am 40 years old.`)).id!;
    await postOnLine(c.employerPhone, c.role);
    if (c !== unverified) await verify(c.employer, `Company ${n}`);
    c.candidate = (await join(c.candidatePhone, `My name is Ca${"abcde"[n]}. I am 30 years old.`)).id!;
    expect(await saveSearch(c.candidatePhone, c.role)).toEqual(["I saved your Peon job search. I'll ask you before any introduction."]);
  }
  const items = await matchingDay(cases.flatMap(c => [c.employerPhone, c.candidatePhone]));
  expect(items.some(i => i.proposal.participants.includes(unverified!.candidate) || i.proposal.participants.includes(unverified!.employer))).toBe(false);
  const item = (c: typeof banned) => pairOf(items, c!.candidate, c!.employer)!;
  for (const c of [banned, closed, candidateStop, employerStop]) expect(item(c)).toBeDefined();

  expect(await (await staff("/safety/ban", { memberId: banned!.candidate, by: "phone", note: "Confirmed by staff." }, "saf-tok")).json()).toEqual({ ok: true });
  expect(await decide(item(banned))).toEqual({ ok: false, reason: "not_in_review" });
  await runtime().deliver();
  expect(await messagesOf(item(banned).oppId)).toEqual([]);
  expect((await turn(banned!.candidatePhone, "join peon\nMy name is Cab. I am 30 years old.")).body).toMatchObject({ reason: "held", replies: [], accountEligible: false });

  expect((await turn(closed!.employerPhone, "We filled it.")).body.replies[0]).toMatch(/^Close your registered nurse post\?/);
  expect((await turn(closed!.employerPhone, "yes")).body.replies[0]).toMatch(/^Closed: registered nurse\./);
  expect(await decide(item(closed))).toEqual({ ok: false, reason: "not_in_review" });
  await runtime().deliver();
  expect(await messagesOf(item(closed).oppId)).toEqual([]);

  expect(await decide(item(candidateStop))).toEqual({ ok: true });
  await runtime().deliver();
  expect((await turn(candidateStop!.candidatePhone, "STOP")).body).toMatchObject({ consent: { state: "opted_out", scope: "all" } });
  expect((await turn(candidateStop!.candidatePhone, "Yes")).body.replies).toEqual(["You're unsubscribed from peon, so I can't reply. Reply START to resume."]);
  await runtime().deliver();
  expect(await messagesOf(item(candidateStop).oppId)).toEqual([expect.objectContaining({ to: candidateStop!.candidate, type: "probe", status: "sent" })]);
  expect(await stateOf(item(candidateStop).oppId)).toBe("SKIPPED");

  expect(await decide(item(employerStop))).toEqual({ ok: true });
  await runtime().deliver();
  await turn(employerStop!.candidatePhone, "Yes");
  await runtime().deliver();
  expect((await turn(employerStop!.employerPhone, "STOP")).body).toMatchObject({ consent: { state: "opted_out", scope: "all" } });
  expect((await turn(employerStop!.employerPhone, "Yes")).body.replies).toEqual(["You're unsubscribed from peon, so I can't reply. Reply START to resume."]);
  await runtime().deliver();
  const after = await messagesOf(item(employerStop).oppId);
  expect(after.map(m => [m.to, m.type])).toEqual(expect.arrayContaining([[employerStop!.employer, "probe"], [employerStop!.candidate, "probe"], [employerStop!.candidate, "cancellation"]]));
  expect(after.filter(m => m.type === "proposal")).toEqual([]);
  expect(after.some(m => /Cae|Eme/.test(m.body))).toBe(false);
  expect(await stateOf(item(employerStop).oppId)).toBe("SKIPPED");

  const changed = { role: "warehouse logistics", employerPhone: "+12125550210", candidatePhone: "+12125550211" };
  const changedEmployer = (await join(changed.employerPhone, "My name is Emf. I am 40 years old.")).id!;
  await postOnLine(changed.employerPhone, changed.role);
  await verify(changedEmployer, "Company 5");
  const changedCandidate = (await join(changed.candidatePhone, "My name is Caf. I am 30 years old.")).id!;
  await saveSearch(changed.candidatePhone, changed.role);
  const changedItem = pairOf(await matchingDay([changed.employerPhone, changed.candidatePhone]), changedCandidate, changedEmployer)!;
  expect(changedItem).toBeDefined();
  holdQueue = true;
  expect(await decide(changedItem)).toEqual({ ok: true });
  expect(await messagesOf(changedItem.oppId)).toEqual([expect.objectContaining({ to: changedCandidate, type: "probe", status: "pending" })]);
  expect((await turn(changed.employerPhone, "Update my job post: $95k-$130k")).body.replies[0]).toMatch(/\$95k-\$130k/);
  expect((await turn(changed.employerPhone, "yes")).body.replies[0]).not.toBe("");
  holdQueue = false;
  await runtime().deliver();
  expect(await messagesOf(changedItem.oppId)).toEqual([expect.objectContaining({ to: changedCandidate, type: "probe", status: "suppressed_ineligible" })]);

  await verify(unverified!.employer, "Company 0");
  expect(pairOf(await matchingDay([unverified!.employerPhone, unverified!.candidatePhone]), unverified!.candidate, unverified!.employer)).toBeDefined();
}, 300_000);

test.skipIf(!pgAvailable)("a Peon member whose age the platform does not know is never proposed for a fitting verified posting", async () => {
  expect((await staff("/matching", { on: true })).status).toBe(200);
  const role = "data analyst";
  const employerPhone = "+12125550220", adultPhone = "+12125550221", unknownPhone = "+12125550222";
  const employer = (await join(employerPhone, "My name is Emg. I am 41 years old.")).id!;
  await postOnLine(employerPhone, role);
  await verify(employer, "Company 6");
  const adult = (await join(adultPhone, "My name is Cag. I am 31 years old.")).id!;
  expect(await saveSearch(adultPhone, role)).toEqual(["I saved your Peon job search. I'll ask you before any introduction."]);
  const unknown = (await join(unknownPhone, "My name is Cah. I am 32 years old.")).id!;
  expect(await saveSearch(unknownPhone, role)).toEqual(["I saved your Peon job search. I'll ask you before any introduction."]);
  await db`update network.members set age = null where id = ${unknown}`;
  await db`update platform.people set lowest_age = null, birth_date = null, birth_lower = null, birth_upper = null,
    birth_youngest = null, birth_first_exact = null where id = (select person_id from network.members where id = ${unknown})`;
  await db`delete from platform.age_floor where phone_hash = (select p.phone_hash from network.members m join platform.people p on p.id = m.person_id where m.id = ${unknown})`;
  expect(await db`select age from platform.matching_ages where app_id = 'peon' and member_id = ${unknown}`).toEqual([{ age: null }]);
  await runtime().unitOfWork(net => {
    const saved = net.exportState();
    const member = saved.members.find(m => m.id === unknown)!;
    delete member.statedAge;
    member.ageUnknown = true;
    net.importState(saved);
  });

  const items = await matchingDay([employerPhone, adultPhone, unknownPhone]);
  const participants = items.flatMap(i => i.proposal.participants);
  expect(participants).toContain(adult);
  expect(participants).not.toContain(unknown);
  await runtime().deliver();
  expect(await db`select id from network.messages where app_id = 'peon' and member_id = ${unknown} and opportunity_id is not null`).toEqual([]);
}, 300_000);

test.skipIf(!pgAvailable)("staff verification and posting reach signed Hire only after the judge, then staff close unused seats", async () => {
  await service.close();
  await testDb();
  clock = new SimClock(startAt);
  const approval = simulatedServiceJudge({ exceptions: false });
  let heldOpportunity: string | undefined;
  await start({
    reviewer: approval.reviewer,
    judge: async (packet, options) => packet.oppId === heldOpportunity
      ? { verdict: "flag", reason: "vampire_extraction", explanation: "controlled extraction concern", model: "simulated", promptVersion: REVIEW_JUDGE_PROMPT_VERSION }
      : approval.judge(packet, options),
  });
  expect((await staff("/matching", { on: true })).status).toBe(200);
  const unverifiedManagerPhone = "+12125550232", unverifiedCandidatePhone = "+12125550233";
  const managerPhone = "+12125550234", candidatePhone = "+12125550235", flaggedPhone = "+12125550236";
  const searchSaved = ["I saved your Peon job search. I'll ask you before any introduction."];
  const unverifiedManager = (await join(unverifiedManagerPhone, "My name is Remy. I am 40 years old.")).id!;
  await postOnLine(unverifiedManagerPhone, "software engineer");
  const unverifiedCandidate = (await join(unverifiedCandidatePhone, "My name is Sal. I am 31 years old.")).id!;
  expect(await saveSearch(unverifiedCandidatePhone, "software engineer")).toEqual(searchSaved);
  await matchingDay([unverifiedManagerPhone, unverifiedCandidatePhone]);
  expect(await db`select opportunity_id from network.participations where app_id = 'peon' and member_id in (${unverifiedManager}, ${unverifiedCandidate})`).toEqual([]);
  expect(await db`select opportunity_id from network.review_judgments where app_id = 'peon'`).toEqual([]);

  const manager = (await join(managerPhone, "My name is Emil. I am 40 years old.")).id!;
  await verify(manager, "Acme");
  const response = await staff("/postings", {
    managerId: manager, title: "data analyst", seniority: 2, openings: 3, payMin: 90, payMax: 125, mode: "remote",
    must: [{ skill: "sql", level: 2 }],
  });
  expect(response.status).toBe(200);
  const posted: { posting?: { id?: unknown } } = await response.json();
  expect(posted).toMatchObject({ ok: true, posting: { managerId: manager, status: "active", openings: 3 } });
  const posting = posted.posting?.id;
  if (typeof posting !== "string" || !posting) throw new Error("The staff posting response must contain an ID");
  const seat = `job:${posting}`;
  async function seatOpenings() {
    const snap = await loadSnapshot(db, clock.now(), { app: "peon", city: "nyc" });
    return snap.facets.find(facet => facet.id === `${seat}:openings`)?.tags;
  }
  expect(await seatOpenings()).toEqual(["peon:openings:3"]);
  const candidate = (await join(candidatePhone, "My name is Rae. I am 31 years old.")).id!;
  const flagged = (await join(flaggedPhone, "My name is Tali. I am 33 years old.")).id!;
  for (const phone of [candidatePhone, flaggedPhone]) expect(await saveSearch(phone, "data analyst")).toEqual(searchSaved);
  await matchingDay([managerPhone, candidatePhone, flaggedPhone], false);

  const queued = (await runtime().pg.load())?.opps.filter(opp => opp.seat?.id === seat) ?? [];
  expect(queued).toHaveLength(2);
  const first = queued.find(opp => opp.participants.includes(candidate));
  const second = queued.find(opp => opp.participants.includes(flagged));
  if (!first || !second) throw new Error("Both fitting candidates must be in review for the posting");
  expect(queued.map(opp => opp.stage)).toEqual(["review", "review"]);
  await runtime().deliver();
  expect(await messagesOf(first.id)).toEqual([]);
  expect(await messagesOf(second.id)).toEqual([]);
  heldOpportunity = second.id;

  await service.reviewJudgeTick();
  const judgment = (id: string) => db`select verdict, reason, reviewer, rubric, packet->>'lane' as lane
    from network.review_judgments where app_id = 'peon' and opportunity_id = ${id}`;
  expect(await judgment(first.id)).toEqual([{ verdict: "approve", reason: "none", reviewer: approval.reviewer, rubric: "adult", lane: "Hire" }]);
  expect(await judgment(second.id)).toEqual([{ verdict: "flag", reason: "vampire_extraction", reviewer: approval.reviewer, rubric: "adult", lane: "Hire" }]);
  expect(pairOf(await reviewItems(), flagged, manager)?.oppId).toBe(second.id);
  await runtime().deliver();
  const firstProbe = await messagesOf(first.id);
  expect(firstProbe).toEqual([expect.objectContaining({ to: candidate, type: "probe", status: "sent" })]);
  expect(firstProbe[0]!.body).toMatch(/data analyst, \$90k-\$125k.*, remote/);
  expect(firstProbe[0]!.body).not.toMatch(/Emil|Acme|2125550234/);
  expect(await messagesOf(second.id)).toEqual([]);

  await turn(candidatePhone, "Yes");
  await runtime().deliver();
  const managerProbe = (await messagesOf(first.id)).find(message => message.to === manager);
  expect(managerProbe).toMatchObject({ type: "probe", status: "sent" });
  expect(managerProbe!.body).toMatch(/sql yes/i);
  expect(managerProbe!.body).not.toMatch(/Rae|2125550235/);

  expect((await turn(managerPhone, "Yes")).body.replies[0]).toContain("Rae");
  await runtime().deliver();
  expect((await messagesOf(first.id)).filter(message => message.type === "proposal")).toEqual(expect.arrayContaining([
    expect.objectContaining({ to: candidate, body: expect.stringContaining("Emil"), status: "sent" }),
    expect.objectContaining({ to: manager, body: expect.stringContaining("Rae") }),
  ]));
  expect(await stateOf(first.id)).toBe("SCHEDULED");

  const closed = await staff(`/postings/${encodeURIComponent(posting)}/close`, { reason: "closed" });
  expect(closed.status).toBe(200);
  expect(await closed.json()).toMatchObject({ ok: true, posting: { id: posting, status: "closed" } });
  expect(await seatOpenings()).toEqual(["peon:openings:0"]);
  expect(await stateOf(first.id)).toBe("SCHEDULED");
  expect(await stateOf(second.id)).toBe("SKIPPED");
  expect(pairOf(await reviewItems(), flagged, manager)).toBeUndefined();
  await runtime().deliver();
  expect(await messagesOf(second.id)).toEqual([]);
  expect(await db`select ok, detail->>'phase' as phase from network.staff_audit
    where app_id = 'peon' and action = 'close_posting' and target_id = ${manager} and detail->>'postingId' = ${posting} order by id`)
    .toEqual([{ ok: true, phase: "requested" }, { ok: true, phase: "result" }]);
}, 300_000);
