import type { trajectorySummary } from "../src/analytics.ts";
import { initial as initialWorkspace, type RequestSegment } from "../../../packages/core/src/generated/consoleWorkspace.ts";
import { useSyncExternalStore } from "react";
import { acceptsFeedItem, deltaAction, initial as initialSync, ownsLoad, step as stepSync } from "../../../packages/core/src/generated/observatorySync.ts";
import {
  canClearFocus, canClosePerson, canDropMissingSubjects, canFlyToVenue, canFocusOn, canGoBack, canOpenAllApps, canOpenPerson, canPickHit, canReceiveModeChange, canReceiveQueues,
  canReplaceFocus, canSelectApp, canShowStage, canSwitchMode, canTogglePick, clearFocus as clearNavFocus, closePerson, type ConsoleMode, type ConsoleNav, type ConsolePage,
  type DrawerTab as NavTab, dropMissingSubjects, flyToVenue, focusOn, goBack, initial as initialNav, maxFocusHistory, maxPicks, openAllApps, openPerson as openNavPerson,
  pageForViewer, pickHit, pressEscape, queryClass, receiveModeChange, receiveQueues, replaceFocus, selectApp, showStage,
  type Subject, switchMode, toggleHelp, togglePick as toggleNavPick,
} from "../../../packages/core/src/generated/consoleNavigation.ts";
import { staffAgeCheckOffered } from "../../../packages/core/src/generated/consoleMemberView.ts";
import { teenFriendApp } from "../../../packages/core/src/generated/matchLane.ts";
import { allowedByRole, scopedGrants, staffStepAdmitted } from "../../../packages/core/src/generated/staffPermissions.ts";
import { answerIdentity, canEndSession, endSession, initial as initialSignIn, openConsole, type StaffSignIn } from "../../../packages/core/src/generated/staffSignIn.ts";
import { ALL_SEED_VENUES, CITIES, CITY_IDS, findNeighborhood, getCity, listCities } from "../../../packages/core/src/cities.ts";
import { CITY_TZ, fromLocal, localParts } from "../../../packages/core/src/time.ts";
import { APP_IDS, DOMAIN_IDS, DOMAIN_LABELS, isCity, isDomainId, type City, type DomainId } from "../../../packages/core/src/types.ts";
import { NEIGHBORHOOD, SF_NEIGHBORHOOD } from "@thenetwork/network/geo";
import type { ConsoleApp } from "../src/apps.ts";
import type { CorporationOverview } from "../src/corporation.ts";
import type { DrawerSize } from "@thenetwork/ui";
import type {
  AnomalyAlert, CohortMatrix, FunnelResult, OutreachHeatmap, SafetyInvariantCounters, SliceQuery, SliceResult, TimeSeriesPoint,
} from "../../../packages/core/src/analytics/types.ts";
import type {
  DecryptedTrajectorySpan, TrajectorySpan, TrajectoryStorageDriver,
} from "../../../packages/core/src/trajectory/types.ts";
import type {
  AppHealth, AppProfile360, AuditEntry, BiasReportView, HeldQueue, HeldText, ClockInfo, ConfigInfo, ControlCommand, ControlResult, EngineRunSummary, EnvInfo, GameState, LabRequest, LabRun, MemberDetail, MemberTimeline,
  JudgeStats, MemberTruth, Mode, NetworkInfo, ObsDelta, ObsEdge, ObsFeedItem, ObsMember, ObsOpportunity, ObsRequest, ObsState, ObsStats, ObsVenue, OpportunityDetail, ParticipantStatus,
  MemberPhoto, PersonAppPanel, PersonSummary, RevealGrant, ReviewDecision, ReviewReason, RunDiff, SafetyAction, SafetyInfo, SearchHit, StaffPlanPreview, StaffProbePreview, StaffRole, StaffUser,
} from "../src/types.ts";

export { DOMAIN_IDS, DOMAIN_LABELS, type CorporationOverview, type DomainId };
export type DomainFilter = Record<DomainId, boolean>;
export const DEFAULT_DOMAINS: DomainFilter = { dating: true, friendship: true, business: true };

export interface CorporationCycleResponse {
  ok: boolean;
  day?: {
    dayId: string;
    dayKey: string;
    activeMau: number;
    treasuryCashCents: number;
    generalInferenceRoute: string;
    minorJudgeRoute: string;
    allInvariantsHold: boolean;
  };
  overview?: CorporationOverview;
  code?: string;
  error?: string;
}

export interface CorporationMutationResponse {
  ok: boolean;
  decision?: "approved" | "rejected";
  memberId?: string;
  keyId?: string;
  purgedRecords?: number;
  vote?: {
    voteId: string;
    proposalId: string;
    voterId: string;
    choice: "for" | "against" | "abstain";
    delegatedVoteBps: number;
    tenureDays: number;
    atMs: number;
  };
  overview?: CorporationOverview;
  code?: string;
  error?: string;
}

export interface IntentDemandSignal {
  appId?: string;
  city?: string;
  desireLane: string;
  openRequests7d: number;
  fulfilledProposals7d: number;
  unfulfilledDemandRatio: number;
  teenEligible?: boolean;
}

export interface AnalyticsTimeseriesResponse {
  granularity: string;
  labels: string[];
  series: Record<string, TimeSeriesPoint[]>;
}

export interface AnalyticsAnomaliesResponse {
  alerts: AnomalyAlert[];
  safety: SafetyInvariantCounters;
  intentDemand?: IntentDemandSignal[];
}

export interface SqlSliceResponse {
  columns: string[];
  rows: Record<string, string | number | boolean | null>[];
  truncated?: boolean;
  error?: string;
}

export interface TrajectoriesListResponse {
  traces: ReturnType<typeof trajectorySummary>[];
  hotTail: TrajectorySpan[];
  driver: TrajectoryStorageDriver;
}

export interface TrajectoryDetailResponse {
  traceId: string;
  manifest: ReturnType<typeof trajectorySummary> | null;
  spans: DecryptedTrajectorySpan[];
}

export interface MockTrafficEntry {
  id?: string;
  seq?: number;
  ts: number;
  service: string;
  method: string;
  path: string;
  status: number;
  latencyMs: number;
  chaosRuleId?: string;
  chaosApplied?: string;
  webhook?: boolean;
  webhookTriggered?: string[];
  error?: string;
}

export interface MockTrafficResponse {
  entries: MockTrafficEntry[];
  stats: {
    total: number;
    byService: Record<string, number>;
    byStatus: Record<string, number>;
  };
  baseUrl?: string;
}

export interface MockChaosRule {
  id: string;
  service: string;
  pathPattern?: string;
  probability: number;
  fault: Record<string, unknown>;
  enabled: boolean;
}

export interface EmulatorManifestEntryView {
  service: string;
  kind: string;
  provider: string;
  status: string;
  baseUrlEnv?: string;
  baseUrlEnvs?: string[];
  aliases?: string[];
  files?: string[];
  notes?: string;
}

export interface EmulatorManifestResponse {
  ok: boolean;
  version?: number;
  baseUrl: string | null;
  healthy: boolean;
  mode: Mode;
  summary: { total: number; verified: number; unverified: number; stale: number };
  services: EmulatorManifestEntryView[];
  error?: string;
}

export interface EmulateControlRequestEntry {
  id?: string;
  seq?: number;
  ts?: number;
  at?: number;
  method: string;
  path: string;
  query?: Record<string, string>;
  status?: number;
  durationMs?: number;
  namespace?: string;
  faultApplied?: string;
  headers?: Record<string, string>;
  body?: unknown;
  responseBody?: unknown;
}

export interface EmulateControlFault {
  id?: string;
  service?: string;
  method?: string;
  path?: string;
  namespace?: string;
  status?: number;
  retryAfter?: number;
  delayMs?: number;
  stall?: boolean;
  remaining?: number;
  infinite?: boolean;
  probability?: number;
  body?: unknown;
}

export interface EmulateCitizenTimelineItem {
  atMs?: number;
  ts?: number;
  surface?: string;
  kind?: string;
  action?: string;
  text?: string;
  detail?: unknown;
}

export interface EmulateControlCitizen {
  citizenId?: string;
  id?: string;
  name: string;
  city: string;
  age?: number;
  archetype: string;
  role?: string;
  company?: string;
  identities?: {
    email?: string;
    emailStatus?: string;
    phone?: string;
    phoneLineType?: string;
    linkedinHandle?: string;
    linkedinUrl?: string;
    xHandle?: string;
  };
  state?: {
    linkedinConnection?: string;
    touchesReceived?: number;
    repliesSent?: number;
    stopped?: boolean;
    bounced?: boolean;
    spamReported?: boolean;
    convertedMemberId?: string | null;
    lastTouchAt?: number | null;
    timeline?: EmulateCitizenTimelineItem[];
  };
}

export interface EmulateControlCitizensResponse {
  ok?: boolean;
  total?: number;
  citizens?: EmulateControlCitizen[];
  summary?: Record<string, unknown>;
  baseUrl?: string;
}

export interface JudgedReviewRow {
  oppId?: string;
  opportunityId?: string;
  revision: number;
  verdict?: string;
  reason?: string;
  rubric?: string;
  model?: string | null;
  promptVersion?: string;
  explanation?: string;
  exceptionReason?: string;
  approver?: string | null;
  decision?: string | null;
  stage?: string | null;
  state?: string;
  decidedAt?: number;
  stopped?: boolean;
  participants?: string[];
  objective?: string;
}

export interface CityOpsRow {
  city: string;
  name?: string;
  tz?: string;
  launchStatus?: string;
  activeVenues?: number;
  allAgesVenues?: number;
  activeMatchmakers?: number;
  suspendedMatchmakers?: number;
  publishedExternalEvents?: number;
  activeNetworks?: string[];
  activeMembers?: number;
  venuesActive?: number;
  openOpps?: number;
  matchingEnabled?: boolean;
  status?: string;
}

export interface ExternalEventRow {
  id: string;
  city?: string;
  title: string;
  venueName?: string;
  venueId?: string;
  startAt?: number;
  endAt?: number;
  startsAt?: number;
  status: string;
  reviewApproved?: boolean;
  description?: string;
  platform?: string;
  updatedAt?: number;
  allAges?: boolean;
  isPublic?: boolean;
  source?: string;
}

type EventReviewResult =
  | { state: "held"; packet: string }
  | { state: "failed"; reason: string }
  | { state: "approved" | "rejected" | "published" };

/** Default switcher order; the server's list in /api/me replaces it. Core's type module is browser-safe. */
export const APP_ORDER: readonly string[] = APP_IDS;
/** What the switcher shows: one app, "all" (health of every app) or the cross-app person view. */
export type Page = { kind: "app" } | { kind: "all" } | { kind: "person"; id: string };
export type Me = StaffUser & { realOnly?: boolean; apps?: string[]; domains?: DomainId[]; crossApp?: boolean; appInfo?: ConsoleApp[] };

export type Focus = { kind: "member" | "opportunity" | "neighborhood"; id: string } | null;
export type ColorLens = "community" | "state" | "activity" | "truth";
export type RangeKey = "today" | "7d" | "30d" | "all";
export type MemberFilter = "all" | "active" | "watch" | "hold" | "minor" | "not_joined";
export type StateGroup = "review" | "open" | "met" | "closed";
export type DrawerTab = "review" | "feed" | "pipeline" | "requests" | "engine" | "safety" | "metrics" | "lab" | "config" | "game";
export const DRAWER_TABS: DrawerTab[] = ["review", "feed", "pipeline", "requests", "engine", "safety", "metrics", "lab", "config", "game"];
export interface Filters { range: RangeKey; borough: string; members: MemberFilter; origin: string; stateGroup: "all" | StateGroup; domains: DomainFilter }
export type FilterKey = keyof Filters;

export type Opp = ObsOpportunity;

export interface UIState {
  focus: Focus;
  picks: string[];
  filters: Filters;
  colorBy: ColorLens;
  edgeTypes: Record<string, boolean>;
  showOpps: boolean;
  legendOpen: boolean;
  drawer: DrawerTab;
  drawerOpen: boolean;
  drawerSize: DrawerSize;
  view: "map" | "graph";
  corporationOpen: boolean;
  query: string;
  popover: string | null;
  reviewView: "pending" | "decided" | "judged";
  requestSegment: RequestSegment;
  toast?: { text: string; tone: "info" | "good" | "bad"; at: number };
}

export const EDGE_TYPES = ["knows", "invited_by", "vouched_for", "introduced", "met", "enjoyed", "would_interact_again", "avoid", "blocked"] as const;
export const LAUNCH_CITY_IDS: readonly City[] = CITY_IDS;
export function zonesForCity(city: City | "all" = "all"): string[] {
  const specs = city === "all" ? listCities() : [getCity(city)].filter((x): x is NonNullable<typeof x> => !!x);
  return [...new Set(specs.flatMap(s => s.zones.map(z => z.name)))];
}
export const BOROUGHS: string[] = zonesForCity("all");

