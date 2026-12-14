import { readCapped } from "../../../../packages/platform/src/body.ts";
import { gatheringFromService, type GatheringRequest, type GatheringResponse } from "../gatherings.ts";
import { reviewRevisionCurrent } from "../../../../packages/core/src/generated/reviewDeadline.ts";
import { friendPlanHasWindow, friendPlanReviewedWindowsValid } from "../../../../packages/core/src/generated/friendsPlanTimeChoice.ts";
import { scrubText } from "../scrub.ts";
import { sniffType, PHOTO_MAX_BYTES } from "../../../../packages/platform/src/photos.ts";
import type { BiasReportView, ControlCommand, ControlResult, HealthAlert, HeldQueue, HeldText, MemberPhoto, ReportKind, ReviewProbeText, SafetyAction, SafetyReport, StaffPlanPreview, StaffProbePreview } from "../types.ts";
import { REVIEW_BLOCK_ERRORS, SAFETY_ERRORS } from "./source.ts";

export class PreviewUnavailableError extends Error {
  constructor(readonly kind: "plan" | "probe") { super(`${kind} preview unavailable`); this.name = "PreviewUnavailableError"; }
}

export class ServiceUnreachableError extends Error {
  constructor(readonly cause: unknown) { super(`the Network service did not answer: ${cause instanceof Error ? cause.message : String(cause)}`); this.name = "ServiceUnreachableError"; }
}

function reviewedPlanOptions(value: unknown, primary: { start: number; end: number }, probeDeadline: number): StaffPlanPreview["options"] {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 3) throw new PreviewUnavailableError("plan");
  const options: NonNullable<StaffPlanPreview["options"]> = [];
  for (const slot of value) {
    if (!slot || !Number.isSafeInteger(slot.start) || !Number.isSafeInteger(slot.end) || slot.start <= 0) throw new PreviewUnavailableError("plan");
    options.push({ start: slot.start, end: slot.end });
  }
  if (!friendPlanReviewedWindowsValid(options) || !friendPlanHasWindow(options, primary.start, primary.end)
      || probeDeadline >= options[0]!.start) throw new PreviewUnavailableError("plan");
  return options;
}

const PROBE_PREVIEW_MAX = 50;
const PROBE_TEXT_MAX = 1600;
const memberIdField = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200;
const probeCopyField = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= PROBE_TEXT_MAX;
const unavailable = (): never => { throw new PreviewUnavailableError("probe"); };
const optionalCopy = (value: unknown): string | undefined => (value === undefined ? undefined : probeCopyField(value) ? scrubText(value, false) : unavailable());

function probeTextOf(value: unknown): ReviewProbeText {
  const p = (value !== null && typeof value === "object" ? value : unavailable()) as Record<string, unknown>;
  const reveal = (p.reveal !== null && typeof p.reveal === "object" ? p.reveal : unavailable()) as Record<string, unknown>;
  const memberId = memberIdField(p.memberId) ? p.memberId : unavailable();
  const text = p.text === null ? null : probeCopyField(p.text) ? scrubText(p.text, false) : unavailable();
  const revealText = probeCopyField(reveal.text) ? scrubText(reveal.text, false) : unavailable();
  const fallback = optionalCopy(p.fallback), revealFallback = optionalCopy(reveal.fallback);
  return { memberId, text, ...(fallback !== undefined ? { fallback } : {}), reveal: { text: revealText, ...(revealFallback !== undefined ? { fallback: revealFallback } : {}) } };
}

function replacementOf(value: unknown): StaffProbePreview["replacements"][number] {
  const r = (value !== null && typeof value === "object" ? value : unavailable()) as Record<string, unknown>;
  const alternate = memberIdField(r.alternate) ? r.alternate : unavailable();
  const replaces = memberIdField(r.replaces) ? r.replaces : unavailable();
  const probes = Array.isArray(r.probes) && r.probes.length <= PROBE_PREVIEW_MAX ? r.probes : unavailable();
  return { alternate, replaces, probes: probes.map(probeTextOf) };
}

export const SERVICE_TIMEOUT = "service_timeout";
const SERVICE_TIMEOUT_TEXT = "the Network service did not answer in time: the action may have run, so read the state again before you repeat it";

