import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOUR, MINUTE, SimClock, type Facet, type Intent, type Member } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { careerSeats as businessSeats, gigSeatIdOf, seatIdOf } from "../../engine/src/packs/career/seats.ts";
import { SAFETY } from "../../engine/src/packs/career/schema.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter, DryRunAdapter, type Delivery, type Outbound } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { hireSeatCurrent, readHireEvidence } from "../src/career-hire-dispatch.ts";
import { START } from "./mini.ts";

describe.skipIf(!pgAvailable)("peon hire dispatch hardening (Postgres)", () => {
  const secret = "peon-hire-dispatch-hardening-fixture-secret";
  const clock = new SimClock(Date.UTC(2026, 10, 12, 17));
  let url = "";
  let db: SQL;
  let service: NetworkService | undefined;
  let turnSeq = 0;
  let holdQueue = false;

  class HoldingCarrier extends BlooioAdapter {
    override async deliver(messages: Outbound[]): Promise<Delivery[]> {
      return holdQueue ? [] : super.deliver(messages);
    }
  }

  async function turn(from: string, text: string) {
    const messageId = `hire-hardening-${++turnSeq}`;
    const payload: TurnRequest = { messageId, from, text, receivedAt: clock.now(), channel: "blooio", to: null, transport: "sms" };
    const body = JSON.stringify(payload);
    const res = await service!.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        ...await svcSign(secret, { method: "POST", path: TURN_PATH, id: messageId, body, nowS: Math.floor(clock.now() / 1000) }),
      },
    }));
    const out = { status: res.status, body: await res.json() as { replies?: string[] } };
    clock.advance(MINUTE);
    return out;
  }

  const staff = (path: string, body?: object, token = "adm-tok") =>
    service!.fetch(new Request(`http://127.0.0.1/apps/career${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));

  async function join(phone: string, line: string) {
    await turn(phone, `join career\n${line}`);
    return (await service!.memberApps(phone))[0]?.memberId as string;
  }

  async function postOnLine(phone: string, role: string) {
    const readBack = await turn(phone, `We're hiring a ${role}, level 2, 2 openings, $95k-$130k, remote. Must have SQL level 2`);
    expect(readBack.body.replies?.[0]).toMatch(/^Here's your job post:/);
    const saved = await turn(phone, "yes");
    expect(saved.body.replies?.[0]).toMatch(new RegExp(`^Posted: ${role}\\.`));
  }

  async function saveSearch(phone: string, role: string) {
    const draft = await turn(phone, `PEON JOB SEARCH ${role}; level 2; minimum $85,000; mode remote; skills sql=4`);
    const proof = /CONFIRM PEON JOB SEARCH search_[a-p]{16}/.exec(draft.body.replies?.[0] ?? "")?.[0];
    expect(proof).toBeTruthy();
    const confirmed = await turn(phone, proof!);
    expect(confirmed.body.replies).toEqual(["I saved your Peon job search. I'll ask you before any introduction."]);
  }

  type ReviewItem = { oppId: string; revision: number; proposal: { participants: string[] } };

  async function matchingDay(phones: readonly string[]): Promise<ReviewItem[]> {
    const rt = service!.runtimeFor("career")!;
    const queue = (rt.adapter as BlooioAdapter).queue;
    for (const phone of phones) await queue.inbound(phone);
    const day = Math.floor((clock.now() + 24 * HOUR) / (24 * HOUR)) * 24 * HOUR + 19 * HOUR;
    clock.advance((day >= clock.now() + 24 * HOUR ? day : day + 24 * HOUR) - clock.now());
    await rt.tick();
    for (let run = 0; run < 3; run++) await service!.reviewJudgeTick();
    return ((await (await staff("/review")).json()) as { items: ReviewItem[] }).items;
  }

  beforeAll(async () => {
    url = await migratedDb("peon_hire_dispatch_hardening");
    db = new SQL({ url, max: 2 });
    service = new NetworkService({
      url,
      clock,
      instance: "peon-hire-dispatch-hardening",
      log: () => {},
      photoStorage: null,
      notify: false,
      tokens: "admin:adm-tok,safety:saf-tok",
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
      reviewJudge: holdEveryItem.judge,
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "career:nyc" }],
      adapter: (_net, rt) => rt.app.id === "career"
        ? new HoldingCarrier({
          from: "+12125550100",
          clock,
          app: "career",
          log: () => {},
          provider: { kind: "sim", send: async req => ({ providerMessageId: req.idempotencyKey, status: "sent" }) },
        })
        : new DryRunAdapter(() => {}),
    });
    await service.start();
    expect((await staff("/matching", { on: true })).status).toBe(200);
  }, 120_000);

  afterAll(async () => {
    await service?.close().catch(() => {});
    if (db) await db.close();
    if (url) await dropDb(url);
  });

  test("delivers approved job probes when persisted posting rows rely on default single-opening projection", async () => {
    holdQueue = false;
    const employerPhone = "+12125550161";
    const candidatePhone = "+12125550162";
    const employer = await join(employerPhone, "My name is Alex. I am 35 years old.");
    await postOnLine(employerPhone, "data analyst");
    expect(await (await staff(`/employers/${employer}/verify`, { company: "Northstar", note: "Verified." })).json()).toEqual({ ok: true });
    const candidate = await join(candidatePhone, "My name is Jordan. I am 30 years old.");
    await saveSearch(candidatePhone, "data analyst");

    await db`delete from network.facets where app_id = 'career' and member_id = ${employer}
      and exists (select 1 from unnest(tags) t where t like 'career:openings:%')`;
    const rt = service!.runtimeFor("career")!;

    const items = await matchingDay([employerPhone, candidatePhone]);
    const item = items.find(i => i.proposal.participants.includes(employer) && i.proposal.participants.includes(candidate));
    expect(item).toBeDefined();

    const approved = await (await staff(`/review/${encodeURIComponent(item!.oppId)}`, { decision: "approve", revision: item!.revision })).json();
    expect(approved).toEqual({ ok: true });
    await rt.deliver();

    const rows = await db<{ to: string; type: string; status: string }[]>`
      select m.member_id as "to", m.type, o.status
      from network.messages m
      left join platform.outbound o on o.app_id = m.app_id and o.id = m.id
      where m.app_id = 'career' and m.opportunity_id = ${item!.oppId}
      order by m.ts, m.id`;
    expect(rows).toEqual([expect.objectContaining({ to: candidate, type: "probe", status: "sent" })]);
  }, 120_000);

  test("blocks queued careerHireAdmission when candidate acquires identity-mismatch or scam safety cues or edits search objective", async () => {
    holdQueue = true;
    const employerPhone = "+12125550163";
    const candidatePhone = "+12125550164";
    const employer = await join(employerPhone, "My name is Morgan. I am 38 years old.");
    await postOnLine(employerPhone, "software engineer");
    expect(await (await staff(`/employers/${employer}/verify`, { company: "Helios", note: "Verified." })).json()).toEqual({ ok: true });
    const candidate = await join(candidatePhone, "My name is Casey. I am 31 years old.");
    await saveSearch(candidatePhone, "software engineer");

    const items = await matchingDay([employerPhone, candidatePhone]);
    const item = items.find(i => i.proposal.participants.includes(employer) && i.proposal.participants.includes(candidate));
    expect(item).toBeDefined();

    const approved = await (await staff(`/review/${encodeURIComponent(item!.oppId)}`, { decision: "approve", revision: item!.revision })).json();
    expect(approved).toEqual({ ok: true });

    const [probe] = await db<{ id: string; body: string }[]>`
      select id, body from network.messages
      where app_id = 'career' and opportunity_id = ${item!.oppId} and member_id = ${candidate} and type = 'probe'`;
    expect(probe).toBeDefined();

    const rt = service!.runtimeFor("career")!;
    const checkAdmission = () => rt.careerHireAdmission(db, {
      id: probe!.id,
      app: "career",
      memberId: candidate,
      oppId: item!.oppId,
      text: probe!.body,
    });

    expect(await checkAdmission()).toEqual({ ok: true });

    const safetyFacetId = `${candidate}:safety-cue`;
    await db`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
      values ('career', ${safetyFacetId}, ${candidate}, 'fact', 'Identity mismatch cue', ${db.array([SAFETY.fakeCandidate], "TEXT")}, 'agent_private', 'inferred', 'staff', 1, 'confirmed', ${new Date(clock.now())})`;
    expect(await checkAdmission()).toEqual({ ok: false, reason: "career_search_changed" });

    await db`update network.facets set tags = ${db.array([SAFETY.scam], "TEXT")} where app_id = 'career' and id = ${safetyFacetId}`;
    expect(await checkAdmission()).toEqual({ ok: false, reason: "career_search_changed" });

    await db`delete from network.facets where app_id = 'career' and id = ${safetyFacetId}`;
    expect(await checkAdmission()).toEqual({ ok: true });

    await db`update network.intents set objective = 'Find work as a principal systems architect'
      where app_id = 'career' and member_id = ${candidate} and details = 'career:search' and status = 'active'`;
    expect(await checkAdmission()).toEqual({ ok: false, reason: "career_search_changed" });
    holdQueue = false;
  }, 120_000);
});