function legacyNycZone(area: string): string | undefined {
  const n = NEIGHBORHOOD.get(area);
  if (!n) return undefined;
  if (n.borough === "Manhattan") return n.lat >= 40.735 ? "Midtown & Flatiron" : "Downtown & Villages";
  if (n.borough === "Brooklyn") return n.lat >= 40.7 ? "North Brooklyn" : "Brownstone Brooklyn";
  return n.borough;
}

function sfLegacyNeighborhood(area: string): { lat: number; lng: number } | undefined {
  const exact = SF_NEIGHBORHOOD.get(area);
  if (exact) return exact;
  for (const part of area.split(" / ")) {
    const hit = SF_NEIGHBORHOOD.get(part.trim());
    if (hit) return hit;
  }
  return undefined;
}

export function zoneOfArea(area?: string, city?: City): string | undefined {
  if (!area) return undefined;
  if (city && isCity(city)) {
    const spec = getCity(city);
    const hit = findNeighborhood(city, area);
    if (hit && spec) return spec.zones.find(z => z.id === hit.zone)?.name ?? hit.zone;
    if (city === "nyc") return legacyNycZone(area);
    return undefined;
  }
  for (const spec of listCities()) {
    const hit = findNeighborhood(spec.id, area);
    if (hit) return spec.zones.find(z => z.id === hit.zone)?.name ?? hit.zone;
  }
  return legacyNycZone(area);
}

export function areaLatLng(city?: City, area?: string): { lat: number; lng: number } {
  const resolvedCity: City = city && isCity(city) ? city : "nyc";
  if (area) {
    if (resolvedCity === "nyc") {
      const legacy = NEIGHBORHOOD.get(area);
      if (legacy) return { lat: legacy.lat, lng: legacy.lng };
      const hit = findNeighborhood("nyc", area);
      if (hit) return { lat: hit.lat, lng: hit.lng };
    } else if (resolvedCity === "sf") {
      const legacySf = sfLegacyNeighborhood(area);
      if (legacySf) return { lat: legacySf.lat, lng: legacySf.lng };
      const hit = findNeighborhood("sf", area);
      if (hit) return { lat: hit.lat, lng: hit.lng };
    } else {
      const hit = findNeighborhood(resolvedCity, area);
      if (hit) return { lat: hit.lat, lng: hit.lng };
    }
    if (!city) {
      for (const spec of listCities()) {
        const anyHit = findNeighborhood(spec.id, area);
        if (anyHit) return { lat: anyHit.lat, lng: anyHit.lng };
      }
      const legacy = NEIGHBORHOOD.get(area) ?? sfLegacyNeighborhood(area);
      if (legacy) return { lat: legacy.lat, lng: legacy.lng };
    }
  }
  const spec = getCity(resolvedCity) ?? CITIES.nyc;
  return { lat: spec.center.lat, lng: spec.center.lng };
}

export function memberGeoPoint(memberId: string, city?: City, area?: string): { lat: number; lng: number } {
  const c = areaLatLng(city, area);
  let h = 2166136261;
  for (let i = 0; i < memberId.length; i++) { h ^= memberId.charCodeAt(i); h = Math.imul(h, 16777619); }
  const a = ((h >>> 0) % 3600) / 3600 * Math.PI * 2;
  const r = 0.0025 + (((h >>> 12) % 1000) / 1000) * 0.006;
  return { lat: c.lat + Math.sin(a) * r, lng: c.lng + Math.cos(a) * r * 1.3 };
}

export function isKnownNeighborhood(area: string): boolean {
  if (NEIGHBORHOOD.has(area) || SF_NEIGHBORHOOD.has(area)) return true;
  return listCities().some(spec => !!findNeighborhood(spec.id, area));
}

export const ALL_CITY_VENUES = ALL_SEED_VENUES;
export const RANGES: [RangeKey, string][] = [["today", "Today"], ["7d", "7d"], ["30d", "30d"], ["all", "All"]];
export const MEMBER_FILTERS: [MemberFilter, string][] = [["all", "All"], ["active", "Active"], ["watch", "Watch"], ["hold", "Hold"], ["minor", "Under 18"], ["not_joined", "Not joined"]];
/** Origin labels. Mirrors ORIGIN_LABEL in src/projector.ts until src/types.ts exports one shared map. */
export const ORIGIN_LABEL: Record<string, string> = {
  engine: "Engine", request: "Request", plans: "Plans buddy", second_encounter: "Second encounter", newcomer_welcome: "Newcomer welcome",
  player: "Player", shadow: "Shadow", network: "Network", scenario: "Scenario",
};
export const originLabel = (k: string) => ORIGIN_LABEL[k] ?? k.replace(/_/g, " ");
/** PRD 32.8 review reason codes, in PRD order (keys 1-8 in the review queue). */
export const REVIEW_REASONS: [ReviewReason, string][] = [
  ["weak_reason", "Weak reason"], ["privacy_risk", "Privacy risk"], ["capacity_concern", "Capacity concern"], ["wrong_timing", "Wrong timing"],
  ["safety", "Safety"], ["tone", "Tone"], ["duplicate", "Duplicate"], ["other", "Other"],
];
/** Pipeline columns; the state filter groups are built from them. */
export const COLUMNS: { id: string; title: string; states: string[] }[] = [
  { id: "review", title: "Review", states: ["DRAFT", "PROPOSED", "IN_REVIEW", "APPROVED"] },
  { id: "checking", title: "Checking", states: ["INVITING", "PARTIALLY_ACCEPTED", "NEEDS_REPLACEMENT"] },
  { id: "accepted", title: "Accepted", states: ["MUTUALLY_ACCEPTED", "QUORUM_MET", "SCHEDULING"] },
  { id: "scheduled", title: "Scheduled", states: ["SCHEDULED", "RESCHEDULE_REQUESTED", "IN_PROGRESS"] },
  { id: "met", title: "Met", states: ["COMPLETED", "FEEDBACK_COLLECTED"] },
  { id: "closed", title: "Closed", states: ["REJECTED_IN_REVIEW", "DECLINED", "EXPIRED", "CANCELLED", "SKIPPED", "ABANDONED", "QUORUM_FAILED", "SAFETY_HOLD", "DISPUTED"] },
];
export const STATE_GROUPS: [StateGroup, string, string[]][] = [
  ["review", "In review", COLUMNS[0]!.states],
  ["open", "Open", [...COLUMNS[1]!.states, ...COLUMNS[2]!.states, ...COLUMNS[3]!.states]],
  ["met", "Met", COLUMNS[4]!.states],
  ["closed", "Closed", COLUMNS[5]!.states],
];
const GROUP_OF = new Map<string, StateGroup>(STATE_GROUPS.flatMap(([g, , sts]) => sts.map(s => [s, g] as [string, StateGroup])));
export const stateGroupOf = (state: string): StateGroup => GROUP_OF.get(state) ?? "open";
/** Open (not yet resolved) states. A member in one is busy: the Network does not double-book them. */
export const OPEN = new Set(["PROPOSED", "IN_REVIEW", "INVITING", "PARTIALLY_ACCEPTED", "MUTUALLY_ACCEPTED", "QUORUM_MET", "SCHEDULED"]);
export const INACTIVE_PARTICIPANT_STATUS: ReadonlySet<ParticipantStatus> = new Set(["unavailable", "declined", "cancelled_with_notice"]);
import { DAY, HOUR } from "../../../packages/core/src/clock.ts";
export { DAY, HOUR };
const DEFAULT_CITY_FILTER = "all";
export const DEFAULT_FILTERS: Filters = { range: "7d", borough: "all", members: "all", origin: "all", stateGroup: "all", domains: { ...DEFAULT_DOMAINS } };

function inferDomainClient(input: { app?: string; category?: string; generator?: string; workIntroChannel?: unknown }): DomainId {
  if (input.app === "slop" || input.category === "romance" || /^(?:slop_|dating_)/i.test(input.generator ?? "")) return "dating";
  if (input.app === "peon" || input.category === "professional" || input.workIntroChannel !== undefined || /^(?:peon_|work_|business_)/i.test(input.generator ?? "")) return "business";
  return "friendship";
}

export function cityDayStart(t: number, city: City = "nyc"): number {
  const tz = getCity(city)?.tz ?? CITY_TZ[city] ?? CITY_TZ.nyc;
  const { year, month, day } = localParts(t, tz);
  return fromLocal(year, month, day, 0, tz);
}
export function nycDayStart(t: number, city: City = "nyc"): number {
  return cityDayStart(t, city);
}
const NAV_TAB: Record<DrawerTab, NavTab> = {
  review: "ReviewTab", feed: "FeedTab", pipeline: "PipelineTab", requests: "RequestsTab", engine: "EngineTab",
  safety: "SafetyTab", metrics: "MetricsTab", lab: "LabTab", config: "ConfigTab", game: "GameTab",
};
/** The store name of each generated drawer tab. */
export const STORE_TAB = Object.fromEntries(Object.entries(NAV_TAB).map(([k, v]) => [v, k])) as Record<NavTab, DrawerTab>;
/** The generated drawer tab of a store tab. */
export const navTab = (t: DrawerTab): NavTab => NAV_TAB[t];
const SUBJECT: Record<NonNullable<Focus>["kind"], Subject> = { member: "MemberSubject", opportunity: "OpportunitySubject", neighborhood: "NeighborhoodSubject" };
/** The generated subject of a store focus. */
export const subjectOf = (f: Focus): Subject => (f ? SUBJECT[f.kind] : "Overview");
const navMode = (mode: Mode): ConsoleMode => (mode === "real" ? "RealMode" : "SimulatedMode");

export const sameFocus = (a: Focus, b: Focus) => a === b || (!!a && !!b && a.kind === b.kind && a.id === b.id);
export const focusKey = (f: Focus) => (f ? `${f.kind}:${f.id}` : "");
export const isMemberActive = (m: ObsMember) => m.joined && m.state !== "opted_out" && m.state !== "paused" && m.state !== "not_joined";
/** Where an opportunity came from: shadow and player first, then the consent network's origin, then the source. */
export const originOf = (o: ObsOpportunity) => (o.source === "shadow" || o.source === "player" ? o.source : o.origin ?? o.source);

function readJSON<T>(key: string): Partial<T> | undefined {
  try { const s = localStorage.getItem(key); return s ? JSON.parse(s) as Partial<T> : undefined; } catch { return undefined; }
}
function writeJSON(key: string, v: unknown) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { return; } }
const pick = <T extends string>(v: unknown, allowed: readonly T[], d: T): T => (allowed.includes(v as T) ? v as T : d);

function normalizeDomains(raw: unknown): DomainFilter {
  const out: DomainFilter = { ...DEFAULT_DOMAINS };
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    for (const d of DOMAIN_IDS) if (typeof r[d] === "boolean") out[d] = r[d] as boolean;
  }
  return out;
}

function parseHashDomains(): DomainFilter | undefined {
  const raw = hashParams().get("d");
  if (raw === null) return undefined;
  const out: DomainFilter = { dating: false, friendship: false, business: false };
  if (raw === "none" || raw === "") return out;
  for (const part of raw.split(",").map(s => s.trim().toLowerCase())) {
    if (isDomainId(part)) out[part] = true;
  }
  return out;
}

function loadFilters(mode: Mode): Filters {
  const f = readJSON<Filters>(`obs.filters.v1.${mode}`) ?? {};
  return {
    range: pick(f.range, RANGES.map(r => r[0]), DEFAULT_FILTERS.range),
    borough: pick(f.borough, ["all", ...BOROUGHS] as const, "all"),
    members: pick(f.members, MEMBER_FILTERS.map(r => r[0]), "all"),
    origin: typeof f.origin === "string" ? f.origin : "all",
    stateGroup: pick(f.stateGroup, ["all", "review", "open", "met", "closed"] as const, "all"),
    domains: parseHashDomains() ?? normalizeDomains(f.domains),
  };
}
const UI_KEYS = ["view", "drawer", "drawerOpen", "drawerSize", "colorBy", "edgeTypes", "showOpps", "legendOpen"] as const;
function loadUIPrefs(): Partial<UIState> {
  const u = readJSON<UIState>("obs.ui.v1") ?? {};
  const out: Partial<UIState> = {};
  if (u.view === "map" || u.view === "graph") out.view = u.view;
  if (typeof u.drawer === "string" && DRAWER_TABS.includes(u.drawer)) out.drawer = u.drawer;
  if (typeof u.drawerOpen === "boolean") out.drawerOpen = u.drawerOpen;
  if (u.drawerSize === "compact" || u.drawerSize === "expanded" || u.drawerSize === "full") out.drawerSize = u.drawerSize;
  if (u.colorBy && ["community", "state", "activity"].includes(u.colorBy)) out.colorBy = u.colorBy;
  if (u.edgeTypes && typeof u.edgeTypes === "object") out.edgeTypes = u.edgeTypes as Record<string, boolean>;
  if (typeof u.showOpps === "boolean") out.showOpps = u.showOpps;
  if (typeof u.legendOpen === "boolean") out.legendOpen = u.legendOpen;
  return out;
}