export function isTimeout(e: unknown): boolean {
  let current: unknown = e;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const { name, code, cause } = current as { name?: unknown; code?: unknown; cause?: unknown };
    if (name === "TimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") return true;
    if (cause === current) return false;
    current = cause;
  }
  return false;
}

export function serviceTimeout(): ControlResult {
  return { ok: false, code: SERVICE_TIMEOUT, error: SERVICE_TIMEOUT_TEXT };
}

export interface ServiceConfig {
  url: string;
  token: string;
  app?: string;
  timeoutMs?: number;
}

export interface ServiceHealth {
  channel: string; matchingAllowed: boolean;
  lastTick: { stored: number | null; savedAt: number | null };
  lockHolder: { application: string } | null;
  backlog: { outboundWaiting: number };
  refusals: { channel: Record<string, number> };
}

const record = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const timeOrNull = (v: unknown): number | null | undefined => (v === null ? null : Number.isSafeInteger(v) ? v as number : undefined);

export function parseServiceHealth(json: unknown): ServiceHealth | undefined {
  const h = record(json), tick = record(h?.lastTick), backlog = record(h?.backlog), channelRefusals = record(record(h?.refusals)?.channel);
  const lock = h?.lockHolder === null ? null : record(h?.lockHolder);
  if (!h || typeof h.channel !== "string" || typeof h.matchingAllowed !== "boolean" || !tick || !backlog || !channelRefusals) return;
  const stored = timeOrNull(tick.stored), savedAt = timeOrNull(tick.savedAt);
  if (stored === undefined || savedAt === undefined || !Number.isSafeInteger(backlog.outboundWaiting)) return;
  if (lock !== null && typeof lock?.application !== "string") return;
  const channel: Record<string, number> = {};
  for (const [status, n] of Object.entries(channelRefusals)) {
    if (!Number.isSafeInteger(n)) return;
    channel[status] = n as number;
  }
  return { channel: h.channel, matchingAllowed: h.matchingAllowed, lastTick: { stored, savedAt },
    lockHolder: lock === null ? null : { application: lock.application as string }, backlog: { outboundWaiting: backlog.outboundWaiting as number }, refusals: { channel } };
}

export const SERVICE_TICK_WARN = 5 * 60_000, SERVICE_TICK_BAD = 15 * 60_000;

export function serviceFromEnv(env: Record<string, string | undefined> = process.env): ServiceConfig | undefined {
  const url = env.NETWORK_SERVICE_URL?.trim(), token = env.NETWORK_SERVICE_TOKEN?.trim();
  return url && token ? { url, token } : undefined;
}

export const STAFF_HEADER = "x-network-staff-id";
export const APP_HEADER = "x-network-app";
export const REASON_HEADER = "x-network-reason";
const REPORT_KINDS = new Set<ReportKind>(["harassment", "lying", "no_show", "unsafe", "scam", "minor", "older_than_stated", "self_promotion", "other"]);
export type ServiceReport = Pick<SafetyReport, "id" | "kind" | "reporterId" | "subjectId" | "opportunityId" | "at" | "status"> & { priorReports?: number };

export class ServiceClient {
  readonly url: string;
  constructor(private c: ServiceConfig) { this.url = c.url.replace(/\/+$/, ""); }

