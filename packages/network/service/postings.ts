// career job postings on Postgres (#9): the rows a posting leaves, and the staff API.
//
//   savePosting      a posting's intent and its tagged facets on the hiring manager (src/jobs.ts
//                    postingFacts), written in the unit's save transaction (runtime.ts writeUnit). The
//                    snapshot (snapshot.ts, engine careerSeats) makes each active posting a job seat. No new
//                    table: postings persist with the member's other rows (network.intents, network.facets),
//                    under the same row-level security, and go with the member on the forget path.
//   verifyEmployer   staff mark a manager as a verified employer (company id and `career:verified`): careerPack
//                    proposes no job of an unverified employer.
//   jobPostingRoutes the staff API (one handler, mounted by service.ts after staff authentication, under
//                    /apps/career/...):
//                      GET  /postings?managerId=<id>           the postings (one manager, or all)
//                      POST /postings                          create or update one ({managerId, title, payMin, payMax, ...})
//                      POST /postings/:id/close                close ({reason: "closed" | "filled"})
//                      POST /employers/:memberId/verify        {company, note}
//                    Every write goes through the Network (ConsentNetwork.applyPosting) in a unit of work, so
//                    the same checks run as for a text (an adult, active, opted-in career member) and a closed
//                    posting ends its open seat items at once. Each call writes network.staff_audit.
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { isCareerDomain, isCity, listCities, resolveCity, type Facet, type Intent, type MemberId } from "@thenetwork/core";
import { GIG_INTENT, careerCompanyKey, type CareerJobType, type GigCategory, type GigRateUnitSlug, type GigTurnaround } from "../../engine/src/packs/career/schema.ts";
import { gigFacts, gigFromFacts, gigProblem, type GigPosting } from "../src/gigs.ts";
import { postingFacts, postingFromFacts, postingProblem, type JobPosting } from "../src/jobs.ts";
import type { AuditEntry, StaffRole, StaffUser } from "@thenetwork/platform/staff-types";
import { readCappedText } from "@thenetwork/core/body";
import type { NetworkRuntime } from "./runtime.ts";

const ID = /^[A-Za-z0-9_.:-]{1,200}$/;

/** Upsert a posting's rows (inside an app-scoped transaction). The facets tagged with its id are replaced. */
export async function savePosting(tx: SQL, app: string, p: JobPosting): Promise<void> {
  const { intent, facets } = postingFacts(p);
  await tx`insert into network.intents (app_id, id, member_id, objective, category, details, horizon_days, status, created_at)
    values (${app}, ${intent.id}, ${intent.memberId}, ${intent.objective}, ${intent.category}, ${intent.details ?? null}, ${intent.horizonDays}, ${intent.status}, ${new Date(intent.createdAt)})
    on conflict (id) do update set objective = excluded.objective, details = excluded.details, status = excluded.status
    where network.intents.app_id = excluded.app_id and network.intents.member_id = excluded.member_id`;
  await tx`delete from network.facets where app_id = ${app} and member_id = ${p.managerId} and ${`career:posting:${p.id}`} = any(tags)`;
  for (const f of facets) {
    await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
      values (${app}, ${f.id}, ${f.memberId}, ${f.kind}, ${f.value}, ${tx.array(f.tags, "TEXT")}, ${f.scope}, ${f.provenance}, ${f.source ?? "chat"}, ${f.confidence}, 'confirmed', ${new Date(f.validFrom ?? p.updatedAt)})`;
  }
}

/** The postings stored for this app (one manager, or all), newest first. */
export async function loadPostings(tx: SQL, app: string, managerId?: MemberId): Promise<JobPosting[]> {
  const intents = managerId
    ? await tx`select * from network.intents where app_id = ${app} and member_id = ${managerId} and details like 'career:job%' order by created_at desc, id`
    : await tx`select * from network.intents where app_id = ${app} and details like 'career:job%' order by created_at desc, id`;
  if (!intents.length) return [];
  const facets = await tx`select * from network.facets where app_id = ${app} and exists (select 1 from unnest(tags) t where t like 'career:posting:%') order by id`;
  return (intents as any[]).map(r => {
    const intent: Intent = { id: r.id, memberId: r.member_id, objective: r.objective, category: r.category, details: r.details ?? undefined, horizonDays: r.horizon_days, status: r.status, createdAt: new Date(r.created_at).getTime() };
    const fs = (facets as any[]).filter(f => f.member_id === r.member_id).map((f): Facet => ({ id: f.id, memberId: f.member_id, kind: f.kind, value: f.value, tags: f.tags, scope: f.privacy_scope, provenance: f.provenance, confidence: f.confidence }));
    return postingFromFacts(intent, fs);
  });
}

export async function saveGigPosting(tx: SQL, app: string, g: GigPosting): Promise<void> {
  const { intent, facets } = gigFacts(g);
  await tx`insert into network.intents (app_id, id, member_id, objective, category, details, horizon_days, status, created_at)
    values (${app}, ${intent.id}, ${intent.memberId}, ${intent.objective}, ${intent.category}, ${intent.details ?? null}, ${intent.horizonDays}, ${intent.status}, ${new Date(intent.createdAt)})
    on conflict (id) do update set objective = excluded.objective, details = excluded.details, status = excluded.status
    where network.intents.app_id = excluded.app_id and network.intents.member_id = excluded.member_id`;
  await tx`delete from network.facets where app_id = ${app} and member_id = ${g.ownerId} and ${`career:posting:${g.id}`} = any(tags)`;
  for (const f of facets) {
    await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
      values (${app}, ${f.id}, ${f.memberId}, ${f.kind}, ${f.value}, ${tx.array(f.tags, "TEXT")}, ${f.scope}, ${f.provenance}, ${f.source ?? "chat"}, ${f.confidence}, 'confirmed', ${new Date(f.validFrom ?? g.updatedAt)})`;
  }
}