/** The URL hash: "#a=slop&m=<member>" (app, then the focus), "#a=all", or "#p=<person>" (cross-app view). */
function hashParams() { try { return new URLSearchParams(location.hash.slice(1)); } catch { return new URLSearchParams(); } }
function parseHash(): Focus {
  const h = hashParams();
  const m = h.get("m"), o = h.get("o"), n = h.get("n");
  return m ? { kind: "member", id: m } : o ? { kind: "opportunity", id: o } : n ? { kind: "neighborhood", id: n } : null;
}
function parseApp(): string {
  const a = hashParams().get("a");
  return a && APP_ORDER.includes(a) ? a : "ntwrk";
}
function parsePage(): Page {
  const h = hashParams(), p = h.get("p");
  return p ? { kind: "person", id: p } : h.get("a") === "all" ? { kind: "all" } : { kind: "app" };
}
/** The hash for an app, optional domain subset, and a focus (ntwrk with all domains and no focus is the empty hash). */
function hashOf(f: Focus, app: string, domains?: DomainFilter): string {
  const parts = app !== "ntwrk" ? [`a=${encodeURIComponent(app)}`] : [];
  if (domains && !DOMAIN_IDS.every(d => domains[d])) {
    const active = DOMAIN_IDS.filter(d => domains[d]);
    parts.push(`d=${active.length ? active.join(",") : "none"}`);
  }
  if (f) parts.push(`${f.kind === "member" ? "m" : f.kind === "opportunity" ? "o" : "n"}=${encodeURIComponent(f.id)}`);
  return parts.length ? `#${parts.join("&")}` : "";
}

const TOKEN_KEY = "obs.token";
class AuthError extends Error {}
/** A detail fetch: the data, or the HTTP status and error (403 = this role cannot open it). */
export type Fetched<T> = { data: T; status: 200; error?: undefined } | { data?: undefined; status: number; error: string };
/** Review edits and re-rolls (PRD 32.8). */
export interface DecideOpts { reason?: ReviewReason; note?: string; explanations?: Record<string, string>; objective?: string; swapOut?: string }
/** Time on one review item counts at most this long (a card left open is not review work). */
const REVIEW_SECONDS_CAP = 30 * 60;
/** Review codes for an action that was refused before anything was recorded (the item still waits). */
const REFUSED = new Set(["in_flight", "not_in_review", "note_required", "participant_minor", "participant_declined", "matching_paused", "nothing_to_edit", "not_a_participant", "edit_leak", "cannot_swap", "review_stale", "unknown_decision", "unknown_reason", "forbidden", ""]);
/**
 * Reads #token= once (the server prints the page URL with the token in the fragment, which the browser
 * never sends to a server or in a Referer), then removes it from the address bar and the history entry;
 * else the token kept for this tab. A ?token= in an old link is removed the same way.
 */
function initialToken(): string {
  let t: string | null = null;
  try {
    const u = new URL(location.href);
    const h = new URLSearchParams(u.hash.slice(1));
    t = h.get("token") ?? u.searchParams.get("token");
    if (t) {
      try { sessionStorage.setItem(TOKEN_KEY, t); } catch {}
      u.searchParams.delete("token"); h.delete("token");
      const rest = h.toString();
      history.replaceState(history.state, "", u.pathname + u.search + (rest ? `#${rest}` : ""));
    }
  } catch {}
  if (!t) { try { t = sessionStorage.getItem(TOKEN_KEY); } catch { t = null; } }
  return t ?? "";
}

/**
 * The client state of the console: the full state from /api/state, then WebSocket deltas. The map and graph renderers read
 * the maps directly; React components subscribe with `useStore()`. One focus model (member, opportunity or neighborhood,
 * mirrored to location.hash) and one set of global filters (range, borough, members, origin, state group). Every panel
 * filters through the predicates of this store, never through its own copy.
 */
