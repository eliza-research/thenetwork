// A data source feeds the observatory: the simulated world (game mode) or Postgres (real mode).
import type { AnalyticsFilter, City, CohortMatrix, FunnelResult, OutreachHeatmap, SliceQuery, SliceResult, TrajectoryQuery } from "@thenetwork/core";
import type { UnifiedChaosRule } from "@thenetwork/sim";
import type {
  MockTrafficResponse, ObservatoryAnomaliesResponse, ObservatorySqlResult, ObservatoryTimeSeriesResponse, ObservatoryTraceDetailResponse, ObservatoryTrajectoriesResponse,
} from "../analytics.ts";
import type {
  BiasReportView, ConfigInfo, ControlCommand, ControlResult, HeldQueue, HeldText, MemberDetail, MemberPhoto, MemberTimeline, Mode,
  ObsCitySummary, ObsDelta, ObsState, ObsVenue, OpportunityDetail, SafetyAction, SafetyInfo, SearchHit,
} from "../types.ts";

/**
 * Per-call view options. `reveal`: show this member's PII (an active, audited reveal grant). `truth`:
 * this staff member has the truth lens on (game mode; hidden truth, agent-private facets, the oracle).
 */
export interface HistoryCursor { at: string; id: string }
export interface ViewOptions { reveal?: boolean; truth?: boolean; historyBefore?: { messages?: HistoryCursor; events?: HistoryCursor } }

export function historyQuery(url: string): ViewOptions["historyBefore"] | null {
  const params = new URL(url).searchParams;
  function cursor(param: string): HistoryCursor | undefined {
    const encoded = params.get(param);
    if (encoded === null) return;
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(encoded)) throw new Error("Invalid history cursor");
    const decoded: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!Array.isArray(decoded) || decoded.length !== 2) throw new Error("Invalid history cursor");
    const [at, id] = decoded as unknown[];
    if (typeof at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(at) || !Number.isFinite(Date.parse(at))
      || new Date(at).toISOString().slice(0, 19) !== at.slice(0, 19)
      || typeof id !== "string" || !id || id.length > 256 || id.includes("\0")) throw new Error("Invalid history cursor");
    if (param === "eventsBefore" && (!/^\d{1,19}$/.test(id) || BigInt(id) > 9223372036854775807n)) throw new Error("Invalid event cursor");
    return { at, id };
  }
  try {
    return { messages: cursor("messagesBefore"), events: cursor("eventsBefore") };
  } catch {
    return null;
  }
}

export interface DataSource {
  readonly mode: Mode;
  init(): Promise<void>;
  /** The full state. Hidden truth only with `truth` (one staff member's lens; never in the shared deltas). */
  state(opts?: ViewOptions): ObsState;
  member(id: string, opts?: ViewOptions): Promise<MemberDetail | undefined>;
  /** Messages and what the system did for one member, in time order (gap 6). */
  timeline(id: string, opts?: ViewOptions): Promise<MemberTimeline | undefined>;
  opportunity(id: string, opts?: ViewOptions): Promise<OpportunityDetail | undefined>;
  /** `actor` is the staff user who sent the command (the reviewer of record). */
  control(cmd: ControlCommand, actor?: string): Promise<ControlResult>;
  /** Is this member in an opportunity that waits for review now (a reviewer may open them)? */
  inOpenReview(memberId: string): boolean;
  safety(): Promise<SafetyInfo>;
  safetyAction(a: SafetyAction, actor: string): Promise<ControlResult>;
  config(): Promise<ConfigInfo>;
  /**
   * love photos of one member (real mode: the Network service, GET /members/:id/photos). The server
   * checks the role, the reason, the member's age and writes the audit row first. Absent: no photos.
   */
  photos?(memberId: string, actor: string, reason: string): Promise<{ ok: true; photos: MemberPhoto[] } | ControlResult>;
  /** The weekly bias monitor reports (real mode: the Network service, GET /bias). Absent: the simulation has none here (pnpm run sim measures it). */
  bias?(actor: string): Promise<{ ok: true; reports: BiasReportView[] } | { ok: false; error: string }>;
  /**
   * Texts held for staff (real mode: the Network service's leak review and held relay routes). The text of
   * a member under 18, or with an unknown age, is left out. Absent: the simulation has none here.
   */
  held?(queue: HeldQueue, actor: string): Promise<{ ok: true; items: HeldText[] } | { ok: false; code: string; error: string }>;
  heldPhoto?(id:string,actor:string,reason:string):Promise<Response>;
  heldDecision?(queue: HeldQueue, id: string, decision: "release" | "reject", reason: string, actor: string, photoReviewToken?:string): Promise<ControlResult>;
  /** Outbound agent messages and system events only; never what a member wrote (gap 18). */
  search(q: string, limit?: number): Promise<SearchHit[]>;
  loadVenues?(city?: City): Promise<ObsVenue[]>;
  loadCities?(): Promise<ObsCitySummary[]>;
  analyticsFunnel?(filter: AnalyticsFilter): Promise<FunnelResult>;
  analyticsCohorts?(filter: AnalyticsFilter): Promise<CohortMatrix>;
  analyticsTimeSeries?(granularity: "hour" | "day" | "week", filter: AnalyticsFilter): Promise<ObservatoryTimeSeriesResponse>;
  analyticsHeatmap?(filter: AnalyticsFilter): Promise<OutreachHeatmap>;
  analyticsAnomalies?(filter?: AnalyticsFilter): Promise<ObservatoryAnomaliesResponse>;
  analyticsSlice?(query: SliceQuery): Promise<SliceResult>;
  analyticsSql?(sqlText: string): Promise<ObservatorySqlResult>;
  trajectories?(query: TrajectoryQuery, opts?: { allowPayload?: boolean }): Promise<ObservatoryTrajectoriesResponse>;
  trajectoryDetail?(traceId: string, opts?: { decrypt?: boolean; allowPayload?: boolean }): Promise<ObservatoryTraceDetailResponse>;
  mockBaseUrl?(): Promise<string | null>;
  mockTraffic?(filter?: { service?: string; status?: number; limit?: number }): Promise<MockTrafficResponse>;
  mockChaos?(): Promise<UnifiedChaosRule[]>;
  addMockChaos?(rule: UnifiedChaosRule): Promise<UnifiedChaosRule[]>;
  deleteMockChaos?(id?: string): Promise<UnifiedChaosRule[]>;
  clearMockChaosCache?(): void | Promise<void>;
  /** Deltas pushed as the source changes (about 4 per second while anything changes). */
  subscribe(fn: (d: ObsDelta) => void): () => void;
  dispose(): Promise<void>;
}