export async function loadGigPostings(tx: SQL, app: string, ownerId?: MemberId): Promise<GigPosting[]> {
  const intents = ownerId
    ? await tx`select * from network.intents where app_id = ${app} and member_id = ${ownerId} and details = ${GIG_INTENT} order by created_at desc, id`
    : await tx`select * from network.intents where app_id = ${app} and details = ${GIG_INTENT} order by created_at desc, id`;
  if (!intents.length) return [];
  const facets = await tx`select * from network.facets where app_id = ${app} and exists (select 1 from unnest(tags) t where t like 'career:posting:%') order by id`;
  return (intents as any[]).map(r => {
    const intent: Intent = { id: r.id, memberId: r.member_id, objective: r.objective, category: r.category, details: r.details ?? undefined, horizonDays: r.horizon_days, status: r.status, createdAt: new Date(r.created_at).getTime() };
    const fs = (facets as any[]).filter(f => f.member_id === r.member_id).map((f): Facet => ({ id: f.id, memberId: f.member_id, kind: f.kind, value: f.value, tags: f.tags, scope: f.privacy_scope, provenance: f.provenance, confidence: f.confidence }));
    return gigFromFacts(intent, fs);
  });
}

/**
 * Mark a hiring manager's company (an id like "acme") as verified: writes the company and `career:verified`
 * facts every job seat of theirs carries. Supports both manual staff verification and self-serve work-email OTP.
 */