class ObsStore {
  private sync = stepSync(initialSync, { type: "changeView", appName: parseApp(), viewMode: "game" });
  get mode(): Mode { return this.sync.viewMode === "real" ? "real" : "game"; }
  set mode(mode: Mode) { this.changeView(this.app, mode); }
  /** The app every panel shows (the switcher; ?app= on every request). */
  get app(): string { return this.sync.appName; }
  set app(app: string) { this.changeView(app, this.mode); }
  /** One app, every app's health, or the cross-app person view. */
  page: Page = parsePage();
  env?: EnvInfo;
  clock?: ClockInfo;
  members = new Map<string, ObsMember>();
  edges = new Map<string, ObsEdge>();
  opps = new Map<string, Opp>();
  feed: ObsFeedItem[] = [];
  stats?: ObsStats;
  runs: EngineRunSummary[] = [];
  game?: GameState;
  gameResetEpoch = 0;
  truth?: Record<string, MemberTruth>;
  network?: NetworkInfo;
  requests: ObsRequest[] = [];
  venuesList: ObsVenue[] = [];
  selectedCity: City | "all" = DEFAULT_CITY_FILTER;
  /** The signed-in staff member (GET /api/me). Undefined until it answers. */
  me?: Me;
  /** This viewer's active PII reveals (wall-clock expiry). */
  reveals: RevealGrant[] = [];
  /** Bumped on reveal mutations and view switches so an older GET cannot overwrite newer reveal state. */
  private revealEpoch = 0;
  /** Cached real-mode teen-introductions stop flag from /api/config or the kill switch. */
  teenIntrosStopped = false;
  /** When each review card was opened (wall clock): the decision sends the seconds since. */
  private reviewOpened = new Map<string, number>();
  get version(): number { return this.sync.version; }
  connected = false;
  loading = true;
  /** Nonsecret invalidation for private previews across actual credential/session changes. */
  authEpoch = 0;
  private token = initialToken();
  signIn = openConsole(initialSignIn, !!this.token);
  get authNeeded() { return this.signIn.phase === "AskingAccess" || this.signIn.phase === "AskingToken"; }
  private filtersMode: Mode | null = null;
  /**
   * Deltas that arrive while a full state is loading. A delta generated after the state was read must
   * not be lost under it (an item would stay "in review" here after the server moved it on); those at
   * or after the state's version are applied once it lands.
   */
  private buffered: ObsDelta[] = [];
  /** Review decisions sent and not answered yet, by opportunity (a second press is not sent). */
  private deciding = new Set<string>();
  focusHistory: Focus[] = [];
  private appBackTarget?: NonNullable<Focus>;
  private browserFocusDepth = 0;
  ui: UIState = {
    focus: parseHash(), picks: [], filters: { ...DEFAULT_FILTERS, domains: parseHashDomains() ?? { ...DEFAULT_DOMAINS } }, colorBy: "community",
    edgeTypes: Object.fromEntries(EDGE_TYPES.map(t => [t, t !== "invited_by" && t !== "vouched_for"])), showOpps: true, legendOpen: false,
    drawer: "feed", drawerOpen: true, drawerSize: "compact", view: "map", corporationOpen: false, query: "", popover: null, reviewView: "pending", requestSegment: initialWorkspace.requestSegment,
    ...loadUIPrefs(),
  };
  /** Bumped on every change; React re-renders off it. */
  tick = 0;
  /** Bumped when the graph's nodes or edges changed (layout must update). */
  graphTick = 0;
  /** Recent feed items for graph pulses (consumed by the renderer). */
  pulses: ObsFeedItem[] = [];
  private listeners = new Set<() => void>();
  private ws?: WebSocket;
  private wsGen = 0;
  private notifyQueued = false;
  private notifyTimer?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    if (typeof window !== "undefined") {
      this.browserFocusDepth = this.readBrowserFocusDepth();
      if (typeof (history.state as { obsDepth?: number } | null)?.obsDepth !== "number") this.writeBrowserFocusDepth(0);
      window.addEventListener("popstate", () => this.onPopState());
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size === 0 && this.notifyTimer !== undefined) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = undefined;
        this.notifyQueued = false;
        this.tick++;
      }
    };
  };
  getTick = () => this.tick;
  /** Tells the subscribers after a short timer. The timer is not requestAnimationFrame, because that pauses in hidden or throttled tabs and would freeze the state of the UI, clicks included. */
  notify() {
    if (this.listeners.size === 0) {
      if (this.notifyTimer !== undefined) { clearTimeout(this.notifyTimer); this.notifyTimer = undefined; }
      this.notifyQueued = false;
      this.tick++;
      return;
    }
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined;
      this.notifyQueued = false;
      this.tick++;
      for (const l of this.listeners) l();
    }, 30);
  }

  setUI(patch: Partial<UIState>) {
    this.ui = { ...this.ui, ...patch };
    if (UI_KEYS.some(k => k in patch)) writeJSON("obs.ui.v1", Object.fromEntries(UI_KEYS.map(k => [k, this.ui[k]])));
    this.notify();
  }
  setFilters(patch: Partial<Filters>) {
    this.setUI({ filters: { ...this.ui.filters, ...patch, ...(patch.domains ? { domains: { ...patch.domains } } : {}) } });
    writeJSON(`obs.filters.v1.${this.mode}`, this.ui.filters);
  }
  toggleDomain(domain: DomainId, checked: boolean) {
    this.setFilters({ domains: { ...this.ui.filters.domains, [domain]: checked } });
    this.replaceHash();
  }
  resetFilters() {
    this.selectedCity = DEFAULT_CITY_FILTER;
    this.setFilters({ ...DEFAULT_FILTERS, domains: { ...DEFAULT_DOMAINS } });
    this.replaceHash();
  }
  filtersChanged() {
    const f = this.ui.filters;
    return this.selectedCity !== DEFAULT_CITY_FILTER || f.range !== DEFAULT_FILTERS.range || f.borough !== DEFAULT_FILTERS.borough || f.members !== DEFAULT_FILTERS.members
      || f.origin !== DEFAULT_FILTERS.origin || f.stateGroup !== DEFAULT_FILTERS.stateGroup
      || DOMAIN_IDS.some(d => f.domains[d] !== DEFAULT_DOMAINS[d]);
  }
  toast(text: string, tone: "info" | "good" | "bad" = "info") { this.setUI({ toast: { text, tone, at: Date.now() } }); }

  /** Every request names the app (the server checks the role for it). */
  private withApp(path: string) { return /[?&]app=/.test(path) ? path : `${path}${path.includes("?") ? "&" : "?"}app=${encodeURIComponent(this.app)}`; }
  /** Attach caller's permitted domains on unified workspace reads so multi-partition DBs aggregate cleanly. */
  private withDomains(path: string) {
    if (this.app !== "ntwrk" || !this.me?.domains?.length || /[?&]domains=/.test(path)) return path;
    return `${path}${path.includes("?") ? "&" : "?"}domains=${encodeURIComponent(this.me.domains.join(","))}`;
  }
  private memberAppParam(id: string) {
    const src = this.members.get(id)?.sourceApp;
    return src && src !== this.app ? `?app=${encodeURIComponent(src)}` : "";
  }
  private oppAppParam(id: string) {
    const src = this.opps.get(id)?.sourceApp;
    return src && src !== this.app ? `?app=${encodeURIComponent(src)}` : "";
  }
  /** Sends a request with the token and the mode that this page shows; the server refuses a change meant for the other mode (409 mode_changed). */
  private async api(path: string, init: RequestInit = {}): Promise<Response> {
    const epoch = this.authEpoch;
    const headers = new Headers(init.headers);
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    headers.set("x-observatory-mode", this.mode);
    const r = await fetch(this.withApp(path), { ...init, headers });
    if (r.status === 401) {
      if (epoch === this.authEpoch && !this.authNeeded) this.endSession(false, r.headers.get("x-observatory-auth") === "sso");
      throw new AuthError("token required");
    }
    return r;
  }
  async getJSON<T>(path: string): Promise<T> {
    const r = await this.api(path);
    if (r.ok) return r.json() as Promise<T>;
    const j = await r.json().catch(() => ({})) as { error?: string };
    throw new Error(j.error ?? `HTTP ${r.status}`);
  }
  /** GET or POST that keeps the status: a 403 is shown as "your role cannot…", not as a crash. */
  async fetch<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<Fetched<T>> {
    try {
      const init: RequestInit = body === undefined
        ? { ...(signal ? { signal } : {}) }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) };
      const r = await this.api(path, init);
      const j = await r.json().catch(() => ({})) as T & { error?: string };
      if (r.ok) return { data: j, status: 200 };
      return { status: r.status, error: j.error ?? `HTTP ${r.status}` };
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") return { status: 0, error: "" };
      return { status: e instanceof AuthError ? 401 : 0, error: (e as Error).message };
    }
  }

  setToken(t: string) {
    if (this.authNeeded || t.trim() !== this.token) this.clearIdentity();
    this.token = t.trim();
    try { sessionStorage.setItem(TOKEN_KEY, this.token); } catch {}
    this.signIn = openConsole(initialSignIn, !!this.token);
    this.notify();
    void this.load({ connect: true });
  }

  private beginLoad() {
    this.sync = stepSync(this.sync, { type: "startLoad" });
    this.buffered = [];
    return this.sync.generation;
  }

  private async checkIdentity(): Promise<{ signIn: StaffSignIn; viewer?: Me }> {
    const checking = openConsole(initialSignIn, !!this.token);
    const response = await this.api("/api/me");
    if (response.status === 403) {
      const viaAccess = response.headers.get("x-observatory-auth") === "sso";
      return { signIn: answerIdentity(checking, viaAccess ? "IdentityWithoutRole" : "SiteNotAllowed", viaAccess, false, 0) };
    }
    if (!response.ok) throw new Error("The staff identity could not be verified.");
    const viewer = await response.json() as Me;
    if (!viewer || typeof viewer.id !== "string" || !viewer.id || !Array.isArray(viewer.roles) || (viewer.via !== "sso" && viewer.via !== "token")) {
      throw new Error("The staff identity could not be verified.");
    }
    const grants = viewer.grants?.length ?? viewer.roles.length;
    const signIn = answerIdentity(checking, "IdentityAccepted", viewer.via === "sso", viewer.secondFactor === true, grants);
    return { signIn, viewer };
  }

  async load(opts: { connect?: boolean } = {}) {
    if (this.authNeeded) return;
    let generation = this.beginLoad();
    let identityRead = false;
    if (this.signIn.phase === "CheckFailed") this.signIn = openConsole(initialSignIn, !!this.token);
    this.loading = true; this.notify();
    try {
      const [modeAnswer, { viewer, signIn }] = await Promise.all([this.fetch<{ mode: Mode }>("/api/mode"), this.checkIdentity()]);
      if (!ownsLoad(this.sync, generation)) return;
      if (!viewer || signIn.phase !== "SignedIn") {
        this.clearIdentity();
        this.signIn = signIn;
        this.sync = stepSync(this.sync, { type: "failLoad", generation });
        return;
      }
      const mode = modeAnswer.data;
      if (!mode || (mode.mode !== "real" && mode.mode !== "game")) throw new Error(modeAnswer.error ?? "Invalid console mode");
      identityRead = true;
      if (JSON.stringify([this.me?.id, this.me?.grants, this.me?.roles]) !== JSON.stringify([viewer.id, viewer.grants, viewer.roles])) {
        if (this.me) this.clearIdentity();
        else this.authEpoch++;
      }
      this.me = viewer;
      this.signIn = signIn;
      const apps = this.me.apps ?? APP_ORDER;
      const selectedApp = this.app;
      const app = apps.includes(selectedApp) ? selectedApp : apps[0];
      const viewChanged = this.changeView(app ?? selectedApp, mode.mode);
      if (viewChanged) generation = this.beginLoad();
      if (!app) {
        this.sync = stepSync(this.sync, { type: "failLoad", generation });
        return;
      }
      if (app !== selectedApp) this.replaceHash();
      if (opts.connect || viewChanged || (!this.ws && !this.reconnectTimer)) void this.connect();
      const state = await this.getJSON<ObsState>(this.withDomains("/api/state"));
      if (!ownsLoad(this.sync, generation)) return;
      if (!Number.isSafeInteger(state.version) || !state.env) throw new Error("Invalid snapshot response");
      const next = stepSync(this.sync, {
        type: "publishSnapshot", generation, appName: state.env.app ?? app, viewMode: state.env.mode, version: state.version,
      });
      if (next === this.sync) throw new Error("Invalid state for the selected view");
      this.loadReveals();
      void this.loadVenues(generation);
      if (this.filtersMode !== this.mode) { this.filtersMode = this.mode; this.ui = { ...this.ui, filters: loadFilters(this.mode) }; }
      this.applyFull(state);
      this.sync = next;
      const later = this.buffered;
      this.buffered = [];
      for (const d of later) {
        if (generation !== this.sync.generation) break;
        this.applyDelta(d);
      }
    } catch (e) {
      if (!ownsLoad(this.sync, generation)) return;
      if (!identityRead && !this.authNeeded) {
        this.clearIdentity();
        this.signIn = answerIdentity(this.signIn, "ServerUnreachable", false, false, 0);
      }
      this.sync = stepSync(this.sync, { type: "failLoad", generation });
      if (!(e instanceof AuthError)) this.toast(`Could not load: ${(e as Error).message}`, "bad");
    } finally {
      if (this.sync.generation === generation) {
        this.buffered = [];
        this.loading = false;
        this.notify();
      }
    }
  }

  private applyFull(s: ObsState) {
    const members = new Map(s.members.map(m => [m.id, m]));
    const edges = new Map(s.edges.map(e => [e.id, e]));
    const opps = new Map(s.opportunities.map(o => [o.id, o]));
    const feed = s.feed.filter(it => Number.isSafeInteger(it.seq));
    this.env = s.env; this.clock = s.clock; this.stats = s.stats; this.runs = s.engineRuns; this.game = s.game; this.truth = s.truth; this.network = s.network;
    this.requests = s.requests ?? [];
    this.members = members; this.edges = edges; this.opps = opps;
    this.feed = feed; this.pulses = [];
    this.dropMissingFocus();
    this.ui = { ...this.ui, picks: this.ui.picks.filter(id => this.members.has(id)) };
    this.graphTick++;
  }

  private changeView(appName: string, viewMode: Mode): boolean {
    const next = stepSync(this.sync, { type: "changeView", appName, viewMode });
    if (next === this.sync) return false;
    this.sync = next;
    this.clearSnapshot();
    return true;
  }

  private endSession(roleRemoved: boolean, viaAccess = false) {
    const previous = this.signIn;
    this.sync = stepSync(this.sync, { type: "failLoad", generation: this.sync.generation });
    this.clearIdentity();
    this.signIn = canEndSession(previous)
      ? endSession(previous, roleRemoved)
      : answerIdentity(this.signIn, "SignInNeeded", viaAccess || previous.method === "AccessCredential", false, 0);
    this.loading = false;
    if (roleRemoved) void this.load({ connect: true });
    else this.notify();
  }

  private clearIdentity() {
    this.authEpoch++;
    this.me = undefined;
    this.signIn = openConsole(initialSignIn, !!this.token);
    this.disconnect();
    this.clearSnapshot();
  }

  private clearSnapshot() {
    this.buffered = [];
    this.venuesList = [];
    this.members = new Map(); this.edges = new Map(); this.opps = new Map(); this.feed = []; this.pulses = [];
    this.env = undefined; this.clock = undefined; this.stats = undefined; this.runs = []; this.game = undefined;
    this.truth = undefined; this.network = undefined; this.requests = []; this.reveals = []; this.revealEpoch++; this.teenIntrosStopped = false;
    this.graphTick++;
  }

  /**
   * After new data: the generated `dropMissingSubjects` drops the history entries whose subject is gone, and returns to the overview
   * when the focused subject is gone. A history that the generated guard refuses is filtered the same way.
   */
  private dropMissingFocus() {
    const nav = this.nav();
    const kept = this.focusHistory.filter(f => this.focusExists(f));
    const exists = this.focusExists(this.ui.focus);
    const dropped = this.focusHistory.length - kept.length;
    if (!canDropMissingSubjects(nav, dropped)) {
      if (!exists) { this.ui = { ...this.ui, focus: null }; this.focusHistory = []; } else this.focusHistory = kept;
      return;
    }
    const next = dropMissingSubjects(nav, exists, dropped);
    if (next.subject === "Overview" && this.ui.focus) this.ui = { ...this.ui, focus: null };
    this.focusHistory = next.depth > 0 ? kept.slice(-next.depth) : [];
  }

  private focusExists(f: Focus) {
    if (!f) return true;
    if (f.kind === "member") return this.members.has(f.id);
    if (f.kind === "opportunity") return this.opps.has(f.id);
    return isKnownNeighborhood(f.id) || [...this.members.values()].some(m => m.area === f.id);
  }

  private applyDelta(d: ObsDelta) {
    if (!d.reset && !Number.isSafeInteger(d.version)) return;
    const action = deltaAction(this.sync, d.version, !!d.reset);
    if (action === "BufferDelta") { this.buffered.push(d); return; }
    if (action === "ReloadSnapshot") {
      if (d.reset && this.mode === "game") this.gameResetEpoch++;
      this.load();
      return;
    }
    if (action === "DropDelta") return;
    this.clock = d.clock;
    if (d.game) this.game = d.game;
    if (d.network) this.network = d.network;
    if (action === "ApplyData") {
      this.applyData(d);
      this.sync = stepSync(this.sync, { type: "acceptDelta", version: d.version });
    }
    this.notify();
  }

  private applyData(d: ObsDelta) {
    if (d.env) this.env = d.env;
    if (d.stats) this.stats = d.stats;
    if (d.engineRuns) this.runs = d.engineRuns;
    if (d.requests) this.requests = d.requests;
    let graph = false;
    for (const m of d.members ?? []) { const prev = this.members.get(m.id); this.members.set(m.id, m); if (!prev || prev.joined !== m.joined || prev.state !== m.state) graph = true; }
    for (const e of d.edges ?? []) { if (!this.edges.has(e.id)) graph = true; this.edges.set(e.id, e); }
    for (const o of d.opportunities ?? []) this.opps.set(o.id, o);
    for (const id of d.removedOpportunities ?? []) this.opps.delete(id);
    if (d.feed?.length) {
      const added: ObsFeedItem[] = [];
      let tail = this.feed.at(-1);
      for (const it of d.feed) {
        if (!Number.isSafeInteger(it.seq) || !acceptsFeedItem(tail !== undefined, tail?.seq ?? 0, it.seq)) continue;
        added.push(it);
        tail = it;
      }
      if (added.length) {
        this.feed = [...this.feed, ...added].slice(-400);
        this.pulses = [...this.pulses, ...added].slice(-200);
      }
    }
    if (graph) this.graphTick++;
  }

  /** Stop live socket traffic, pending reconnects, and queued subscriber notifications. */
  disconnect() {
    this.wsGen++;
    this.appBackTarget = undefined;
    if (this.reconnectTimer !== undefined) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    if (this.notifyTimer !== undefined) { clearTimeout(this.notifyTimer); this.notifyTimer = undefined; }
    this.notifyQueued = false;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onopen = null;
      ws.onclose = null;
      ws.onmessage = null;
      try { ws.close(); } catch { /* already closed */ }
    }
    this.connected = false;
  }

  /**
   * Open the live socket. A browser WebSocket cannot send the token header, so the page first asks for
   * a one-use ticket (POST /api/ws-ticket, 30 s) and opens /ws?ticket=. The token never goes in a URL.
   */
  async connect() {
    const gen = ++this.wsGen;
    if (this.reconnectTimer !== undefined) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    const prev = this.ws;
    this.ws = undefined;
    if (prev) {
      prev.onopen = null;
      prev.onclose = null;
      prev.onmessage = null;
      try { prev.close(); } catch { /* already closed */ }
    }
    if (this.connected) { this.connected = false; this.notify(); }
    const t = await this.fetch<{ ticket: string }>("/api/ws-ticket", {});
    if (gen !== this.wsGen) return;
    if (!t.data) {
      if (t.status !== 401 && t.status !== 403) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          if (gen === this.wsGen && !this.authNeeded) this.connect();
        }, 3000);
      }
      return;
    }
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws?app=${encodeURIComponent(this.app)}&ticket=${encodeURIComponent(t.data.ticket)}`);
    this.ws = ws;
    ws.onopen = () => { if (gen === this.wsGen) { this.connected = true; this.notify(); } };
    ws.onclose = ev => {
      if (gen !== this.wsGen) return;
      this.connected = false; this.notify();
      if (ev.code === 4401 || ev.code === 4403) {
        this.endSession(ev.code === 4403);
        this.toast(ev.code === 4401 ? "Signed out: sign in again" : `No role for ${this.app} any more`, "bad");
        return;
      }
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        if (gen === this.wsGen && !this.authNeeded) void this.load({ connect: true });
      }, 1500);
    };
    ws.onmessage = ev => {
      if (gen !== this.wsGen) return;
      let msg: { app?: string; type?: string; mode?: Mode; delta?: ObsDelta; clock?: ClockInfo };
      try {
        msg = JSON.parse(String(ev.data)) as typeof msg;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.app !== undefined && msg.app !== this.app) return;
      if (msg.type === "delta" && msg.mode === this.mode && msg.delta) this.applyDelta(msg.delta);
      else if (msg.type === "clock" && this.sync.phase === "Live" && msg.clock) { this.clock = msg.clock; this.notify(); }
      else if (msg.type === "mode" && msg.mode) { if (msg.mode !== this.mode) { this.applyModeChange(msg.mode, true); this.load(); } }
    };
  }

  async control(cmd: ControlCommand, opts: { quiet?: boolean; app?: string } = {}): Promise<ControlResult> {
    return this.controlRaw(cmd as unknown as Record<string, unknown>, opts);
  }

  async controlRaw(cmd: Record<string, unknown>, opts: { quiet?: boolean; app?: string } = {}): Promise<ControlResult> {
    let r: ControlResult;
    const appQ = opts.app && opts.app !== this.app ? `?app=${encodeURIComponent(opts.app)}` : "";
    try {
      r = await this.api(`/api/control${appQ}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cmd) }).then(x => x.json() as Promise<ControlResult>);
    } catch (e) {
      r = { ok: false, error: e instanceof AuthError ? "Token required" : (e as Error).message };
    }
    if (!r.ok && r.error && !opts.quiet) this.toast(r.error, "bad");
    return r;
  }

  // spec/consoleNavigation.md, "A mode change clears the subject and the picks"
  /** Switches the data mode on the server, then applies the generated `switchMode`. */
  async setMode(mode: Mode) {
    if (!canSwitchMode(this.nav(), navMode(mode))) return;
    let r: { ok: boolean; error?: string };
    try {
      r = await this.api("/api/mode", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }) }).then(x => x.json());
    } catch (e) { r = { ok: false, error: (e as Error).message }; }
    if (!r.ok) { this.toast(r.error ?? "could not switch mode", "bad"); return; }
    if (this.mode === mode) return;
    this.applyModeChange(mode, false);
    await this.load();
  }

  /** Moves the store to a data mode with the generated `switchMode` (this viewer's switch) or `receiveModeChange` (the server's announcement). */
  private applyModeChange(mode: Mode, received: boolean) {
    const nav = this.nav(), target = navMode(mode), had = !!this.ui.focus;
    const allowed = received ? canReceiveModeChange(nav, target) : canSwitchMode(nav, target);
    if (!allowed) return;
    const next = received ? receiveModeChange(nav, target) : switchMode(nav, target);
    this.mode = mode;
    this.commitNav(next);
    if (had) this.pushHash(null);
  }

  member(id: string) { return this.fetch<MemberDetail>(`/api/member/${encodeURIComponent(id)}${this.memberAppParam(id)}`); }
  canCheckAge(member: ObsMember): boolean {
    const app = member.sourceApp ?? this.app;
    const grants = this.me?.grants;
    const roles = grants ? scopedGrants(grants, app, true).map(g => g.role) : app === this.app ? this.me?.roles ?? [] : [];
    return staffAgeCheckOffered(this.mode === "real", teenFriendApp(app),
      staffStepAdmitted("VerifyMember", app, roles, []), this.canAct(), member.joined);
  }
  recordAgeCheck(member: ObsMember, result: "pass" | "fail", expectedAgeVersion: string) {
    const app = member.sourceApp ?? this.app;
    return this.fetch<{ ok: boolean }>(`/api/staff/members/${encodeURIComponent(member.id)}/verify?app=${encodeURIComponent(app)}`, {
      check: "age", result, expectedAgeVersion, note: "Staff reviewed this member’s age on this app.",
    });
  }
  timeline(id: string) { return this.fetch<MemberTimeline>(`/api/member/${encodeURIComponent(id)}/timeline${this.memberAppParam(id)}`); }
  /** The member's domain panel(s): dating preferences behind a reveal and business roles/introductions. */
  memberApp(id: string) { return this.fetch<AppProfile360>(`/api/member/${encodeURIComponent(id)}/app${this.memberAppParam(id)}`); }
  /** Dating photos: admin or safety, a typed reason, verified adults only. */
  photos(id: string, reason: string) { return this.fetch<{ ok: boolean; photos?: MemberPhoto[]; error?: string }>(`/api/member/${encodeURIComponent(id)}/photos${this.memberAppParam(id)}`, { reason }); }
  opportunity(id: string) { return this.fetch<OpportunityDetail>(`/api/opportunity/${encodeURIComponent(id)}${this.oppAppParam(id)}`); }
  reviewPlanPreview(id: string, revision: number) {
    const src = this.opps.get(id)?.sourceApp;
    const appQ = src && src !== this.app ? `&app=${encodeURIComponent(src)}` : "";
    return this.fetch<{ ok: true; preview: StaffPlanPreview }>(`/api/review/${encodeURIComponent(id)}/plan?revision=${revision}${appQ}`);
  }
  reviewProbes(id: string, revision: number) {
    const src = this.opps.get(id)?.sourceApp;
    const appQ = src && src !== this.app ? `&app=${encodeURIComponent(src)}` : "";
    return this.fetch<{ ok: true; preview: StaffProbePreview }>(`/api/review/${encodeURIComponent(id)}/probes?revision=${revision}${appQ}`);
  }
  judgedReviews(since?: number) { return this.fetch<{ ok?: boolean; items?: JudgedReviewRow[]; reviews?: JudgedReviewRow[]; error?: string }>(since !== undefined ? `/api/staff/review/judged?since=${since}` : "/api/staff/review/judged"); }
  stopApprovedReview(id: string, revision: number, reason: string) { return this.fetch<ControlResult>(`/api/staff/review/${encodeURIComponent(id)}/stop`, { revision, reason }); }
  async teenIntrosSwitch(on: boolean, reason?: string) {
    const r = await this.fetch<ControlResult>("/api/staff/teen-intros", { on, ...(reason ? { reason } : {}) });
    if (r.data?.ok !== false && r.status === 200) {
      this.teenIntrosStopped = !on;
      this.notify();
    }
    return r;
  }
  staffCities(city?: string) { return this.fetch<{ ok?: boolean; cities?: CityOpsRow[]; error?: string }>(city ? `/api/staff/ops/cities?city=${encodeURIComponent(city)}` : "/api/staff/ops/cities"); }
  staffVenues(city?: string, status?: string) {
    const p = new URLSearchParams();
    if (city && city !== "all") p.set("city", city);
    if (status && status !== "all") p.set("status", status);
    return this.fetch<{ ok?: boolean; venues?: ObsVenue[]; error?: string }>(`/api/staff/venues${p.size ? `?${p}` : ""}`);
  }
  updateVenueStatus(id: string, status: string, reason?: string) {
    return this.fetch<ControlResult>(`/api/staff/venues/${encodeURIComponent(id)}/status`, { status, ...(reason ? { reason } : {}) });
  }
  staffExternalEvents(city?: string, status?: string) {
    const p = new URLSearchParams();
    if (city && city !== "all") p.set("city", city);
    if (status && status !== "all") p.set("status", status);
    return this.fetch<{ ok?: boolean; events?: ExternalEventRow[]; error?: string }>(`/api/staff/external-events${p.size ? `?${p}` : ""}`);
  }
  async reviewExternalEvent(event: ExternalEventRow, action: "approve" | "reject" | "publish", approveHeldPacket?: string): Promise<EventReviewResult> {
    try {
      const r = await this.api(`/api/staff/external-events/${encodeURIComponent(event.id)}/review`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: action === "reject" ? "reject" : "approve", publish: action === "publish",
          expectedUpdatedAt: event.updatedAt, approveHeldPacket, reason: `Console event ${action}`,
        }),
      });
      const reply = await r.json() as {
        ok?: boolean; reason?: string; error?: string; heldPacket?: string; publishError?: string; event?: ExternalEventRow;
      };
      if (r.status === 403 && reply.reason === "review_held" && action !== "reject" && typeof reply.heldPacket === "string" && reply.heldPacket) {
        return { state: "held", packet: reply.heldPacket };
      }
      if (r.ok && reply.ok && !reply.publishError && reply.event?.id === event.id) {
        if (action === "reject" && reply.event.status === "cancelled") return { state: "rejected" };
        if (reply.event.reviewApproved) {
          if (reply.event.status === "published" || reply.event.status === "active") return { state: "published" };
          if (action === "approve") return { state: "approved" };
        }
      }
      return { state: "failed", reason: reply.publishError ?? reply.reason ?? reply.error ?? "Event change unconfirmed" };
    } catch {
      return { state: "failed", reason: "Event change unconfirmed" };
    }
  }
  analyticsFunnel(params: { city?: string; desireLane?: string; channel?: string; fromMs?: number; toMs?: number } = {}, signal?: AbortSignal) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== "all") p.set(k, String(v));
    return this.fetch<FunnelResult>(`/api/analytics/funnel${p.size ? `?${p}` : ""}`, undefined, signal);
  }
  analyticsCohorts(params: { city?: string; desireLane?: string; channel?: string } = {}, signal?: AbortSignal) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== "all") p.set(k, String(v));
    return this.fetch<CohortMatrix>(`/api/analytics/cohorts${p.size ? `?${p}` : ""}`, undefined, signal);
  }
  analyticsTimeseries(granularity: "hour" | "day" | "week" = "day", params: { city?: string; desireLane?: string; channel?: string } = {}, signal?: AbortSignal) {
    const p = new URLSearchParams({ granularity });
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== "all") p.set(k, String(v));
    return this.fetch<AnalyticsTimeseriesResponse>(`/api/analytics/timeseries?${p}`, undefined, signal);
  }
  analyticsHeatmap(params: { city?: string; channel?: string } = {}, signal?: AbortSignal) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== "all") p.set(k, String(v));
    return this.fetch<OutreachHeatmap>(`/api/analytics/heatmap${p.size ? `?${p}` : ""}`, undefined, signal);
  }
  analyticsAnomalies(paramsOrSignal?: { city?: string } | AbortSignal, signal?: AbortSignal) {
    const isSig = paramsOrSignal instanceof AbortSignal;
    const params = isSig ? {} : (paramsOrSignal ?? {});
    const sig = isSig ? paramsOrSignal : signal;
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== "all") p.set(k, String(v));
    return this.fetch<AnalyticsAnomaliesResponse>(`/api/analytics/anomalies${p.size ? `?${p}` : ""}`, undefined, sig);
  }
  analyticsSlice(body: (SliceQuery & { format?: "json" }) | { sql: string; format?: "json" }, signal?: AbortSignal) {
    return this.fetch<SliceResult & Partial<SqlSliceResponse>>("/api/analytics/slice", body, signal);
  }
  async analyticsSliceCsv(body: Record<string, unknown>): Promise<{ csv?: string; error?: string }> {
    try {
      const r = await this.api("/api/analytics/slice", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, format: "csv" }) });
      if (!r.ok) {
        const j = await r.json().catch(() => ({})) as { error?: string };
        return { error: j.error ?? `HTTP ${r.status}` };
      }
      return { csv: await r.text() };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }
  trajectories(params: { kind?: string; status?: string; flag?: string; entityId?: string; limit?: number } = {}, signal?: AbortSignal) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== "all") p.set(k, String(v));
    return this.fetch<TrajectoriesListResponse>(`/api/trajectories${p.size ? `?${p}` : ""}`, undefined, signal);
  }
  trajectoryDetail(traceId: string, signal: AbortSignal, grant?: RevealGrant) {
    const query = grant ? `?decrypt=1&memberId=${encodeURIComponent(grant.memberId)}` : this.mode === "game" ? "?decrypt=1" : "";
    return this.fetch<TrajectoryDetailResponse>(`/api/trajectories/${encodeURIComponent(traceId)}${query}`, undefined, signal);
  }
  mockManifest(signal?: AbortSignal) { return this.fetch<EmulatorManifestResponse>("/api/mocks/manifest", undefined, signal); }
  mockTraffic(params: { service?: string; status?: string; limit?: number } = {}, signal?: AbortSignal) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== "all") p.set(k, String(v));
    return this.fetch<MockTrafficResponse>(`/api/mocks/traffic${p.size ? `?${p}` : ""}`, undefined, signal);
  }
  mockChaos(signal?: AbortSignal) { return this.fetch<{ ok?: boolean; rules: MockChaosRule[] }>("/api/mocks/chaos", undefined, signal); }
  addMockChaos(rule: Omit<MockChaosRule, "id"> & { id?: string }) { return this.fetch<{ ok?: boolean; rule?: MockChaosRule; rules?: MockChaosRule[]; error?: string }>("/api/mocks/chaos", rule); }
  async deleteMockChaos(id: string): Promise<Fetched<{ ok?: boolean; rules?: MockChaosRule[] }>> {
    try {
      const r = await this.api(`/api/mocks/chaos/${encodeURIComponent(id)}`, { method: "DELETE" });
      const j = await r.json().catch(() => ({})) as { ok?: boolean; rules?: MockChaosRule[]; error?: string };
      return r.ok ? { data: j, status: 200 } : { status: r.status, error: j.error ?? `HTTP ${r.status}` };
    } catch (e) {
      return { status: 0, error: (e as Error).message };
    }
  }
  mockControlRequests(params: { path?: string; method?: string; namespace?: string; limit?: number } = {}, signal?: AbortSignal) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== "all") p.set(k, String(v));
    return this.fetch<{ ok?: boolean; total?: number; requests?: EmulateControlRequestEntry[]; baseUrl?: string }>(`/api/mocks/control/requests${p.size ? `?${p}` : ""}`, undefined, signal);
  }
  mockControlState(params: { service?: string; namespace?: string; all?: boolean } = {}, signal?: AbortSignal) {
    const p = new URLSearchParams();
    if (params.service && params.service !== "all") p.set("service", params.service);
    if (params.namespace) p.set("namespace", params.namespace);
    if (params.all) p.set("all", "1");
    return this.fetch<{ ok?: boolean; namespace?: string; state?: unknown; namespaces?: Record<string, unknown>; baseUrl?: string }>(`/api/mocks/control/state${p.size ? `?${p}` : ""}`, undefined, signal);
  }
  mockControlFaults(namespace?: string, signal?: AbortSignal) {
    const qs = namespace ? `?namespace=${encodeURIComponent(namespace)}` : "";
    return this.fetch<{ ok?: boolean; armed?: EmulateControlFault[] }>(`/api/mocks/control/fault${qs}`, undefined, signal);
  }
  armMockControlFault(body: Record<string, unknown>) {
    return this.fetch<{ ok?: boolean; armed?: EmulateControlFault[]; chaosRules?: MockChaosRule[]; error?: string }>("/api/mocks/control/fault", body);
  }
  async clearMockControlFaults(opts?: string | { namespace?: string; id?: string }): Promise<Fetched<{ ok?: boolean; armed?: EmulateControlFault[]; chaosRules?: MockChaosRule[] }>> {
    try {
      const p = new URLSearchParams();
      if (typeof opts === "string") {
        if (opts) p.set("namespace", opts);
      } else if (opts) {
        if (opts.namespace) p.set("namespace", opts.namespace);
        if (opts.id) p.set("id", opts.id);
      }
      const qs = p.size ? `?${p}` : "";
      const r = await this.api(`/api/mocks/control/fault${qs}`, { method: "DELETE" });
      const j = await r.json().catch(() => ({})) as { ok?: boolean; armed?: EmulateControlFault[]; chaosRules?: MockChaosRule[]; error?: string };
      return r.ok ? { data: j, status: 200 } : { status: r.status, error: j.error ?? `HTTP ${r.status}` };
    } catch (e) {
      return { status: 0, error: (e as Error).message };
    }
  }
  resetMockControl(body: { namespace?: string; all?: boolean } = { all: true }) {
    return this.fetch<{ ok?: boolean; reset?: boolean; namespace?: string; error?: string }>("/api/mocks/control/reset", body);
  }
  mockControlCitizens(params: { city?: string; archetype?: string; converted?: string; q?: string; limit?: number } = {}, signal?: AbortSignal) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== "all") p.set(k, String(v));
    return this.fetch<EmulateControlCitizensResponse>(`/api/mocks/control/citizens${p.size ? `?${p}` : ""}`, undefined, signal);
  }
  mockControlCitizen(id: string, signal?: AbortSignal) {
    return this.fetch<{ ok?: boolean; citizen?: EmulateControlCitizen; baseUrl?: string }>(`/api/mocks/control/citizens/${encodeURIComponent(id)}`, undefined, signal);
  }
  tickMockCitizens(body: { advanceMs?: number; hours?: number; nowMs?: number } = {}) {
    return this.fetch<{ ok?: boolean; executedCount?: number; executed?: unknown[]; nowMs?: number; error?: string }>("/api/mocks/control/citizens/tick", body);
  }
  triggerMockCitizen(id: string, body: { action: string; text?: string; slug?: string; memberId?: string }) {
    return this.fetch<{ ok?: boolean; citizen?: EmulateControlCitizen; error?: string }>(`/api/mocks/control/citizens/${encodeURIComponent(id)}/trigger`, body);
  }
  safety() { return this.fetch<SafetyInfo>(this.withDomains("/api/safety")); }
  safetyAction(a: SafetyAction) {
    const targetApp = "memberId" in a ? this.members.get(a.memberId)?.sourceApp : undefined;
    const appQ = targetApp && targetApp !== this.app ? `?app=${encodeURIComponent(targetApp)}` : "";
    return this.fetch<ControlResult>(`/api/safety${appQ}`, a);
  }
  held(queue: HeldQueue) { return this.fetch<{ ok: boolean; items?: HeldText[]; code?: string; error?: string }>(`/api/held?queue=${queue}`); }
  async heldPhoto(id:string,reason:string):Promise<{blob?:Blob;error?:string}>{
    try{
      const r=await this.api(`/api/held/${encodeURIComponent(id)}/photo`,{headers:{"x-network-reason":reason}});
      if(!r.ok)return {error:"The selected photo could not load. Try again or reject it."};
      const blob=await r.blob();
      return ["image/jpeg","image/png","image/webp"].includes(blob.type)&&blob.size>0?{blob}:{error:"The selected photo could not be verified. You can still reject it."};
    }catch{return {error:"The selected photo could not load. Try again or reject it."};}
  }
  heldDecision(queue: HeldQueue, id: string, decision: "release" | "reject", reason: string, photoReviewed?:boolean) { return this.fetch<ControlResult>("/api/held", { queue, id, decision, reason, ...(photoReviewed?{photoReviewed}:{}) }); }
  async config() {
    const r = await this.fetch<ConfigInfo>("/api/config");
    if (r.data?.teenIntrosStopped !== undefined && this.teenIntrosStopped !== Boolean(r.data.teenIntrosStopped)) {
      this.teenIntrosStopped = Boolean(r.data.teenIntrosStopped);
      this.notify();
    }
    return r;
  }
  /** The cost panel (real mode; analyst or admin): src/ops.ts. */
  cost() { return this.fetch<import("../src/ops.ts").CostSummary & { ok: boolean }>("/api/ops/cost"); }
  /** The weekly bias monitor reports (real mode; admin or analyst). */
  bias() { return this.fetch<{ ok: boolean; reports?: BiasReportView[]; error?: string }>("/api/bias"); }
  corporationOverview(signal?: AbortSignal) { return this.fetch<CorporationOverview>("/api/corporation/overview", undefined, signal); }
  corporationCycle(body: { city?: string; activeMau?: number; includeTier2Proposal?: boolean } = {}) {
    return this.fetch<CorporationCycleResponse>("/api/corporation/cycle", body);
  }
  corporationEvolutionSignoff(body: { proposalId: string; decision: "approve" | "reject"; reason: string; reviewer?: string }) {
    return this.fetch<CorporationMutationResponse>("/api/corporation/evolution/signoff", body);
  }
  corporationFlywheelShred(body: { memberId?: string; keyId?: string; reason?: string }) {
    return this.fetch<CorporationMutationResponse>("/api/corporation/flywheel/shred", body);
  }
  corporationTreasuryVote(body: {
    proposalId: string;
    voterId: string;
    voterAge: number;
    tenureDays: number;
    hasVerifiedIrlOrWork: boolean;
    delegatedVoteBps: number;
    choice: "for" | "against" | "abstain";
  }) {
    return this.fetch<CorporationMutationResponse>("/api/corporation/treasury/vote", body);
  }
  setCorporationOpen(open: boolean) {
    if (this.ui.corporationOpen === open) return;
    this.setUI({ corporationOpen: open });
  }
  audit(q: { limit?: number; actor?: string; targetId?: string } = {}) {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]));
    return this.fetch<{ sink: string; entries: AuditEntry[] }>(`/api/audit?${p}`);
  }
  search(q: string) { return this.fetch<SearchHit[]>(this.withDomains(`/api/search?q=${encodeURIComponent(q)}`)); }
  runDiff(a: string, b: string) { return this.fetch<RunDiff>(`/api/runs/diff?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`); }
  lab() { return this.fetch<{ enabled: boolean; running: number; runs: LabRun[] }>("/api/lab"); }
  appsHealth() { return this.fetch<{ mode: Mode; apps: AppHealth[] }>("/api/apps/health"); }
  venues(city?: City) { return this.fetch<{ city: string; venues: ObsVenue[] }>(city ? `/api/venues?city=${encodeURIComponent(city)}` : "/api/venues"); }
  private async loadVenues(generation: number) {
    const v = await this.venues();
    if (this.authNeeded || generation !== this.sync.generation) return;
    if (v.data?.venues) { this.venuesList = v.data.venues; this.notify(); }
  }
  setCity(city: City | "all") {
    this.selectedCity = city;
    if (this.ui.filters.borough !== "all" && !this.zones().includes(this.ui.filters.borough)) {
      this.setFilters({ borough: "all" });
      return;
    }
    this.notify();
  }
  activeCity(): City {
    if (this.selectedCity !== "all") return this.selectedCity;
    const counts = new Map<City, number>();
    for (const m of this.members.values()) if (isCity(m.city)) counts.set(m.city, (counts.get(m.city) ?? 0) + 1);
    let best: City = "nyc", bestN = 0;
    for (const [c, n] of counts) if (n > bestN) { best = c; bestN = n; }
    return best;
  }
  activeTz(): string {
    const c = this.activeCity();
    return getCity(c)?.tz ?? CITY_TZ[c] ?? CITY_TZ.nyc;
  }
  zones(): string[] {
    if (this.selectedCity !== "all") return zonesForCity(this.selectedCity);
    const present = new Set<City>();
    for (const m of this.members.values()) if (isCity(m.city)) present.add(m.city);
    if (present.size === 1) return zonesForCity([...present][0]!);
    return BOROUGHS;
  }
  findPerson(memberId: string, app = this.app) { return this.fetch<{ personId: string }>(`/api/person/lookup?app=${encodeURIComponent(app)}&member=${encodeURIComponent(memberId)}`); }
  person(id: string) { return this.fetch<PersonSummary>(`/api/person/${encodeURIComponent(id)}`); }
  openPersonApp(id: string, app: string, reason: string) { return this.fetch<PersonAppPanel>(`/api/person/${encodeURIComponent(id)}/open`, { app, reason }); }

  /** Apps this person may open, in switcher order, with their names. */
  apps(): ConsoleApp[] {
    const info = this.me?.appInfo ?? [];
    const mine = this.me?.apps ?? APP_ORDER;
    return info.filter(a => mine.includes(a.id));
  }
  appInfo(app = this.app): ConsoleApp | undefined { return this.me?.appInfo?.find(a => a.id === app); }
  /** Review reason codes for the current app (keys 1-8), from the server's list. */
  reasons(): [string, string][] {
    const r = this.appInfo()?.reasons;
    return r?.length ? r.map(x => [x.code, x.label]) : REVIEW_REASONS;
  }
  /** Switch the app: every panel reloads for it. "all": the health of every app. */
  // spec/consoleNavigation.md, "The app switcher opens one app or the all-apps page"
  setApp(app: string, opts: { keepHash?: boolean } = {}) {
    const nav = this.nav();
    if (app === "all") {
      if (!canOpenAllApps(nav)) return;
      this.commitNav(openAllApps(nav));
      this.replaceHash();
      return;
    }
    if (!canSelectApp(nav)) return;
    const changed = this.changeView(app, this.mode);
    this.commitNav(selectApp(nav, !changed));
    if (changed) { this.connect(); this.load(); }
    if (!opts.keepHash) this.replaceHash();
  }
  // spec/consoleNavigation.md, "Only a cross-app viewer in real mode opens one person across apps"
  /** The cross-app person view (cross_app_safety or admin; the server checks). */
  openPerson(id: string) {
    const nav = this.nav();
    if (!canOpenPerson(nav)) return;
    this.commitNav(openNavPerson(nav), { person: id });
    this.replaceHash();
  }
  /** Leaves the person view for the all-apps page: the generated `closePerson`. */
  closePage() {
    const nav = this.nav();
    if (!canClosePerson(nav)) return;
    this.commitNav(closePerson(nav));
    this.replaceHash();
  }
  private replaceHash() {
    const h = this.page.kind === "person" ? `#p=${encodeURIComponent(this.page.id)}` : this.page.kind === "all" ? "#a=all" : hashOf(this.ui.focus, this.app, this.ui.filters.domains);
    try { history.replaceState(history.state, "", location.pathname + location.search + h); } catch { return; }
  }
  labRun(req: LabRequest) { return this.fetch<{ ok: boolean; run: LabRun }>("/api/lab/run", req); }

  /** The caller holds one of these roles; admin passes every check (server rule). False until /api/me answers. */
  can(...roles: StaffRole[]): boolean {
    if (!this.me) return false;
    const { grants, roles: held } = this.me;
    return allowedByRole(grants ? scopedGrants(grants, this.app, this.mode === "real").map(g => g.role) : held, roles);
  }
  /** The roles held for the current app (the top bar). */
  rolesHere(): string[] {
    return [...new Set(this.me?.grants?.filter(x => x.app === "*" || x.app === this.app).map(x => x.role) ?? this.me?.roles ?? [])];
  }
  isAdmin() { return this.can(); }
  /** Game controls (play, step, propose, take over, god): the simulation lab is for reviewers and safety staff. */
  canSim() { return this.can("reviewer", "safety", "engineer"); }
  realOnly() { return !!(this.me?.realOnly || this.env?.realOnly); }
  async loadReveals() {
    const { generation } = this.sync;
    const epoch = this.revealEpoch;
    const r = await this.fetch<RevealGrant[]>(this.withDomains("/api/reveal"));
    if (generation !== this.sync.generation || epoch !== this.revealEpoch || !r.data) return;
    this.reveals = r.data;
    this.notify();
  }
  revealFor(memberId: string): RevealGrant | undefined { return this.reveals.find(g => g.memberId === memberId && g.until > Date.now()); }
  /** End a reveal before its time (audited). */
  async unreveal(memberId: string): Promise<boolean> {
    const { generation } = this.sync;
    const src = this.members.get(memberId)?.sourceApp;
    const appQ = src && src !== this.app ? `&app=${encodeURIComponent(src)}` : "";
    try {
      const res = await this.api(`/api/reveal?memberId=${encodeURIComponent(memberId)}${appQ}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        const j = await res.json().catch(() => ({})) as { error?: string };
        this.toast(j.error ?? `HTTP ${res.status}`, "bad");
        return false;
      }
    } catch (e) {
      this.toast((e as Error).message, "bad");
      return false;
    }
    if (generation !== this.sync.generation) return false;
    this.revealEpoch++;
    this.reveals = this.reveals.filter(g => g.memberId !== memberId);
    this.notify();
    return true;
  }
  async reveal(memberId: string, reason: string, minutes: number): Promise<boolean> {
    const { generation } = this.sync;
    const r = await this.fetch<RevealGrant & { ok: boolean }>(`/api/reveal${this.memberAppParam(memberId)}`, { memberId, reason, minutes });
    if (!r.data) { this.toast(r.error, "bad"); return false; }
    if (this.authNeeded || generation !== this.sync.generation) return false;
    this.revealEpoch++;
    this.reveals = [...this.reveals.filter(g => g.memberId !== memberId), r.data];
    this.toast(`Revealed for ${minutes} min · logged`, "info");
    return true;
  }

  /** The console navigation state of the store, for the generated consoleNavigation guards and transitions. */
  nav(): ConsoleNav {
    const me = this.me;
    const appsHeld = me ? (me.apps ?? APP_ORDER).length : 0;
    const crossApp = !!me?.crossApp;
    const mode = navMode(this.mode);
    const page: ConsolePage = this.page.kind === "all" ? "AllAppsPage" : this.page.kind === "person" ? "PersonPage" : "AppPage";
    const subject = subjectOf(this.ui.focus);
    let reviewItems = this.canReadJudged();
    for (const o of this.opps.values()) if (o.state === "IN_REVIEW" && o.review?.exceptionReason) { reviewItems = true; break; }
    const base: ConsoleNav = {
      page: me ? pageForViewer(page, appsHeld, crossApp, mode) : page,
      stage: this.ui.view === "graph" ? "GraphStage" : "MapStage",
      subject,
      depth: subject === "Overview" ? 0 : Math.min(maxFocusHistory, this.focusHistory.length),
      wantedTab: NAV_TAB[this.ui.drawer],
      drawerOpen: this.ui.drawerOpen,
      popoverOpen: !!this.ui.popover,
      queryChars: queryClass(this.ui.query.trim().length),
      picks: Math.min(maxPicks, this.ui.picks.length),
      viewer: {
        known: !!me, mode, appsHeld, crossApp, admin: !!me && this.isAdmin(), analyst: this.can("analyst"), simRole: this.canSim(), safety: this.can("safety"), realOnly: this.realOnly(),
      },
      queues: initialNav.queues,
    };
    return canReceiveQueues(base) ? receiveQueues(base, reviewItems, this.requests.length > 0 || this.network?.kind === "consent") : base;
  }

  /**
   * Writes a generated navigation state back to the store: the page, the stage, the drawer, the popover, the search text, the picks, and the focus with its history.
   * `focus` is the subject that the new state names, and `history` is the list that its depth counts from the end.
   */
  private commitNav(next: ConsoleNav, opts: { focus?: Focus; history?: Focus[]; person?: string } = {}) {
    this.appBackTarget = undefined;
    const before = this.nav();
    const patch: Partial<UIState> = {};
    const view = next.stage === "GraphStage" ? "graph" : "map";
    if (view !== this.ui.view) patch.view = view;
    if (STORE_TAB[next.wantedTab] !== this.ui.drawer) patch.drawer = STORE_TAB[next.wantedTab];
    if (next.drawerOpen !== this.ui.drawerOpen) patch.drawerOpen = next.drawerOpen;
    if (!next.popoverOpen && this.ui.popover) patch.popover = null;
    if (next.queryChars === 0 && this.ui.query) patch.query = "";
    if (next.picks === 0 && this.ui.picks.length) patch.picks = [];
    const focus = next.subject === "Overview" ? null : opts.focus ?? this.ui.focus;
    if (!sameFocus(focus, this.ui.focus)) patch.focus = focus;
    this.focusHistory = next.depth > 0 ? (opts.history ?? this.focusHistory).slice(-next.depth) : [];
    if (next.page !== before.page || opts.person !== undefined) {
      if (next.page === "AllAppsPage") this.page = { kind: "all" };
      else if (next.page === "AppPage") this.page = { kind: "app" };
      else if (next.page === "PersonPage") this.page = { kind: "person", id: opts.person ?? (this.page.kind === "person" ? this.page.id : "") };
    }
    this.setUI(patch);
  }

  // spec/consoleNavigation.md, "Focus on a new subject keeps the last one in a short history"
  /** Enter a focus: the generated `focusOn` (or `replaceFocus` with `replace`). The previous one goes on the history (max 20); the URL hash follows. */
  focus(f: Focus, opts: { replace?: boolean } = {}) {
    if (!f) { this.clearFocus(); return; }
    const cur = this.ui.focus;
    if (sameFocus(cur, f)) return;
    const nav = this.nav(), target = subjectOf(f);
    if (opts.replace) {
      if (!canReplaceFocus(nav, target)) return;
      this.commitNav(replaceFocus(nav, target), { focus: f });
      try { history.replaceState(history.state, "", location.pathname + location.search + hashOf(f, this.app, this.ui.filters.domains)); } catch { return; }
      return;
    }
    if (!canFocusOn(nav, target, false)) return;
    this.commitNav(focusOn(nav, target, false), { focus: f, history: cur ? [...this.focusHistory, cur] : this.focusHistory });
    this.pushHash(f);
  }
  // spec/consoleNavigation.md, "Search offers names and places from two characters and ids from three"
  /** Open a search hit: the generated `pickHit` focuses the subject, keeps the last one on the history and clears the search. */
  pickHit(f: NonNullable<Focus>) {
    const cur = this.ui.focus;
    const nav = this.nav(), target = subjectOf(f), same = sameFocus(cur, f);
    if (!canPickHit(nav, target, same)) return;
    this.commitNav(pickHit(nav, target, same), { focus: f, history: cur && !same ? [...this.focusHistory, cur] : this.focusHistory });
    if (!same) this.pushHash(f);
  }
  // spec/consoleNavigation.md, "Back returns to the last subject and clear returns to the overview"
  /** Return to the previous focus: the generated `goBack`. Uses the browser history when this page pushed the entry. */
  back() {
    const prev = this.focusHistory.at(-1) ?? null;
    const nav = this.nav();
    if (!prev || !canGoBack(nav, subjectOf(prev))) return;
    if (this.readBrowserFocusDepth() > 0) {
      if (this.appBackTarget) return;
      this.appBackTarget = prev;
      try { history.back(); } catch { this.appBackTarget = undefined; }
      return;
    }
    this.commitNav(goBack(nav, subjectOf(prev)), { focus: prev, history: this.focusHistory.slice(0, -1) });
    try {
      history.replaceState({ obsDepth: 0 }, "", location.pathname + location.search + hashOf(prev, this.app, this.ui.filters.domains));
      this.browserFocusDepth = 0;
    } catch { return; }
  }
  /** Back to the overview: the generated `clearFocus`. */
  clearFocus() {
    const nav = this.nav();
    if (!canClearFocus(nav)) { this.focusHistory = []; return; }
    this.commitNav(clearNavFocus(nav));
    this.pushHash(null);
  }
  private readBrowserFocusDepth() {
    return (history.state as { obsDepth?: number } | null)?.obsDepth ?? 0;
  }
  private writeBrowserFocusDepth(depth: number) {
    try {
      const state = history.state as Record<string, unknown> | null;
      history.replaceState({ ...(state && typeof state === "object" ? state : {}), obsDepth: depth }, "", location.pathname + location.search + location.hash);
    } catch { return; }
  }
  private pushHash(f: Focus) {
    try {
      const rawDepth = (history.state as { obsDepth?: number } | null)?.obsDepth;
      const depth = (typeof rawDepth === "number" ? rawDepth : this.browserFocusDepth) + 1;
      history.pushState({ obsDepth: depth }, "", location.pathname + location.search + hashOf(f, this.app, this.ui.filters.domains));
      this.browserFocusDepth = depth;
    } catch { return; }
  }
  private onPopState() {
    const appBackTarget = this.appBackTarget;
    this.appBackTarget = undefined;
    const rawDepth = (history.state as { obsDepth?: number } | null)?.obsDepth;
    const depth = typeof rawDepth === "number" ? rawDepth : this.browserFocusDepth + 1;
    if (typeof rawDepth !== "number") this.writeBrowserFocusDepth(depth);
    const stepsBack = this.browserFocusDepth - depth;
    this.browserFocusDepth = depth;
    const page = parsePage(), app = parseApp();
    const popped = parseHash();
    // The snapshot can prune a subject from the inspector history without removing
    // its browser entry. Follow the console's Back through those stale entries.
    if (appBackTarget && page.kind === "app" && this.page.kind === "app" && this.app === app &&
        popped && !this.focusExists(popped) && this.focusExists(appBackTarget) &&
        sameFocus(appBackTarget, this.focusHistory.at(-1) ?? null) &&
        depth > 0) {
      this.appBackTarget = appBackTarget;
      try { history.back(); } catch { this.appBackTarget = undefined; }
      return;
    }
    if (page.kind === "all") { if (this.page.kind !== "all") this.setApp("all"); return; }
    if (page.kind === "person") { if (this.page.kind !== "person" || this.page.id !== page.id) this.openPerson(page.id); return; }
    if (this.page.kind !== "app" || app !== this.app) {
      this.setApp(app, { keepHash: popped?.kind === "neighborhood" });
    }
    const f = parseHash();
    if (sameFocus(f, this.ui.focus)) return;
    const nav = this.nav();
    if (!f || !this.focusExists(f)) { if (canClearFocus(nav)) this.commitNav(clearNavFocus(nav)); return; }
    const top = this.focusHistory.at(-1) ?? null;
    if (stepsBack >= 0 && top && sameFocus(top, f) && canGoBack(nav, subjectOf(f))) { this.commitNav(goBack(nav, subjectOf(f)), { focus: f, history: this.focusHistory.slice(0, -1) }); return; }
    const cur = this.ui.focus;
    if (!canFocusOn(nav, subjectOf(f), false)) return;
    const next = focusOn(nav, subjectOf(f), false);
    if (stepsBack > 0) {
      const prior = this.focusHistory.slice(0, Math.max(0, this.focusHistory.length - stepsBack));
      this.commitNav({ ...next, depth: prior.length }, { focus: f, history: prior });
      return;
    }
    this.commitNav(next, { focus: f, history: cur ? [...this.focusHistory, cur] : this.focusHistory });
  }
  // spec/consoleNavigation.md, "Escape closes one thing at a time"
  /** Esc does the one step that the generated `pressEscape` takes: close the popover, clear the search, clear the picks or clear the focus. */
  escape() {
    if (this.ui.corporationOpen) {
      this.setUI({ corporationOpen: false });
      return;
    }
    const had = !!this.ui.focus;
    this.commitNav(pressEscape(this.nav()));
    if (had && !this.ui.focus) this.pushHash(null);
  }
  /** Opens or closes the popover: the generated `toggleHelp`. It opens the help. */
  toggleHelp() {
    const next = toggleHelp(this.nav());
    if (next.popoverOpen) this.setUI({ popover: "help" });
    else this.commitNav(next);
  }

  // spec/consoleNavigation.md, "The stage shows the map or the graph"
  /** Shows the map or the graph: the generated `showStage`. */
  showStage(view: UIState["view"]) {
    const nav = this.nav(), target = view === "graph" ? "GraphStage" : "MapStage";
    if (canShowStage(nav, target)) this.commitNav(showStage(nav, target));
  }
  /** The live map or graph (set by the stage while mounted). */
  stage: { focus(id: string): void; flyTo?(lat: number, lng: number): void } | null = null;
  /** A map fly-to waiting for the map to mount (venue links clicked in graph view). */
  pendingFly: { lat: number; lng: number } | null = null;
  /** Shows a venue on the map: the generated `flyToVenue`, which opens the map stage. */
  flyTo(lat: number, lng: number) {
    const nav = this.nav();
    if (!canFlyToVenue(nav)) return;
    if (nav.stage === "MapStage" && this.stage?.flyTo) { this.stage.flyTo(lat, lng); return; }
    this.pendingFly = { lat, lng };
    this.commitNav(flyToVenue(nav));
  }

  // spec/consoleNavigation.md, "Picks exist only for a viewer who plays the simulated world"
  /** Picks or unpicks a member: the generated `togglePick`, for a simulated-world player and never for a minor. */
  togglePick(id: string) {
    const nav = this.nav(), already = this.ui.picks.includes(id), minor = !!this.members.get(id)?.minor;
    if (!canTogglePick(nav, already, minor)) return;
    const next = toggleNavPick(nav, already, minor);
    const picks = [...this.ui.picks.filter(x => x !== id), ...(already ? [] : [id])];
    this.setUI({ picks: next.picks > 0 ? picks.slice(-next.picks) : [] });
  }

  private cache = new Map<string, unknown>();
  private cached<T>(name: string, key: string, f: () => T): T {
    const k = `${name}|${this.tick}|${this.version}|${key}`;
    const hit = this.cache.get(name) as { k: string; v: T } | undefined;
    if (hit && hit.k === k) return hit.v;
    const v = f();
    this.cache.set(name, { k, v });
    return v;
  }

  /** Members in an open (not yet resolved) opportunity: the Network won't double-book them. */
  busy(): Set<string> {
    return this.cached("busy", "", () => {
      const s = new Set<string>();
      for (const o of this.opps.values()) if (OPEN.has(o.state) && o.source !== "shadow") for (const id of o.participants) if (!INACTIVE_PARTICIPANT_STATUS.has(o.status[id]) && !o.booked?.cancelled[id]) s.add(id);
      return s;
    });
  }

  /** Member ids to keep at full opacity on the map and graph; null when nothing is focused or picked. */
  focusSet(): Set<string> | null {
    const f = this.ui.focus, picks = this.ui.picks;
    return this.cached("focusSet", `${focusKey(f)}|${picks.join(",")}|${this.graphTick}`, () => {
      if (!f && !picks.length) return null;
      const s = new Set<string>(picks);
      if (f?.kind === "member") {
        s.add(f.id);
        for (const e of this.edges.values()) { if (e.from === f.id) s.add(e.to); else if (e.to === f.id) s.add(e.from); }
        for (const o of this.opps.values()) if (OPEN.has(o.state) && o.participants.includes(f.id)) for (const id of o.participants) s.add(id);
      } else if (f?.kind === "opportunity") {
        const o = this.opps.get(f.id);
        for (const id of [...(o?.participants ?? []), ...(o?.alternates ?? [])]) s.add(id);
      } else if (f?.kind === "neighborhood") {
        for (const m of this.members.values()) if (m.area === f.id) s.add(m.id);
      }
      return s;
    });
  }

  now() { return this.clock?.now ?? 0; }
  borough(area?: string, city?: City): string | undefined { return zoneOfArea(area, city); }
  rangeStart(): number {
    const now = this.now(), r = this.ui.filters.range;
    return r === "today" ? cityDayStart(now, this.activeCity()) : r === "7d" ? now - 7 * DAY : r === "30d" ? now - 30 * DAY : -Infinity;
  }
  inRange(t: number) { return t >= this.rangeStart(); }
  rangeLabel() { return RANGES.find(r => r[0] === this.ui.filters.range)?.[1] ?? ""; }
  inBorough(m: ObsMember) {
    if (this.selectedCity !== "all" && m.city && m.city !== this.selectedCity) return false;
    const b = this.ui.filters.borough;
    return b === "all" || this.borough(m.area, m.city) === b;
  }
  matchMemberFilter(m: ObsMember) {
    switch (this.ui.filters.members) {
      case "active": return isMemberActive(m);
      case "watch": return m.trust === "watch";
      case "hold": return m.trust === "hold";
      case "minor": return m.minor;
      case "not_joined": return !m.joined;
      default: return true;
    }
  }
  allDomainsSelected() { return DOMAIN_IDS.every(d => this.ui.filters.domains[d]); }
  selectedDomains(): DomainId[] { return DOMAIN_IDS.filter(d => this.ui.filters.domains[d]); }
  memberDomains(m: ObsMember): readonly DomainId[] {
    if (m.domains?.length) return m.domains;
    if (m.sourceApp === "slop") return ["dating"];
    if (m.sourceApp === "peon") return ["business"];
    return ["friendship"];
  }
  oppDomain(o: ObsOpportunity): DomainId {
    return o.domain ?? inferDomainClient({ app: o.sourceApp, category: o.category, generator: o.generator, workIntroChannel: o.workIntroChannel });
  }
  feedDomain(x: ObsFeedItem): DomainId | undefined {
    if (x.domain) return x.domain;
    const o = x.opportunityId ? this.opps.get(x.opportunityId) : undefined;
    if (o) return this.oppDomain(o);
    return undefined;
  }
  requestDomain(r: ObsRequest): DomainId {
    return r.domain ?? inferDomainClient({ category: r.category });
  }
  matchMemberDomain(m: ObsMember) {
    if (this.allDomainsSelected()) return true;
    return this.memberDomains(m).some(d => this.ui.filters.domains[d]);
  }
  matchOppDomain(o: ObsOpportunity) {
    if (this.allDomainsSelected()) return true;
    return this.ui.filters.domains[this.oppDomain(o)];
  }
  matchFeedDomain(x: ObsFeedItem) {
    if (this.allDomainsSelected()) return true;
    const d = this.feedDomain(x);
    if (d) return this.ui.filters.domains[d];
    if (x.members?.length) {
      const ms = x.members.map(id => this.members.get(id)).filter((m): m is ObsMember => !!m);
      if (ms.length) return ms.some(m => this.matchMemberDomain(m));
    }
    return this.ui.filters.domains.friendship;
  }
  matchRequestDomain(r: ObsRequest) {
    if (this.allDomainsSelected()) return true;
    return this.ui.filters.domains[this.requestDomain(r)];
  }
  matchMember(m: ObsMember) { return this.inBorough(m) && this.matchMemberFilter(m) && this.matchMemberDomain(m); }
  /** Global filters on an opportunity. `skip` turns off the filters that do not apply to a panel. */
  matchOpp(o: ObsOpportunity, skip: Partial<Record<FilterKey, boolean>> = {}) {
    const f = this.ui.filters;
    if (!skip.domains && !this.matchOppDomain(o)) return false;
    if (!skip.range && f.range !== "all" && !OPEN.has(o.state)) {
      const heldAt = stateGroupOf(o.state) === "met" ? (o.meetingAt ?? o.updatedAt) : o.updatedAt;
      if (!this.inRange(heldAt)) return false;
    }
    if (!skip.origin && f.origin !== "all" && originOf(o) !== f.origin) return false;
    if (!skip.stateGroup && f.stateGroup !== "all" && stateGroupOf(o.state) !== f.stateGroup) return false;
    if (this.selectedCity !== "all" && o.city && o.city !== this.selectedCity) return false;
    if ((!skip.borough && f.borough !== "all") || (!skip.members && f.members !== "all")) {
      const ms = o.participants.map(id => this.members.get(id)).filter((m): m is ObsMember => !!m);
      if (!skip.borough && f.borough !== "all" && !ms.some(m => this.inBorough(m))) return false;
      if (!skip.members && f.members !== "all" && !ms.some(m => this.matchMemberFilter(m))) return false;
    }
    return true;
  }
  matchFeed(x: ObsFeedItem, skip: Partial<Record<FilterKey, boolean>> = {}) {
    const f = this.ui.filters;
    if (!skip.range && !this.inRange(x.t)) return false;
    if (!skip.domains && !this.matchFeedDomain(x)) return false;
    if (this.selectedCity !== "all" || (!skip.borough && f.borough !== "all") || (!skip.members && f.members !== "all")) {
      const ms = (x.members ?? []).map(id => this.members.get(id)).filter((m): m is ObsMember => !!m);
      if ((this.selectedCity !== "all" || (!skip.borough && f.borough !== "all")) && !ms.some(m => this.inBorough(m))) return false;
      if (!skip.members && f.members !== "all" && !ms.some(m => this.matchMemberFilter(m))) return false;
    }
    if (!skip.origin && f.origin !== "all") {
      const o = x.opportunityId ? this.opps.get(x.opportunityId) : undefined;
      if (!o || originOf(o) !== f.origin) return false;
    }
    return true;
  }

  focusOpp(o: ObsOpportunity) {
    const f = this.ui.focus;
    if (!f) return true;
    if (f.kind === "member") return o.participants.includes(f.id);
    if (f.kind === "opportunity") return o.id === f.id;
    return o.participants.some(id => this.members.get(id)?.area === f.id);
  }
  focusFeed(x: ObsFeedItem) {
    const f = this.ui.focus;
    if (!f) return true;
    if (f.kind === "member") return !!x.members?.includes(f.id);
    if (f.kind === "opportunity") return x.opportunityId === f.id;
    return !!x.members?.some(id => this.members.get(id)?.area === f.id);
  }
  focusRun(r: EngineRunSummary) {
    const f = this.ui.focus;
    if (!f || f.kind === "neighborhood") return true;
    if (f.kind === "opportunity") return this.opps.get(f.id)?.runId === r.id;
    return r.proposalIds.some(id => this.opps.get(id)?.participants.includes(f.id)) || r.top.some(t => t.participants.includes(f.id));
  }
  /** A short name for the current focus ("Maya", "Maya + Jon", "Astoria") for empty states. */
  focusName(): string {
    const f = this.ui.focus;
    if (!f) return "";
    if (f.kind === "member") return this.firstName(f.id);
    if (f.kind === "opportunity") { const o = this.opps.get(f.id); return o ? this.oppTitle(o) : f.id; }
    return f.id;
  }
  /** Empty-state line: "Nothing for Maya in 7d". */
  nothing(): string {
    const who = this.focusName(), r = this.ui.filters.range;
    return `Nothing${who ? ` for ${who}` : ""}${r === "all" ? "" : r === "today" ? " today" : ` in ${r}`}`;
  }

  name(id: string) { return this.members.get(id)?.name ?? id; }
  firstName(id: string) { return this.members.get(id)?.name.split(" ")[0] ?? id; }
  /** "Maya + Jon" for a pair, "Maya, Jon +2" for a group. */
  oppTitle(o: ObsOpportunity) {
    const n = o.participants.map(id => this.firstName(id));
    return n.length <= 2 ? n.join(" + ") : `${n.slice(0, 2).join(", ")} +${n.length - 2}`;
  }

  /**
   * Opportunities waiting for review, soonest deadline first (filters: borough, members, origin).
   * An opportunity focus selects its card but does not narrow the list, so j/k can step through it.
   */
  reviewPending(): Opp[] {
    const oppFocus = this.ui.focus?.kind === "opportunity";
    return [...this.opps.values()]
      .filter(o => o.state === "IN_REVIEW" && o.review?.exceptionReason && this.matchOpp(o, { range: true, stateGroup: true }) && (oppFocus || this.focusOpp(o)))
      .sort((a, b) => (a.review?.deadline ?? Infinity) - (b.review?.deadline ?? Infinity));
  }
  /** Review decisions (approve, reject, expired) in the range, newest first. */
  reviewDecided(): Opp[] {
    return [...this.opps.values()]
      .filter(o => o.review?.decision && this.inRange(o.review.decidedAt ?? o.updatedAt) && this.matchOpp(o, { range: true, stateGroup: true }) && this.focusOpp(o))
      .sort((a, b) => (b.review?.decidedAt ?? b.updatedAt) - (a.review?.decidedAt ?? a.updatedAt));
  }
  canWrite() { return !!this.env && !this.env.capabilities.readOnly; }
  /** Review, safety and matching actions work here: game mode, or real mode through the Network service. */
  canAct() { return !!this.env && (this.env.capabilities.staffActions ?? !this.env.capabilities.readOnly); }
  /** This viewer may decide review items here (actions possible and the reviewer role). */
  canReadJudged() { return this.mode === "real" && this.canAct() && this.can("reviewer", "safety"); }
  canReview() { return this.canAct() && this.can("reviewer"); }
  judge(): JudgeStats | undefined { return this.stats?.judge; }
  /** A review card was opened: the time to the decision is sent with it (a training label). */
  reviewOpen(id: string) { if (!this.reviewOpened.has(id)) this.reviewOpened.set(id, Date.now()); }
  /**
   * Approve, reject, edit or re-roll. A toast confirms; errors come back with their code (and a toast
   * unless `quiet`). Seconds since the card was opened go with the decision. Only one decision per item is in flight, so a
   * double press does not come back "not_in_review". A refused action keeps the timer; any other result stops it.
   */
  async decide(o: ObsOpportunity, decision: ReviewDecision, opts: DecideOpts = {}, quiet = false): Promise<ControlResult> {
    if (this.deciding.has(o.id)) return { ok: false, code: "in_flight", error: "a decision on this item is on its way" };
    const opened = this.reviewOpened.get(o.id);
    const secondsSpent = opened === undefined ? undefined : Math.min(REVIEW_SECONDS_CAP, Math.round((Date.now() - opened) / 1000));
    const note = opts.note?.trim() || undefined;
    this.deciding.add(o.id);
    let r: ControlResult;
    // The revision this card shows (spec/reviewDeadline.md): a re-roll since then makes the service refuse it as stale.
    try { r = await this.control({ type: "review", oppId: o.id, decision, ...opts, note, revision: o.review?.rerolls ?? 0, ...(secondsSpent !== undefined ? { secondsSpent } : {}) }, { quiet, app: o.sourceApp }); } finally { this.deciding.delete(o.id); }
    // A refused action changed nothing (no seconds were recorded): keep timing. Otherwise the item moved on.
    if (r.ok || !REFUSED.has(r.code ?? "")) this.reviewOpened.delete(o.id);
    if (decision === "reroll" && r.ok) this.reviewOpened.set(o.id, Date.now());
    if (r.ok) {
      const what = decision === "approve" ? "Approved" : decision === "edit" ? "Edited and approved" : decision === "reroll" ? "Re-rolled" : "Rejected";
      this.toast(`${what} · ${this.oppTitle(o)}`, decision === "reject" ? "info" : "good");
    }
    return r;
  }
}

export const store = new ObsStore();

export function useStore(): ObsStore {
  useSyncExternalStore(store.subscribe, store.getTick);
  return store;
}