export class Listeners<T> {
  private fns = new Set<(x: T) => void>();
  add(fn: (x: T) => void) { this.fns.add(fn); return () => { this.fns.delete(fn); }; }
  emit(x: T) { for (const fn of this.fns) { try { fn(x); } catch { /* a broken listener must not stop the source */ } } }
  get size() { return this.fns.size; }
}

/** A search query as a case-blind literal (no regex syntax from the caller). */
const ACCENTED: Record<string, string> = {
  a: "aàáâãäåāăąǎȁȃạảấầẩẫậắằẳẵặæ",
  c: "cçćĉċč",
  d: "dďđð",
  e: "eèéêëēĕėęěȅȇẹẻẽếềểễệ",
  g: "gĝğġģ",
  h: "hĥħ",
  i: "iìíîïĩīĭįıǐȉȋịỉ",
  j: "jĵ",
  k: "kķ",
  l: "lĺļľŀł",
  n: "nñńņňŉ",
  o: "oòóôõöøōŏőǒȍȏọỏốồổỗộớờởỡợœ",
  r: "rŕŗřȑȓ",
  s: "sśŝşšșß",
  t: "tţťŧț",
  u: "uùúûüũūŭůűųǔȕȗụủứừửữự",
  y: "yýÿŷỳỵỷỹ",
  z: "zźżž",
};
export function searchPattern(q: string): RegExp {
  const folded = q.trim().normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const body = [...folded].map(ch => {
    const variants = ACCENTED[ch];
    return variants ? `[${variants}]` : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("");
  return new RegExp(body, "i");
}

/** A short piece of text around the first match. */
export function snippet(text: string, re: RegExp, width = 60): string {
  const m = re.exec(text);
  if (!m) return text.slice(0, width * 2);
  const a = Math.max(0, m.index - width), b = Math.min(text.length, m.index + m[0].length + width);
  return `${a > 0 ? "…" : ""}${text.slice(a, b)}${b < text.length ? "…" : ""}`;
}

/** Why a review decision was refused or stopped (the Network's reason codes), for staff. */
export const REVIEW_BLOCK_ERRORS: Record<string, string> = {
  not_in_review: "that opportunity is not waiting for review",
  note_required: "reason \"other\" needs a note",
  participant_minor: "a participant is under 18 and the roster fails the age rule for minors: friendship only, ages 13 to 18, born at most 2 years apart, teen introductions on",
  participant_declined: "a participant was declined at join (under 13)",
  matching_paused: "proactive matching is off: approvals wait until an admin turns it back on",
  nothing_to_edit: "an edit needs a new explanation or objective",
  not_a_participant: "an explanation can only be edited for a participant",
  edit_leak: "the edited text would leak a private fact or contact details",
  cannot_swap: "that member cannot be swapped out",
  review_stale: "the item changed (a re-roll) after you opened it: review what it says now",
  unknown_decision: "decision must be approve, reject, edit or reroll",
  busy_elsewhere: "approved, but a participant is now busy in another opportunity: nothing was sent",
  held: "approved, but a participant is now on safety hold: nothing was sent",
  on_watch: "approved, but a participant is now on watch: nothing was sent",
  opted_out: "approved, but a participant opted out: nothing was sent",
  blocked_pair: "approved, but two participants now block each other: nothing was sent",
  unknown_member: "approved, but a participant is unknown: nothing was sent",
  not_held_for_staff: "the review judge has not held that item: staff approve only held items, and may reject any open item",
  reviewer_required: "a named staff member is required",
  reviewer_reserved: "that reviewer name belongs to the review judge",
  not_stoppable: "that item is not approved, or its reveal has gone out: it cannot be stopped",
};
/** Why a safety action was refused. */
export const SAFETY_ERRORS: Record<string, string> = {
  not_on_hold: "that member is not on hold", unknown_case: "no such case", already_closed: "that case is already closed",
  actor_required: "a staff name is required", unknown_action: "action must be lift, close, hold, ban, dismiss or clear_minor",
  service_only: "hold, ban and dismiss go to the Network service: real mode with NETWORK_SERVICE_URL",
  unknown_member: "no such member", unknown_report: "no such report", already_banned: "that person is already banned",
  no_signal: "there is no minor signal to clear", age_unknown: "the member's record has no age: set it first",
  record_minor: "the member's record says under 18: nothing was cleared", stated_minor: "the member said an age under 18: nothing was cleared",
};