describe("peon hire dispatch hardening (pure)", () => {
  test("projects identical openings digests across businessSeats snapshots and persisted rows for job and gig postings", () => {
    const now = START;
    const prefs = {
      categoriesOptIn: ["professional" as const],
      quietHours: [22, 8] as [number, number],
      romanceOptIn: false,
      formats: ["one_to_one" as const],
      maxTravelMinutes: 30,
      onlyWhenAsked: false,
    };
    const members: Member[] = [
      { id: "mgr", name: "Mgr", homeCity: "nyc", state: "normal", age: 34, joinedAt: now - HOUR, unansweredProactive: 0, prefs },
      { id: "cand", name: "Cand", homeCity: "nyc", state: "normal", age: 29, joinedAt: now - HOUR, unansweredProactive: 0, prefs },
    ];
    const intents: Intent[] = [
      { id: "job-default", app: "career", memberId: "mgr", objective: "Hire: Analyst", category: "professional", details: "career:job", horizonDays: 30, status: "active", createdAt: now - HOUR },
      { id: "job-multi", app: "career", memberId: "mgr", objective: "Hire: Engineer", category: "professional", details: "career:job", horizonDays: 30, status: "active", createdAt: now - HOUR },
      { id: "gig-default", app: "career", memberId: "mgr", objective: "Gig: Photographer", category: "professional", details: "career:gig", horizonDays: 14, status: "active", createdAt: now - HOUR },
      { id: "search-job", app: "career", memberId: "cand", objective: "Find Analyst", category: "professional", details: "career:search", horizonDays: 30, status: "active", createdAt: now - HOUR },
      { id: "search-gig", app: "career", memberId: "cand", objective: "Find Gig", category: "professional", details: "career:gig_search", horizonDays: 30, status: "active", createdAt: now - HOUR },
    ];
    const facets: Facet[] = [
      { id: "co", app: "career", memberId: "mgr", kind: "fact", value: "Acme", tags: ["career:company:acme", "career:verified", "career:gig_established_trust"], scope: "matchable", provenance: "vouched", confidence: 1 },
      { id: "jf-default", app: "career", memberId: "mgr", kind: "goal", value: "Analyst", tags: ["career:posting:job-default", "career:family:data_analyst", "career:pay:100-130", "career:mode:remote"], scope: "matchable", provenance: "said", confidence: 1 },
      { id: "jf-multi-1", app: "career", memberId: "mgr", kind: "goal", value: "Engineer", tags: ["career:posting:job-multi", "career:family:software_engineer", "career:pay:140-180", "career:mode:remote", "career:openings:1"], scope: "matchable", provenance: "said", confidence: 1 },
      { id: "jf-multi-2", app: "career", memberId: "mgr", kind: "fact", value: "Headcount", tags: ["career:posting:job-multi", "career:openings:4"], scope: "matchable", provenance: "said", confidence: 1 },
      { id: "gf-default", app: "career", memberId: "mgr", kind: "goal", value: "Photo", tags: ["career:posting:gig-default", "career:gig_cat:photography", "career:gig_rate:hourly:6000-8000", "career:mode:onsite", "career:area:brooklyn"], scope: "matchable", provenance: "said", confidence: 1 },
      { id: "cf", app: "career", memberId: "cand", kind: "goal", value: "Cand", tags: ["career:entity:candidate", "career:entity:gig_worker", "career:family:data_analyst", "career:gig_cat:photography", "career:mode:remote"], scope: "matchable", provenance: "said", confidence: 1 },
    ];
    const rawSnap = { members, facets, intents, presence: [], edges: [] };
    const projectedSnap = businessSeats(rawSnap);

    for (const seat of [
      { id: seatIdOf("job-default"), manager: "mgr" },
      { id: seatIdOf("job-multi"), manager: "mgr" },
      { id: gigSeatIdOf("gig-default"), manager: "mgr" },
    ]) {
      const projectedEv = readHireEvidence(projectedSnap, seat, "cand", now, true);
      const rawEv = readHireEvidence(rawSnap, seat, "cand", now, false);
      expect(projectedEv.posting).toBeTruthy();
      expect(rawEv).toEqual(projectedEv);
      expect(hireSeatCurrent({ ...seat, evidence: { search: projectedEv.search, posting: projectedEv.posting } }, rawEv)).toBe(true);
    }
  });

  test("enforces exact boolean tag boundaries, job candidate safety cues, search objective binding, and fail-closed seat and clock guards", () => {
    const now = START;
    const gigSeat = gigSeatIdOf("gig-1");
    const gigRecords = {
      intents: [
        { id: "gig-1", app: "career" as const, memberId: "poster", objective: "Gig: Help", category: "professional" as const, details: "career:gig", horizonDays: 14, status: "active" as const, createdAt: now - HOUR },
        { id: "gsearch-1", app: "career" as const, memberId: "worker", objective: "Find Gig", category: "professional" as const, details: "career:gig_search", horizonDays: 14, status: "active" as const, createdAt: now - HOUR },
      ],
      facets: [
        { id: "gp", app: "career" as const, memberId: "poster", kind: "goal" as const, value: "Gig", tags: ["career:posting:gig-1", "career:gig_cat:general_task", "career:gig_rate:fixed:10000-15000", "business:gig_private_home_exempt", "career:openings:1"], scope: "matchable" as const, provenance: "said" as const, confidence: 1 },
        { id: "gw", app: "career" as const, memberId: "worker", kind: "goal" as const, value: "Worker", tags: ["career:entity:gig_worker", "career:gig_cat:general_task"], scope: "matchable" as const, provenance: "said" as const, confidence: 1 },
      ],
    };
    const cleanGigRecords = {
      ...gigRecords,
      facets: gigRecords.facets.map(f => f.id === "gp" ? { ...f, tags: ["career:posting:gig-1", "career:gig_cat:general_task", "career:gig_rate:fixed:10000-15000", "career:openings:1"] } : f),
    };
    const cleanGigEv = readHireEvidence(cleanGigRecords, { id: gigSeat, manager: "poster" }, "worker", now, false);
    const nonPrivateEv = readHireEvidence(gigRecords, { id: gigSeat, manager: "poster" }, "worker", now, false);
    expect(nonPrivateEv.verified).toBe(true);
    expect(nonPrivateEv.posting).toBe(cleanGigEv.posting);

    const exactPrivateRecords = {
      ...gigRecords,
      facets: gigRecords.facets.map(f => f.id === "gp" ? { ...f, tags: ["career:posting:gig-1", "career:gig_cat:general_task", "career:gig_rate:fixed:10000-15000", "business:gig_private_home", "career:openings:1"] } : f),
    };
    expect(readHireEvidence(exactPrivateRecords, { id: gigSeat, manager: "poster" }, "worker", now, false).verified).toBe(false);

    const jobSeat = seatIdOf("post-1");
    const jobRecords = {
      intents: [
        { id: "post-1", app: "career" as const, memberId: "mgr", objective: "Hire: Backend", category: "professional" as const, details: "career:job", horizonDays: 30, status: "active" as const, createdAt: now - HOUR },
        { id: "search-1", app: "career" as const, memberId: "cand", objective: "Find Backend", category: "professional" as const, details: "career:search", horizonDays: 30, status: "active" as const, createdAt: now - HOUR },
      ],
      facets: [
        { id: "co", app: "career" as const, memberId: "mgr", kind: "fact" as const, value: "Acme", tags: ["career:company:acme", "career:verified"], scope: "matchable" as const, provenance: "vouched" as const, confidence: 1 },
        { id: "jp", app: "career" as const, memberId: "mgr", kind: "goal" as const, value: "Backend", tags: ["career:posting:post-1", "career:family:backend", "career:pay:150-190", "career:openings:1"], scope: "matchable" as const, provenance: "said" as const, confidence: 1 },
        { id: "jc", app: "career" as const, memberId: "cand", kind: "goal" as const, value: "Cand", tags: ["career:entity:candidate", "career:family:backend"], scope: "matchable" as const, provenance: "said" as const, confidence: 1 },
      ],
    };
    const baseJobEv = readHireEvidence(jobRecords, { id: jobSeat, manager: "mgr" }, "cand", now, false);
    const boundJobSeat = { id: jobSeat, manager: "mgr", evidence: { search: baseJobEv.search, posting: baseJobEv.posting } };
    expect(hireSeatCurrent(boundJobSeat, baseJobEv)).toBe(true);

    for (const cue of [SAFETY.fakeCandidate, SAFETY.scam]) {
      const flagged = {
        ...jobRecords,
        facets: [
          ...jobRecords.facets,
          { id: "cue", app: "career" as const, memberId: "cand", kind: "fact" as const, value: "Safety", tags: [cue], scope: "agent_private" as const, provenance: "inferred" as const, confidence: 1 },
        ],
      };
      expect(readHireEvidence(flagged, { id: jobSeat, manager: "mgr" }, "cand", now, false).verified).toBe(false);
    }

    const editedObjective = {
      ...jobRecords,
      intents: jobRecords.intents.map(i => i.id === "search-1" ? { ...i, objective: "Find Principal Architect" } : i),
    };
    expect(hireSeatCurrent(boundJobSeat, readHireEvidence(editedObjective, { id: jobSeat, manager: "mgr" }, "cand", now, false))).toBe(false);

    expect(readHireEvidence(jobRecords, { id: "job:", manager: "mgr" }, "cand", now, false)).toEqual({ verified: false, companyAllowed: false });
    expect(readHireEvidence(gigRecords, { id: "gig:", manager: "poster" }, "worker", now, false)).toEqual({ verified: false, companyAllowed: false });
    expect(readHireEvidence(jobRecords, { id: jobSeat, manager: "mgr" }, jobSeat, now, false)).toEqual({ verified: false, companyAllowed: false });
    expect(readHireEvidence(jobRecords, { id: jobSeat, manager: "mgr" }, "cand", Number.NaN, false)).toEqual({ verified: false, companyAllowed: false });
  });
});