export async function verifyEmployer(
  tx: SQL,
  app: string,
  memberId: MemberId,
  company: string,
  at: number,
  opts: { source?: "staff" | "work_email_otp"; domain?: string } = {},
): Promise<void> {
  const co = careerCompanyKey(company);
  const source = opts.source ?? "staff";
  const verifiedTags = opts.domain ? ["career:verified", `career:domain:${opts.domain}`] : ["career:verified"];
  await tx`delete from network.facets where app_id = ${app} and member_id = ${memberId} and id in (${`${memberId}-career-company`}, ${`${memberId}-career-verified`})`;
  await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from) values
    (${app}, ${`${memberId}-career-company`}, ${memberId}, 'fact', ${`Company: ${company.slice(0, 80)}`}, ${tx.array([`career:company:${co}`], "TEXT")}, 'shareable', 'vouched', ${source}, 1, 'confirmed', ${new Date(at)}),
    (${app}, ${`${memberId}-career-verified`}, ${memberId}, 'fact', 'Employer verified', ${tx.array(verifiedTags, "TEXT")}, 'matchable', 'vouched', ${source}, 1, 'confirmed', ${new Date(at)})`;
}

export interface EmployerEmailVerifyStartAnswer {
  ok: true;
  challengeId: string;
  company: string;
  domain: string;
  expiresAt: number;
}
export interface EmployerEmailVerifyConfirmAnswer {
  ok: true;
  company: string;
  domain: string;
  verifiedAt: number;
}

export interface PostingRouteDeps {
  rt: NetworkRuntime;
  /** The authenticated staff member (network.staff_audit actor). */
  user: Pick<StaffUser, "id" | "roles">;
  /** Refuse unless the staff member has one of these roles for this app (service.ts `need`, spec/staffPermissions.md). */
  need(roles: StaffRole[]): Response | undefined;
  /** network.staff_audit. */
  audit(e: AuditEntry): Promise<void>;
  now(): number;
  /** The service log (a failed "result" audit row is logged, as in service.ts staffAction). */
  log(message: string): void;
  startEmployerEmailVerify?: (
    memberId: MemberId,
    input: { company: string; email: string; companyDomain?: string },
  ) => Promise<EmployerEmailVerifyStartAnswer | { ok: false; error: string }>;
  confirmEmployerEmailVerify?: (
    memberId: MemberId,
    input: { email: string; code: string },
  ) => Promise<EmployerEmailVerifyConfirmAnswer | { ok: false; error: string }>;
}

const MAX_POSTING_BODY_BYTES = 256 * 1024;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
async function readJson(req: Request): Promise<Record<string, any> | undefined> {
  try {
    const raw = await readCappedText(req, MAX_POSTING_BODY_BYTES);
    if (raw === "too_large") return undefined;
    const b = JSON.parse(raw);
    return b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, any> : undefined;
  } catch { return undefined; }
}
const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : undefined);
const skills = (v: unknown): { skill: string; level: number }[] | undefined => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 12) return undefined;
  const out: { skill: string; level: number }[] = [];
  for (const x of v) {
    const skill = typeof x === "string" ? x : x?.skill, level = typeof x === "string" ? 2 : x?.level ?? 2;
    if (typeof skill !== "string" || !/^[a-z0-9_]{1,40}$/.test(skill) || !Number.isInteger(level)) return undefined;
    out.push({ skill, level });
  }
  return out;
};

/**
 * The staff API for career postings: a handler for the service's staff router (after its auth, with the
 * app's runtime). Undefined: not a postings path (the router goes on). Only the career network has postings.
 */
const areaId = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "_");

function cityOfArea(site: string, previousCity?: string) {
  const id = areaId(site);
  const owners = listCities().filter(c => c.neighborhoods.some(n => areaId(n.name) === id || (n.aliases ?? []).some(a => areaId(a) === id)));
  if (owners.length === 1) return owners[0]!.id;
  // An area name shared by several cities (e.g. Chinatown in LA and NYC) keeps the
  // stored city when that city's catalog contains it, instead of the default market.
  if (owners.length > 1 && previousCity && owners.some(c => c.id === previousCity)) return previousCity;
  return resolveCity(site) ?? resolveCity(site.replace(/[_-]+/g, " "));
}

export function jobPostingRoutes(deps: PostingRouteDeps): (req: Request, path: string) => Promise<Response | undefined> {
  const { rt } = deps;
  const audit = (action: string, ok: boolean, targetId?: string, detail?: Record<string, unknown>) =>
    deps.audit({ at: deps.now(), actor: deps.user.id, roles: deps.user.roles, action, mode: "real", ok, app: rt.app.id, ...(targetId ? { targetType: "member" as const, targetId } : {}), ...(detail ? { detail } : {}) });
  /** A staff write as service.ts staffAction does it: a "requested" row first (no row, no action), then the action, then a "result" row. */
  const audited = async (action: string, targetId: string, detail: Record<string, unknown>, act: () => Promise<{ ok: true } | { ok: false; reason: string }>) => {
    await audit(action, true, targetId, { ...detail, network: rt.id, phase: "requested" });
    const r = await act();
    await audit(action, r.ok, targetId, { ...detail, network: rt.id, phase: "result", ...(r.ok ? {} : { reason: r.reason }) })
      .catch(e => deps.log(`[audit] result row failed: ${(e as Error).message}`));
    return r;
  };
  return async (req, path) => {
    const close = path.match(/^\/postings\/([^/]+)\/close$/);
    const verify = path.match(/^\/employers\/([^/]+)\/verify$/);
    const verifyEmailStart = path.match(/^\/employers\/([^/]+)\/verify-email\/start$/);
    const verifyEmailConfirm = path.match(/^\/employers\/([^/]+)\/verify-email\/confirm$/);
    const closeGig = path.match(/^\/gigs\/([^/]+)\/close$/);
    if (path !== "/postings" && !close && !verify && !verifyEmailStart && !verifyEmailConfirm && path !== "/gigs" && !closeGig) return undefined;
    if (!isCareerDomain(rt.app.id)) return json({ ok: false, error: "not_found" }, 404);
    if (req.method === "GET" && path === "/postings") {
      const no = deps.need(["admin", "reviewer"]); if (no) return no;
      const managerId = new URL(req.url).searchParams.get("managerId") ?? undefined;
      if (managerId !== undefined && !ID.test(managerId)) return json({ ok: false, error: "invalid_id" }, 400);
      await audit("read_postings", true, managerId);
      return json({ ok: true, network: rt.id, postings: await rt.scoped(tx => loadPostings(tx, rt.app.id, managerId)) });
    }
    if (req.method === "GET" && path === "/gigs") {
      const no = deps.need(["admin", "reviewer"]); if (no) return no;
      const ownerId = new URL(req.url).searchParams.get("ownerId") ?? undefined;
      if (ownerId !== undefined && !ID.test(ownerId)) return json({ ok: false, error: "invalid_id" }, 400);
      await audit("read_gigs", true, ownerId);
      return json({ ok: true, network: rt.id, gigs: await rt.scoped(tx => loadGigPostings(tx, rt.app.id, ownerId)) });
    }
    if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    const no = deps.need(["admin"]); if (no) return no;
    const b = await readJson(req);
    if (!b) return json({ ok: false, error: "invalid_json" }, 400);
    if (path === "/gigs" || closeGig) {
      const now = deps.now();
      const storedGig = async (id: string) => (await rt.scoped(tx => loadGigPostings(tx, rt.app.id))).find(g => g.id === id);
      let gig: GigPosting;
      if (closeGig) {
        let id: string;
        try { id = decodeURIComponent(closeGig[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const reason = b.reason === "filled" ? "filled" : "closed";
        const prev = ID.test(id) ? await storedGig(id) : undefined;
        if (!prev) return json({ ok: false, error: "unknown_gig" }, 404);
        gig = { ...prev, status: "closed", closedReason: reason, updatedAt: now };
      } else {
        const ownerId = str(b.ownerId, 200);
        const id = b.id === undefined ? `gig-${crypto.randomUUID().slice(0, 12)}` : str(b.id, 80);
        const rawSkills = b.skills === undefined ? [] : Array.isArray(b.skills) && b.skills.every((x: unknown) => typeof x === "string") ? b.skills as string[] : undefined;
        if (!ownerId || !ID.test(ownerId) || !id || !rawSkills) return json({ ok: false, error: "invalid_gig" }, 400);
        const prev = await storedGig(id);
        if (prev && prev.ownerId !== ownerId) return json({ ok: false, reason: "not_owner" }, 409);
        if (prev && prev.status === "closed") return json({ ok: false, reason: "gig_closed" }, 409);
        const cityStr = str(b.city, 20)?.toLowerCase();
        const gigSite = str(b.area, 40), gigAreaCity = gigSite ? cityOfArea(gigSite, prev?.city) : undefined;
        const gigCity = cityStr && isCity(cityStr) ? cityStr
          : !gigSite ? prev?.city
          : gigAreaCity && isCity(gigAreaCity) ? gigAreaCity
          : areaId(gigSite) === prev?.area ? prev?.city : undefined;
        gig = {
          id,
          ownerId,
          title: str(b.title, 80) ?? prev?.title ?? "",
          category: (str(b.category, 32) ?? prev?.category ?? "general_task") as GigCategory,
          rateUnit: (str(b.rateUnit, 16) ?? prev?.rateUnit ?? "fixed") as GigRateUnitSlug,
          rateMinCents: b.rateMinCents ?? prev?.rateMinCents ?? 0,
          rateMaxCents: b.rateMaxCents ?? prev?.rateMaxCents ?? b.rateMinCents ?? 0,
          mode: b.mode ?? prev?.mode ?? "onsite",
          ...(str(b.area, 40) ?? prev?.area ? { area: (str(b.area, 40) ?? prev!.area)!.toLowerCase().replace(/[^a-z0-9]+/g, "_") } : {}),
          ...(gigCity ? { city: gigCity } : {}),
          skills: b.skills === undefined && prev ? prev.skills : rawSkills.map(s => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_")),
          slots: b.slots ?? prev?.slots ?? 1,
          ...(Number.isSafeInteger(b.windowStart) ? { windowStart: b.windowStart } : prev?.windowStart !== undefined ? { windowStart: prev.windowStart } : {}),
          ...(Number.isSafeInteger(b.windowEnd) ? { windowEnd: b.windowEnd } : prev?.windowEnd !== undefined ? { windowEnd: prev.windowEnd } : {}),
          ...(str(b.turnaround, 20) ? { turnaround: str(b.turnaround, 20) as GigTurnaround } : prev?.turnaround ? { turnaround: prev.turnaround } : {}),
          ...(typeof b.privateHome === "boolean" ? { privateHome: b.privateHome } : prev?.privateHome ? { privateHome: true } : {}),
          ...(str(b.credRequired, 40) ? { credRequired: str(b.credRequired, 40) } : prev?.credRequired ? { credRequired: prev.credRequired } : {}),
          status: "active",
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        };
        const bad = gigProblem(gig, now);
        if (bad) return json({ ok: false, error: bad }, 400);
      }
      const r = await audited(closeGig ? "close_gig" : "save_gig", gig.ownerId, { gigId: gig.id, status: gig.status },
        () => rt.unitOfWork(n => n.applyGigPosting(gig, deps.user.id)));
      return r.ok ? json({ ok: true, gig }) : json({ ok: false, reason: r.reason }, 409);
    }
    if (verify) {
      let memberId: string;
      try { memberId = decodeURIComponent(verify[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
      const company = str(b.company, 80), note = str(b.note, 2000);
      if (!ID.test(memberId) || !company || !note || note.length < 5) return json({ ok: false, error: "company_and_note_required" }, 400);
      const why = await rt.readState(n => n.managerProblem(memberId));
      if (why) { await audit("verify_employer", false, memberId, { reason: why }); return json({ ok: false, reason: why }, 409); }
      await audited("verify_employer", memberId, { company }, async () => {
        await rt.scoped(tx => verifyEmployer(tx, rt.app.id, memberId, company, deps.now()));
        return { ok: true as const };
      });
      return json({ ok: true });
    }
    if (verifyEmailStart) {
      if (!deps.startEmployerEmailVerify) return json({ ok: false, error: "not_found" }, 404);
      let memberId: string;
      try { memberId = decodeURIComponent(verifyEmailStart[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
      const company = str(b.company, 80), email = str(b.email, 254), companyDomain = str(b.companyDomain, 253);
      if (!ID.test(memberId) || !company || !email) return json({ ok: false, error: "company_and_email_required" }, 400);
      const r = await deps.startEmployerEmailVerify(memberId, { company, email, ...(companyDomain ? { companyDomain } : {}) });
      await audit("start_employer_email_verification", r.ok, memberId, { company, ...(r.ok ? { domain: r.domain } : { error: r.error }) });
      if (!r.ok) {
        const status = r.error === "rate_limited" ? 429
          : r.error === "email_transport_unavailable" || r.error === "email_send_failed" ? 503
          : r.error === "adults_only" || r.error === "opt_in" || r.error === "not_ready" ? 409
          : 400;
        return json({ ok: false, error: r.error }, status);
      }
      return json(r);
    }
    if (verifyEmailConfirm) {
      if (!deps.confirmEmployerEmailVerify) return json({ ok: false, error: "not_found" }, 404);
      let memberId: string;
      try { memberId = decodeURIComponent(verifyEmailConfirm[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
      const email = str(b.email, 254), code = str(b.code, 16);
      if (!ID.test(memberId) || !email || !code) return json({ ok: false, error: "email_and_code_required" }, 400);
      const r = await deps.confirmEmployerEmailVerify(memberId, { email, code });
      await audit("confirm_employer_email_verification", r.ok, memberId, r.ok ? { company: r.company, domain: r.domain } : { error: r.error });
      if (!r.ok) {
        const status = r.error === "too_many_attempts" ? 429
          : r.error === "adults_only" || r.error === "opt_in" || r.error === "not_ready" ? 409
          : 400;
        return json({ ok: false, error: r.error }, status);
      }
      return json(r);
    }
    let posting: JobPosting;
    const now = deps.now();
    const stored = async (id: string) => (await rt.scoped(tx => loadPostings(tx, rt.app.id))).find(p => p.id === id);
    if (close) {
      let id: string;
      try { id = decodeURIComponent(close[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
      const reason = b.reason === "filled" ? "filled" : "closed";
      const prev = ID.test(id) ? await stored(id) : undefined;
      if (!prev) return json({ ok: false, error: "unknown_posting" }, 404);
      posting = { ...prev, status: "closed", closedReason: reason, updatedAt: now };
    } else {
      const managerId = str(b.managerId, 200);
      const id = b.id === undefined ? `post-${crypto.randomUUID().slice(0, 12)}` : str(b.id, 80);
      const must = skills(b.must), nice = skills(b.nice);
      if (!managerId || !ID.test(managerId) || !id || !must || !nice) return json({ ok: false, error: "invalid_posting" }, 400);
      const prev = await stored(id);
      if (prev && prev.managerId !== managerId) return json({ ok: false, reason: "not_owner" }, 409);
      const site = str(b.area, 40), siteId = site ? areaId(site) : undefined, areaCity = site ? cityOfArea(site, prev?.city) : undefined;
      const city = !site ? prev?.city : areaCity && isCity(areaCity) ? areaCity : siteId === prev?.area ? prev?.city : undefined;
      const jobType = str(b.jobType, 32) ?? prev?.jobType;
      const timezone = str(b.timezone, 40) ?? prev?.timezone;
      posting = {
        id, managerId, title: str(b.title, 80) ?? prev?.title ?? "", family: str(b.family, 48)?.toLowerCase().replace(/[^a-z0-9]+/g, "_") ?? prev?.family ?? (str(b.title, 80) ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_"),
        ...(Number.isInteger(b.seniority) ? { seniority: b.seniority } : prev?.seniority ? { seniority: prev.seniority } : {}),
        ...(jobType ? { jobType: jobType as CareerJobType } : {}),
        ...(timezone ? { timezone } : {}),
        openings: b.openings ?? prev?.openings ?? 1, payMin: b.payMin ?? prev?.payMin, payMax: b.payMax ?? prev?.payMax,
        mode: b.mode ?? prev?.mode ?? "onsite", ...(str(b.area, 40) ?? prev?.area ? { area: (str(b.area, 40) ?? prev!.area)!.toLowerCase().replace(/[^a-z0-9]+/g, "_") } : {}),
        ...(city ? { city } : {}),
        must: b.must === undefined && prev ? prev.must : must, nice: b.nice === undefined && prev ? prev.nice : nice.map(x => x.skill),
        ...(typeof b.sponsors === "boolean" ? { sponsors: b.sponsors } : prev?.sponsors !== undefined ? { sponsors: prev.sponsors } : {}),
        status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
      };
      const bad = postingProblem(posting);
      if (bad) return json({ ok: false, error: bad }, 400);
    }
    const r = await audited(close ? "close_posting" : "save_posting", posting.managerId, { postingId: posting.id, status: posting.status },
      () => rt.unitOfWork(n => n.applyPosting(posting, deps.user.id)));
    return r.ok ? json({ ok: true, posting }) : json({ ok: false, reason: r.reason }, 409);
  };
}