  private async call(method: "GET" | "POST", path: string, staff?: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; json: Record<string, any> }> {
    const r = await fetch(this.url + path + (this.c.app ? `${path.includes("?") ? "&" : "?"}app=${encodeURIComponent(this.c.app)}` : ""), {
      method, redirect: "error", signal: AbortSignal.timeout(this.c.timeoutMs ?? 15_000),
      headers: {
        authorization: `Bearer ${this.c.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(staff ? { [STAFF_HEADER]: staff } : {}), ...(this.c.app ? { [APP_HEADER]: this.c.app } : {}), ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }).catch((e: unknown) => { throw isTimeout(e) ? e : new ServiceUnreachableError(e); });
    return { status: r.status, json: await r.json().catch(() => ({})) as Record<string, any> };
  }

  private async act(path: string, staff: string, body: unknown, errors: Record<string, string>): Promise<ControlResult> {
    let res: { status: number; json: Record<string, any> };
    try { res = await this.call("POST", path, staff, body); } catch (e) {
      if (isTimeout(e)) return serviceTimeout();
      return { ok: false, code: "service_unavailable", error: (e as Error).message };
    }
    const { status, json } = res;
    if (status === 200 && json.ok) return json.reach === "app" || json.reach === "all" ? { ok: true, reach: json.reach } : { ok: true };
    if (status === 409) { const why = String(json.reason ?? "refused"); return { ok: false, code: why, error: errors[why] ?? `refused: ${why.replace(/_/g, " ")}` }; }
    if (status === 401 || status === 403) return { ok: false, code: "service_auth", error: `the Network service refused the console's token (${json.error ?? status})` };
    if (status === 404 && !json.reason) return { ok: false, code: "service_missing", error: `the Network service has no ${path} yet` };
    return { ok: false, code: "service_error", error: `the Network service answered ${status}${json.error ? `: ${json.error}` : ""}` };
  }

  review(staff: string, cmd: Extract<ControlCommand, { type: "review" }>): Promise<ControlResult> {
    const { decision, reason, note, explanations, objective, swapOut, revision } = cmd;
    const secondsSpent = cmd.secondsSpent === undefined ? undefined : Math.min(1800, Math.max(0, Number(cmd.secondsSpent) || 0));
    return this.act(`/review/${encodeURIComponent(cmd.oppId)}`, staff, { decision, reason, note, secondsSpent, explanations, objective, swapOut, revision }, REVIEW_BLOCK_ERRORS);
  }

  async reviewPlanPreview(staff: string, id: string, revision: number): Promise<StaffPlanPreview | undefined> {
    const { status, json } = await this.call("GET", `/review/${encodeURIComponent(id)}/plan?revision=${revision}`, staff);
    if (status === 404 && json.error === "preview_unavailable") return;
    const p = json.preview;
    const textField = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 500;
    if (status !== 200 || !json.ok || !p || !p.place
        || ![p.deadline, p.start, p.end, p.probeDeadline, p.quorum, p.maxSeats].every(Number.isSafeInteger)
        || p.end <= p.start || p.quorum < 1 || p.maxSeats < p.quorum
        || p.app !== (this.c.app ?? "ntwrk") || p.opportunityId !== id || !reviewRevisionCurrent(revision, p.revision)
        || !textField(p.activity) || !textField(p.place.name) || (p.place.area !== undefined && !textField(p.place.area))
        || !Array.isArray(p.alternates) || !p.alternates.every(textField)) throw new PreviewUnavailableError("plan");
    const options = reviewedPlanOptions(p.options, p, p.probeDeadline);
    return { app: p.app, opportunityId: p.opportunityId, revision: p.revision, deadline: p.deadline,
      activity: scrubText(p.activity, false), place: { name: scrubText(p.place.name, false), ...(p.place.area ? { area: scrubText(p.place.area, false) } : {}) },
      start: p.start, end: p.end, probeDeadline: p.probeDeadline, quorum: p.quorum, maxSeats: p.maxSeats,
      ...(options ? { options } : {}), alternates: p.alternates };
  }

  async reviewProbePreview(staff: string, id: string, revision: number): Promise<StaffProbePreview | undefined> {
    const { status, json } = await this.call("GET", `/review/${encodeURIComponent(id)}/probes?revision=${revision}`, staff);
    if (status === 404 && json.error === "preview_unavailable") return;
    const p = json.preview;
    if (status !== 200 || !json.ok || !p || p.app !== (this.c.app ?? "ntwrk") || p.opportunityId !== id || !reviewRevisionCurrent(revision, p.revision)
        || !Number.isSafeInteger(p.deadline) || !Array.isArray(p.probes) || p.probes.length > PROBE_PREVIEW_MAX
        || !Array.isArray(p.replacements) || p.replacements.length > PROBE_PREVIEW_MAX) throw new PreviewUnavailableError("probe");
    return { app: p.app, opportunityId: p.opportunityId, revision: p.revision, deadline: p.deadline,
      probes: (p.probes as unknown[]).map(probeTextOf), replacements: (p.replacements as unknown[]).map(replacementOf) };
  }

  async monthlyGatherings(staff: string, request: GatheringRequest): Promise<{ status: number; body: GatheringResponse }> {
    const base = "/apps/ntwrk/gatherings";
    const path = request.action === "review" ? `${base}/${encodeURIComponent(request.id)}/review` : base;
    const unavailable = { status: 503, body: { ok: false as const, error: "gatherings_unavailable" } };
    try {
      const { status, json } = await (request.action === "list" ? this.call("GET", path, staff) : this.call("POST", path, staff, request.body));
      if (status === 403) return { status, body: { ok: false, error: "forbidden" } };
      if (status === 400 || status === 409 || (status === 404 && request.action === "review")) {
        const error = ["invalid_gathering", "month_unavailable", "gathering_not_reviewable", "not_found"].find(code => code === json.error) ?? "invalid_request";
        return { status, body: { ok: false, error } };
      }
      if (!json.ok) return unavailable;
      if (status === 200 && request.action === "list" && Array.isArray(json.gatherings) && json.gatherings.length <= 120) {
        const gatherings = (json.gatherings as unknown[]).map(gatheringFromService);
        if (gatherings.every(row => row !== undefined)) return { status, body: { ok: true, gatherings } };
      }
      if ((status === 200 || status === 201) && request.action !== "list") {
        const gathering = gatheringFromService(json.gathering);
        if (gathering) return { status, body: { ok: true, gathering } };
      }
    } catch { return unavailable; }
    return unavailable;
  }

  safety(staff: string, a: SafetyAction): Promise<ControlResult> {
    switch (a.action) {
      case "lift": return this.act("/safety/lift", staff, { memberId: a.memberId, note: a.note }, SAFETY_ERRORS);
      case "close": return this.act("/safety/close", staff, { caseId: a.caseId, note: a.note }, SAFETY_ERRORS);
      case "hold": return this.act("/safety/hold", staff, { memberId: a.memberId, note: a.note, reportId: a.reportId }, SAFETY_ERRORS);
      case "ban": return this.act("/safety/ban", staff, { memberId: a.memberId, by: a.by, note: a.note, reportId: a.reportId }, SAFETY_ERRORS);
      case "dismiss": return this.act("/safety/dismiss", staff, { reportId: a.reportId, note: a.note }, SAFETY_ERRORS);
      case "clear_minor": return this.act("/safety/clear-minor", staff, { memberId: a.memberId, note: a.note }, SAFETY_ERRORS);
    }
  }

  async reports(): Promise<ServiceReport[] | { error: string }> {
    try {
      const { status, json } = await this.call("GET", "/safety/reports");
      if (status !== 200 || !json.ok || !Array.isArray(json.reports)) return { error: String(json.error ?? `HTTP ${status}`) };
      const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
      return (json.reports as Record<string, unknown>[]).flatMap((r): ServiceReport[] => {
        const id = str(r.id), reporterId = str(r.reporterId), subjectId = str(r.subjectId), at = Number(r.at);
        if (!id || !reporterId || !subjectId || !Number.isFinite(at)) return [];
        const kind = REPORT_KINDS.has(r.kind as ReportKind) ? r.kind as ReportKind : "other";
        const status = ["open", "held", "banned", "dismissed"].includes(String(r.status)) ? r.status as SafetyReport["status"] : "open";
        return [{ id, kind, reporterId, subjectId, at, status, ...(str(r.opportunityId) ? { opportunityId: str(r.opportunityId) } : {}), ...(Number.isFinite(Number(r.priorReports)) ? { priorReports: Number(r.priorReports) } : {}) }];
      });
    } catch (e) { return { error: (e as Error).message }; }
  }

  async photos(staff: string, memberId: string, reason: string): Promise<{ ok: true; photos: MemberPhoto[] } | ControlResult> {
    let res: { status: number; json: Record<string, any> };
    try { res = await this.call("GET", `/members/${encodeURIComponent(memberId)}/photos`, staff, undefined, { [REASON_HEADER]: reason.replace(/[\r\n]+/g, " ").slice(0, 500) }); } catch (e) {
      return { ok: false, code: "service_unavailable", error: (e as Error).message };
    }
    const { status, json } = res;
    if (status === 200 && json.ok && Array.isArray(json.photos)) {
      return { ok: true, photos: (json.photos as Record<string, unknown>[]).filter(p => typeof p.id === "string" && typeof p.url === "string" && /^https:\/\//.test(p.url as string))
        .map(p => ({ id: p.id as string, url: p.url as string, ...(Number.isFinite(Number(p.expiresAt)) ? { expiresAt: Number(p.expiresAt) } : {}) })) };
    }
    if (status === 404 && !json.reason) return { ok: false, code: "service_missing", error: "the Network service has no photo route yet" };
    return { ok: false, code: String(json.reason ?? "service_error"), error: String(json.error ?? `the Network service answered ${status}`) };
  }

  matching(staff: string, on: boolean): Promise<ControlResult> { return this.act("/matching", staff, { on }, {}); }

  staffStep(staff: string, method: "GET" | "POST", path: string, body: Record<string, unknown> | undefined): Promise<{ status: number; json: Record<string, any> }> {
    return this.call(method, path, staff, body);
  }

  async held(staff: string, queue: HeldQueue): Promise<{ ok: true; items: HeldText[] } | { ok: false; code: string; error: string }> {
    try {
      const { status, json } = await this.call("GET", queue === "leak" ? "/queue/leak-review" : "/staff/relay/held", staff);
      if (status === 404 && !json.reason) return { ok: false, code: "not_available", error: queue === "leak" ? "the Network service has no leak review route yet" : "the Network service has no held relay route yet" };
      if (status !== 200 || !json.ok || !Array.isArray(json.items)) return { ok: false, code: "service_error", error: String(json.error ?? `HTTP ${status}`) };
      const str = (v: unknown, max = 2000) => (typeof v === "string" && v ? v.slice(0, max) : undefined);
      return {
        ok: true,
        items: (json.items as Record<string, unknown>[]).flatMap((x): HeldText[] => {
          const id = str(x.id, 300);
          if (!id) return [];
          const memberId = str(x.memberId, 200);
          const at = Number(x.createdAt ?? x.at), deadline = x.deadline === null || x.deadline === undefined ? NaN : Number(x.deadline);
          return [{
            id, queue, reasons: Array.isArray(x.reasons) ? x.reasons.filter((r): r is string => typeof r === "string").map(r => r.slice(0, 120)).slice(0, 20) : [],
            ...(str(x.kind, 60) ? { kind: str(x.kind, 60) } : {}), ...(str(x.to, 40) ? { to: maskTo(str(x.to, 40)!) } : {}),
            ...(memberId ? { memberId } : {}), ...(Number.isFinite(at) ? { createdAt: at } : {}), ...(Number.isSafeInteger(deadline) ? { deadline } : {}),
            ...(x.minor === true ? { textHidden: "minor" as const } : queue === "leak" && str(x.text) ? { text: str(x.text) } : {}),
          }];
        }),
      };
    } catch (e) { return { ok: false, code: "service_unavailable", error: (e as Error).message }; }
  }

  async heldPhoto(staff:string,id:string,reason:string):Promise<Response> {
    if(!/^pri_[a-f0-9]{32}$/.test(id))return Response.json({error:"Invalid selected photo"},{status:400});
    try{
      const path=`/staff/relay/${encodeURIComponent(id)}/photo`;
      const response=await fetch(this.url+path+(this.c.app?`?app=${encodeURIComponent(this.c.app)}`:""),{
        redirect:"error",signal:AbortSignal.timeout(this.c.timeoutMs??15_000),
        headers:{authorization:`Bearer ${this.c.token}`,[STAFF_HEADER]:staff,...(this.c.app?{[APP_HEADER]:this.c.app}:{}),[REASON_HEADER]:reason.replace(/[\r\n]+/g," ").slice(0,500)}});
      if(!response.ok){await response.body?.cancel();return Response.json({error:"The selected photo is unavailable. You can still reject it."},{status:response.status===403||response.status===404?response.status:502});}
      const type=response.headers.get("content-type"),token=response.headers.get("x-network-photo-review-token");
      const bytes=await readCapped(response,PHOTO_MAX_BYTES);
      if(bytes==="too_large"||!bytes.length||sniffType(bytes)!==type||!token||!/^[1-9]\d{0,15}\.[a-f0-9]{64}$/.test(token))return Response.json({error:"The selected photo could not be verified. You can still reject it."},{status:502});
      return new Response(bytes,{headers:{"content-type":type!,"cache-control":"no-store","x-content-type-options":"nosniff","x-network-photo-review-token":token}});
    }catch{return Response.json({error:"The selected photo could not load. Try again or reject it."},{status:502});}
  }

  heldDecision(staff: string, queue: HeldQueue, id: string, decision: "release" | "reject", reason: string, photoReviewToken?:string): Promise<ControlResult> {
    const e = encodeURIComponent(id);
    return queue === "leak"
      ? this.act(`/queue/leak-review/${e}`, staff, { decision: decision === "reject" ? "drop" : "release", reason }, HELD_ERRORS)
      : this.act(`/staff/relay/${e}/${decision}`, staff, { reason, note: reason, ...(photoReviewToken?{photoReviewToken}:{}) }, HELD_ERRORS);
  }

  async bias(staff: string): Promise<{ ok: true; reports: BiasReportView[] } | { ok: false; error: string }> {
    try {
      const { status, json } = await this.call("GET", "/bias", staff);
      if (status !== 200 || !json.ok || !Array.isArray(json.reports)) return { ok: false, error: String(json.error ?? `HTTP ${status}`) };
      return { ok: true, reports: (json.reports as BiasReportView[]).filter(r => r && typeof r.at === "number" && r.report && typeof r.report === "object") };
    } catch (e) { return { ok: false, error: (e as Error).message }; }
  }

  async health(): Promise<ServiceHealth | { error: string }> {
    try {
      const { status, json } = await this.call("GET", "/health");
      if (status !== 200 || !json.ok) return { error: String(json.error ?? `HTTP ${status}`) };
      return parseServiceHealth(json) ?? { error: "the service /health answer has an unknown shape" };
    } catch (e) { return { error: (e as Error).message }; }
  }
}

export const HELD_ERRORS: Record<string, string> = {
  not_parked: "that text is no longer held", not_held: "that text is no longer held", reason_required: "a reason of 5 or more characters is required",
  unknown_item: "no such held text", opted_out: "the recipient opted out: nothing was sent", minor: "a member under 18 is involved: nothing was sent",
};

function maskTo(to: string): string {
  const digits = to.replace(/\D/g, "");
  return digits.length >= 7 ? `…${digits.slice(-2)}` : to;
}

export function serviceAlerts(h: ServiceHealth | { error: string }, now: number): HealthAlert[] {
  if ("error" in h) return [{ level: "bad", key: "service_down", count: 0, text: `Network service unreachable: ${h.error}. Review and safety actions cannot run.` }];
  const out: HealthAlert[] = [];
  const last = h.lastTick.stored ?? h.lastTick.savedAt;
  const late = last === null ? null : now - last;
  const ago = late === null ? "never" : late < 120_000 ? `${Math.max(0, Math.round(late / 1000))} s ago` : `${Math.round(late / 60_000)} min ago`;
  if (late === null || late > SERVICE_TICK_WARN) {
    out.push({ level: late === null || late > SERVICE_TICK_BAD ? "bad" : "warn", key: "service_tick", count: late === null ? 0 : Math.round(late / 60_000), text: `Network service: last tick ${ago} (expected every minute)` });
  }
  for (const [status, n] of Object.entries(h.refusals.channel)) if (n > 0) out.push({ level: "warn", key: `service_channel:${status}`, count: n, text: `Network service: ${n} message(s) ${status.replace(/_/g, " ")} by the channel` });
  if (h.backlog.outboundWaiting > 0) out.push({ level: "info", key: "service_outbound", count: h.backlog.outboundWaiting, text: `Network service: ${h.backlog.outboundWaiting} message(s) waiting to be delivered` });
  if (!out.some(a => a.key === "service_tick")) {
    out.push({ level: "info", key: "service_ok", count: 0, text: `Network service up: last tick ${ago}, channel ${h.channel}${h.lockHolder ? `, lock held by ${h.lockHolder.application}` : ""}` });
  }
  return out;
}
