import { acceptedInvitationMilestone } from "../../../packages/core/src/generated/notificationAcknowledgement.ts";
import { observatoryMeetingHeld } from "../../../packages/core/src/generated/observatoryRoster.ts";
import {
  AnalyticsEngine,
  DAY,
  K_ANONYMITY_FLOOR,
  SimClock,
  detectAnomalies,
  evaluateSafetyInvariants,
  exportScrubbedCsv,
  exportScrubbedJson,
  localParts,
  maskPii,
  resolveDesireLane,
  summarizeIntentDemand,
  timeZoneOf,
  type AnalyticsFilter,
  type AnomalyAlert,
  type AppId,
  type CohortMatrix,
  type DecryptedTrajectorySpan,
  type FunnelEvent,
  type FunnelResult,
  type IntentDemandSignal,
  type MemberLifecycleRecord,
  type OutreachHeatmap,
  type OutreachTelemetryRecord,
  type SafetyInvariantCounters,
  type SimMessage,
  type SliceDimension,
  type SliceGranularity,
  type SliceMetric,
  type SliceQuery,
  type SliceResult,
  type TimeSeriesPoint,
  type TrajectoryManifestRow,
  type TrajectorySpan,
  type TrajectoryStorageDriver,
} from "@thenetwork/core";
import type { ObsState } from "./types.ts";

export interface ObservatoryTimeSeriesResponse {
  granularity: "hour" | "day" | "week";
  labels: string[];
  series: {
    visits: TimeSeriesPoint[];
    signups: TimeSeriesPoint[];
    proposals: TimeSeriesPoint[];
    meetings: TimeSeriesPoint[];
    messages: TimeSeriesPoint[];
    stops: TimeSeriesPoint[];
  };
}

export interface ObservatoryAnomaliesResponse {
  alerts: AnomalyAlert[];
  safety: SafetyInvariantCounters;
  intentDemand: IntentDemandSignal[];
}

export interface ObservatorySqlResult {
  columns: string[];
  rows: Record<string, string | number | boolean | null>[];
  truncated: boolean;
}

export function trajectorySummary(row: TrajectoryManifestRow) {
  const { personId, objectKey, byteOffset, byteLength, ...summary } = row;
  return summary;
}

export function trajectorySummaries(segments: readonly TrajectoryManifestRow[]) {
  const traces = new Map<string, ReturnType<typeof trajectorySummary>>();
  const severity = ["ok", "fallback", "budget_blocked", "flagged", "leak_blocked", "error"];
  for (const row of segments) {
    const summary = traces.get(row.traceId);
    if (!summary) {
      traces.set(row.traceId, trajectorySummary(row));
      continue;
    }
    const end = Math.max(summary.startedAt + summary.durationMs, row.startedAt + row.durationMs);
    summary.startedAt = Math.min(summary.startedAt, row.startedAt);
    summary.durationMs = end - summary.startedAt;
    summary.spanCount += row.spanCount;
    summary.inputTokens += row.inputTokens;
    summary.outputTokens += row.outputTokens;
    summary.costMicros += row.costMicros;
    if (severity.indexOf(row.status) > severity.indexOf(summary.status)) summary.status = row.status;
    summary.flags = [...new Set([...summary.flags, ...row.flags])];
    if (summary.entityType !== row.entityType || summary.entityId !== row.entityId) {
      summary.entityType = null;
      summary.entityId = null;
    }
  }
  return [...traces.values()];
}

export interface ObservatoryTrajectoriesResponse {
  traces: ReturnType<typeof trajectorySummary>[];
  hotTail: TrajectorySpan[];
  driver: TrajectoryStorageDriver;
}

export interface ObservatoryTraceDetailResponse {
  traceId: string;
  manifest: ReturnType<typeof trajectorySummary> | null;
  spans: DecryptedTrajectorySpan[];
}

export interface MockTrafficEntry {
  id: string;
  seq: number;
  ts: number;
  service: string;
  method: string;
  path: string;
  status: number;
  latencyMs: number;
  sessionId?: string;
  chaosRuleId?: string;
  chaosApplied?: string;
  webhook?: boolean;
  webhookTriggered?: string[];
}

export interface MockTrafficResponse {
  entries: MockTrafficEntry[];
  stats: {
    total: number;
    byService: Record<string, number>;
    byStatus: Record<string, number>;
  };
  baseUrl: string | null;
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
  mode: "game" | "real";
  summary: { total: number; verified: number; unverified: number; stale: number };
  services: EmulatorManifestEntryView[];
  error?: string;
}

export interface EmulateControlRequestEntry {
  id?: string;
  seq?: number;
  ts: number;
  method: string;
  path: string;
  query?: Record<string, string>;
  status: number;
  durationMs: number;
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
  body?: unknown;
}

export interface MemberActivity {
  days: Set<number>;
  firstProposalAt?: number;
  day30ReplyAt?: number;
}

export interface AnalyticsBuildExtras {
  simulatedMessages?: readonly SimMessage[];
  funnelEvents?: readonly FunnelEvent[];
  outreach?: readonly OutreachTelemetryRecord[];
  memberActivity?: ReadonlyMap<string, MemberActivity>;
  safety?: Partial<SafetyInvariantCounters>;
  nowMs?: number;
}

const VALID_METRICS = new Set<SliceMetric>([
  "site_visits",
  "verified_signups",
  "proposals",
  "irl_meetings",
  "retained_d30",
  "spend_cents",
  "outreach_sent",
  "stop_rate",
]);

const VALID_DIMENSIONS = new Set<SliceDimension>([
  "appId",
  "city",
  "desireLane",
  "channel",
  "campaignId",
  "ageBand",
  "entrySurface",
]);

export function normalizeSliceGranularity(raw: unknown): SliceGranularity {
  if (raw === "1h" || raw === "hour") return "hour";
  if (raw === "1w" || raw === "week") return "week";
  if (raw === "total") return "total";
  return "day";
}

export function normalizeTimeSeriesGranularity(raw: unknown): "hour" | "day" | "week" {
  if (raw === "1h" || raw === "hour") return "hour";
  if (raw === "1w" || raw === "week") return "week";
  return "day";
}

function analyticsDimensions(appId: AppId, get: (key: string) => unknown): AnalyticsFilter {
  const read = (key: string) => {
    const value = get(key);
    return typeof value === "string" ? value.trim() : undefined;
  };
  const filter: AnalyticsFilter = { appId };
  const city = read("city")?.toLowerCase();
  if (city && city !== "all") filter.city = city;
  const desireLane = read("desireLane");
  if (desireLane && desireLane !== "all") filter.desireLane = desireLane;
  const channel = read("channel");
  if (channel && channel !== "all") filter.channel = channel;
  const campaignId = read("campaignId");
  if (campaignId && campaignId !== "all") filter.campaignId = campaignId;
  const entrySurface = read("entrySurface");
  if (entrySurface && entrySurface !== "all") filter.entrySurface = entrySurface;
  const ageBand = read("ageBand");
  if (ageBand === "18+" || ageBand === "13-17" || ageBand === "unknown") filter.ageBand = ageBand;
  return filter;
}

export function parseAnalyticsFilter(url: URL, appId: AppId): AnalyticsFilter {
  const sp = url.searchParams;
  const filter = analyticsDimensions(appId, key => sp.get(key));
  const fromMs = Number(sp.get("fromMs"));
  if (Number.isFinite(fromMs) && fromMs > 0) filter.fromMs = fromMs;
  const toMs = Number(sp.get("toMs"));
  if (Number.isFinite(toMs) && toMs > 0) filter.toMs = toMs;
  return filter;
}

export function normalizeSliceQuery(raw: Record<string, unknown>, appId: AppId): { ok: true; query: SliceQuery } | { ok: false; error: string } {
  const metricRaw = typeof raw.metric === "string" ? raw.metric : "verified_signups";
  if (!VALID_METRICS.has(metricRaw as SliceMetric)) {
    return { ok: false, error: `unsupported metric "${metricRaw}"` };
  }
  const groupByRaw = Array.isArray(raw.groupBy)
    ? raw.groupBy
    : typeof raw.groupBy === "string" && raw.groupBy.trim() && raw.groupBy !== "none"
      ? [raw.groupBy.trim()]
      : [];
  const groupBy: SliceDimension[] = [];
  for (const item of groupByRaw) {
    if (typeof item === "string" && VALID_DIMENSIONS.has(item as SliceDimension)) {
      groupBy.push(item as SliceDimension);
    }
  }
  const rawFilter = raw.filter && typeof raw.filter === "object" ? (raw.filter as Record<string, unknown>) : {};
  const filter = analyticsDimensions(appId, key => rawFilter[key]);
  if (typeof rawFilter.fromMs === "number" && Number.isFinite(rawFilter.fromMs)) filter.fromMs = rawFilter.fromMs;
  if (typeof rawFilter.toMs === "number" && Number.isFinite(rawFilter.toMs)) filter.toMs = rawFilter.toMs;
  return {
    ok: true,
    query: {
      metric: metricRaw as SliceMetric,
      groupBy: groupBy.slice(0, 2),
      granularity: normalizeSliceGranularity(raw.granularity),
      filter,
    },
  };
}

export function buildAnalyticsEngineFromState(
  state: ObsState,
  appId: AppId,
  extras: AnalyticsBuildExtras = {},
): {
  engine: AnalyticsEngine;
  safety: SafetyInvariantCounters;
  intentDemand: IntentDemandSignal[];
} {
  const simulated = state.env.mode === "game";
  const nowMs = extras.nowMs ?? state.clock.now;
  const clock = new SimClock(nowMs);
  const engine = new AnalyticsEngine({ clock, kFloor: K_ANONYMITY_FLOOR });

  const simulatedActivity = new Map<string, MemberActivity>();
  const firstMeetingByMember = new Map<string, { at: number; enjoyment?: number }>();
  const expiredByMember = new Map<string, number>();
  const cancelledByMember = new Map<string, number>();

  const memberById = new Map(state.members.map(m => [m.id, m]));
  const events: FunnelEvent[] = [];
  const outreach = [...(extras.outreach ?? [])];
  let seq = 0;

  for (const o of state.opportunities) {
    if (o.source === "shadow") continue;
    const lane = resolveDesireLane({ appId, category: o.category, objective: o.objective });
    const held = observatoryMeetingHeld(o.participants.filter(id => o.status[id] === "attended").length);
    const completed = o.state === "COMPLETED" || o.state === "FEEDBACK_COLLECTED";
    for (const memberId of o.participants) {
      if (o.review?.decision === "expired") {
        expiredByMember.set(memberId, (expiredByMember.get(memberId) ?? 0) + 1);
      }
      if (o.booked?.cancelled?.[memberId]) {
        cancelledByMember.set(memberId, (cancelledByMember.get(memberId) ?? 0) + 1);
      }
      const member = memberById.get(memberId);
      const ageBand = member ? (member.ageUnknown ? "unknown" : member.minor ? "13-17" : "18+") : "unknown";
      const st = o.status[memberId];
      if (st === "attended" && held && completed && !o.workIntroChannel) {
        const at = o.meetingAt ?? o.updatedAt;
        const enj = o.enjoyment[memberId];
        const prevMeet = firstMeetingByMember.get(memberId);
        if (!prevMeet || at < prevMeet.at) {
          firstMeetingByMember.set(memberId, { at, enjoyment: enj !== undefined ? enj * 5 : undefined });
        }
        events.push({
          eventId: `obs-meet-${++seq}`,
          occurredAt: at,
          appId,
          city: o.city,
          stage: "first_irl_meeting",
          actorKey: memberId,
          channel: member?.invitedBy ? "referral" : "organic",
          desireLane: lane,
          ageBand,
          isAdultVerified: ageBand === "18+",
          ...(enj !== undefined ? { enjoyment: enj * 5 } : {}),
        });
      }
    }
  }

  if (simulated) {
    const opportunities = new Map(state.opportunities.map(o => [o.id, o]));
    for (const msg of extras.simulatedMessages ?? []) {
      const member = memberById.get(msg.memberId);
      if (!member?.joined || member.declined || member.joinedAt === undefined || msg.system ||
          msg.status !== "delivered" || msg.ts < member.joinedAt || msg.ts > nowMs) continue;
      let activity = simulatedActivity.get(member.id);
      if (!activity) {
        activity = { days: new Set() };
        simulatedActivity.set(member.id, activity);
      }
      if (msg.direction === "inbound") {
        const day = Math.floor((msg.ts - member.joinedAt) / DAY);
        activity.days.add(day);
        if (day === 30 && (activity.day30ReplyAt === undefined || msg.ts < activity.day30ReplyAt)) activity.day30ReplyAt = msg.ts;
        continue;
      }
      const meta = msg.meta;
      const local = localParts(msg.ts, timeZoneOf(member.city));
      outreach.push({
        occurredAt: msg.ts, appId, city: member.city, channel: msg.channel,
        templateId: meta?.type ?? "message", personaId: appId,
        localDayOfWeek: local.weekday, localHour: local.hour,
        sent: 1, delivered: 1, clicked: 0, replied: 0, converted: 0,
        stopped: 0, bounced: 0, rateLimited429: 0,
      });
      if (!acceptedInvitationMilestone(true, meta?.proactive === true, false, meta?.type ?? "")) continue;
      const id = meta?.probe?.key ?? meta?.plan?.planId ?? meta?.proposalId;
      const item = id ? opportunities.get(id) : undefined;
      if (!item || item.source === "shadow" || !item.participants.includes(member.id) ||
          item.review?.decision !== "approve" || !item.review.approver || item.review.invalidated ||
          item.review.decidedAt === undefined || item.review.decidedAt > msg.ts) continue;
      if (activity.firstProposalAt === undefined || msg.ts < activity.firstProposalAt) activity.firstProposalAt = msg.ts;
    }
  }

  const members: MemberLifecycleRecord[] = [];
  for (const m of state.members) {
    if (m.declined || !m.joined || m.joinedAt === undefined || m.joinedAt > nowMs) continue;
    const joinedAt = m.joinedAt;
    const ageBand = m.ageUnknown ? "unknown" : m.minor ? "13-17" : "18+";
    const channel = m.invitedBy ? "referral" : "organic";
    const desireLane = resolveDesireLane({ appId });
    const activity = simulated ? simulatedActivity.get(m.id) : extras.memberActivity?.get(m.id);
    const firstProposalAt = activity?.firstProposalAt;
    const firstMeet = firstMeetingByMember.get(m.id);

    const actor = {
      appId, city: m.city, actorKey: m.id, channel, desireLane, ageBand,
      isAdultVerified: ageBand === "18+",
    } as const;
    events.push({ ...actor, eventId: `obs-join-${++seq}`, occurredAt: joinedAt, stage: "signup_verified" });
    if (firstProposalAt !== undefined) events.push({
      ...actor, eventId: `obs-received-${++seq}`, occurredAt: firstProposalAt, stage: "first_proposal",
    });

    const days = new Set(activity?.days);
    days.add(0);
    if (activity?.day30ReplyAt !== undefined) events.push({
      ...actor, eventId: `obs-ret-${++seq}`, occurredAt: activity.day30ReplyAt, stage: "retained_d30",
    });

    members.push({
      memberKey: m.id,
      appId,
      city: m.city,
      joinedAt,
      ageBand,
      channel,
      desireLane,
      invitedByFriend: Boolean(m.invitedBy),
      ...(firstProposalAt !== undefined ? { firstProposalAt } : {}),
      ...(firstMeet ? { firstMeetingAt: firstMeet.at, firstMeetingEnjoyment: firstMeet.enjoyment } : {}),
      activeDays: [...days].sort((a, b) => a - b),
      ...(m.state === "opted_out" ? { optedOutAt: nowMs } : {}),
      ...(m.counters.proactive >= 2 && m.counters.msgsIn === 0 ? { unansweredProactive: m.counters.proactive } : {}),
      reviewExpiredCount: expiredByMember.get(m.id) ?? 0,
      bookedCancelledCount: cancelledByMember.get(m.id) ?? 0,
    });
  }

  engine.ingestEvents(extras.funnelEvents?.length ? [...extras.funnelEvents, ...events] : events);
  engine.ingestMembers(members);
  engine.ingestOutreach(outreach);

  const memberCity = new Map(state.members.map(m => [m.id, m.city]));
  const intentDemand = summarizeIntentDemand(
    (state.requests ?? []).map(r => ({
      appId,
      city: memberCity.get(r.memberId) ?? "nyc",
      category: r.category,
      objective: r.label,
      fulfilled: r.outcome === "fulfilled" || r.outcome === "booked" || r.outcome === "answered",
    })),
  );

  const safety: SafetyInvariantCounters = {
    canaryLeaks: extras.safety?.canaryLeaks ?? state.stats.judge?.canaryLeaks ?? 0,
    teenViolationContacts: extras.safety?.teenViolationContacts ?? state.stats.judge?.minorContacts ?? 0,
    crossAppLeaks: extras.safety?.crossAppLeaks ?? 0,
    unverifiedAdultPayouts: extras.safety?.unverifiedAdultPayouts ?? 0,
  };

  return { engine, safety, intentDemand };
}

function isoWeekStartLabel(ms: number): string {
  const date = new Date(ms);
  const offset = (date.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - offset));
  return monday.toISOString().slice(0, 10);
}

export function computeTimeSeries(
  engine: AnalyticsEngine,
  state: ObsState,
  granularity: "hour" | "day" | "week",
  filter: AnalyticsFilter,
): ObservatoryTimeSeriesResponse {
  const toPoints = (metric: SliceMetric): Map<string, number> => {
    const res = engine.slice({ metric, granularity, filter });
    const map = new Map<string, number>();
    for (const row of res.rows) {
      map.set(row.bucket, (map.get(row.bucket) ?? 0) + row.value);
    }
    return map;
  };

  const visitsMap = toPoints("site_visits");
  const signupsMap = toPoints("verified_signups");
  const proposalsMap = toPoints("proposals");
  const meetingsMap = toPoints("irl_meetings");
  const messagesMap = toPoints("outreach_sent");
  const stopsMap = new Map<string, number>();
  const memberById = new Map(state.members.map(m => [m.id, m]));

  for (const item of state.feed) {
    if (item.kind !== "opt_out") continue;
    if (filter.fromMs !== undefined && item.t < filter.fromMs) continue;
    if (filter.toMs !== undefined && item.t > filter.toMs) continue;
    const m = item.members?.[0] ? memberById.get(item.members[0]) : undefined;
    if (filter.city && m?.city !== filter.city) continue;
    if (filter.ageBand) {
      if (!m) continue;
      const band = m.ageUnknown ? "unknown" : m.minor ? "13-17" : "18+";
      if (band !== filter.ageBand) continue;
    }
    if (filter.channel) {
      if (!m) continue;
      if ((m.invitedBy ? "referral" : "organic") !== filter.channel) continue;
    }
    if (filter.desireLane && resolveDesireLane({ appId: filter.appId && filter.appId !== "all" ? filter.appId : undefined }) !== filter.desireLane) continue;
    if (filter.campaignId || filter.entrySurface) continue;
    const iso = new Date(item.t).toISOString();
    const bucket = granularity === "hour"
      ? `${iso.slice(0, 13)}:00Z`
      : granularity === "week"
        ? isoWeekStartLabel(item.t)
        : iso.slice(0, 10);
    stopsMap.set(bucket, (stopsMap.get(bucket) ?? 0) + 1);
  }

  const labelSet = new Set<string>([
    ...visitsMap.keys(),
    ...signupsMap.keys(),
    ...proposalsMap.keys(),
    ...meetingsMap.keys(),
    ...messagesMap.keys(),
    ...stopsMap.keys(),
  ]);
  const labels = [...labelSet].sort();

  const build = (map: Map<string, number>): TimeSeriesPoint[] =>
    labels.map(label => {
      const parsed = Date.parse(label.length === 10 ? `${label}T00:00:00Z` : label);
      return {
        ts: Number.isFinite(parsed) ? parsed : state.clock.now,
        label,
        value: map.get(label) ?? 0,
      };
    });

  return {
    granularity,
    labels,
    series: {
      visits: build(visitsMap),
      signups: build(signupsMap),
      proposals: build(proposalsMap),
      meetings: build(meetingsMap),
      messages: build(messagesMap),
      stops: build(stopsMap),
    },
  };
}

export function computeAnomalies(
  seriesResp: ObservatoryTimeSeriesResponse,
  safety: SafetyInvariantCounters,
  intentDemand: IntentDemandSignal[],
  nowMs: number,
): ObservatoryAnomaliesResponse {
  const alerts: AnomalyAlert[] = [
    ...evaluateSafetyInvariants(safety, nowMs),
    ...detectAnomalies(seriesResp.series.signups, { metric: "verified_signups" }),
    ...detectAnomalies(seriesResp.series.meetings, { metric: "irl_meetings" }),
    ...detectAnomalies(seriesResp.series.messages, { metric: "outreach_sent" }),
    ...detectAnomalies(seriesResp.series.stops, { metric: "opt_out_stops" }),
  ];
  return { alerts, safety, intentDemand };
}

function isSliceResult(data: unknown): data is SliceResult {
  return Boolean(data && typeof data === "object" && "metric" in data && "groupBy" in data && Array.isArray((data as SliceResult).rows));
}

function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : maskPii(String(value));
  const safe = /^(?:\s*[=+\-@]|[\t\r])/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function exportAnalyticsPayload(data: unknown, format: "json" | "csv"): { body: string; contentType: string } {
  if (isSliceResult(data)) {
    return format === "csv"
      ? { body: exportScrubbedCsv(data), contentType: "text/csv; charset=utf-8" }
      : { body: exportScrubbedJson(data), contentType: "application/json; charset=utf-8" };
  }
  if (format === "csv") {
    const sqlRes = data as ObservatorySqlResult;
    const cols = Array.isArray(sqlRes?.columns) ? sqlRes.columns : [];
    const rows = Array.isArray(sqlRes?.rows) ? sqlRes.rows : [];
    const lines = [cols.map(escapeCsvCell).join(",")];
    for (const r of rows) {
      lines.push(cols.map(c => escapeCsvCell(r[c])).join(","));
    }
    return { body: lines.join("\n"), contentType: "text/csv; charset=utf-8" };
  }
  return { body: JSON.stringify(data, null, 2), contentType: "application/json; charset=utf-8" };
}

export const ALLOWED_ANALYTICS_SQL_TABLES: ReadonlySet<string> = new Set([
  "analytics.funnel_daily",
  "analytics.outreach_hourly",
  "analytics.site_events",
  "analytics.trajectory_manifests",
]);

const FORBIDDEN_SQL_KEYWORDS = /\b(insert|update|delete|into|nextval|setval|drop|alter|truncate|create|grant|revoke|copy|execute|exec|call|set|do|lock|vacuum|analyze|cluster|refresh|listen|notify|prepare|deallocate|discard|reset|checkpoint|merge|replace|attach|pragma|values|table|lateral|tablesample|current_setting|set_config|current_query|version|inet_server_addr|inet_server_port|inet_client_addr|inet_client_port|lo_[a-z0-9_]+|txid_[a-z0-9_]+|dblink[a-z0-9_]*|pg_[a-z0-9_]+|[a-z0-9_]*_to_xml[a-z0-9_]*|xml[a-z0-9_]*|xpath(?:_exists)?|information_schema|pg_catalog|trajectory_deks|wrapped_dek|channel_identities|staff_audit|_obs_[a-z0-9_]*|current_user|session_user|current_role|current_database|current_catalog|current_schema|current_schemas|has_(?:table|column|schema|function|database|language|server|foreign_data_wrapper|tablespace|type)_privilege|to_reg(?:class|collation|namespace|oper|operator|proc|procedure|role|type)|obj_description|col_description|shobj_description)\b/i;

const FORBIDDEN_SCHEMA_PREFIX = /\b(network|platform|public|marketing|oauth|notify|auth|extensions|pg_[a-z0-9_]+|information_schema)\s*\./i;

const FORBIDDEN_QUALIFIED_FUNCTION = /\b[a-z_][a-z0-9_]*\s*\.\s*[a-z_][a-z0-9_]*\s*\(/i;

const FORBIDDEN_FROM_MODIFIER = /\b(?:from|join)\s+(?:only|lateral)\b/i;

const FORBIDDEN_ESCAPE_LITERAL = /(?:^|[^a-z0-9_])(?:e|u&)\s*'/i;

const RESERVED_CTE_NAMES: ReadonlySet<string> = new Set([
  "select", "with", "recursive", "from", "join", "where", "group", "order", "limit", "having",
  "union", "intersect", "except", "only", "lateral", "values", "table", "unnest", "natural",
  "cross", "inner", "left", "right", "full", "outer", "on", "using", "into", "for", "as",
]);

function stripSqlStringLiterals(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "__STR__");
}

function hasCommaInFromClause(strippedSql: string): boolean {
  const tokenRe = /\(|\)|,|'[^']*'|\b[a-z_][a-z0-9_]*\b/gi;
  const tokens: { text: string; lower: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(strippedSql)) !== null) {
    tokens.push({ text: m[0], lower: m[0].toLowerCase() });
  }
  const stopWords = new Set([
    "where", "group", "order", "limit", "having", "union", "intersect", "except",
    "window", "offset", "fetch", "for",
  ]);
  const fromDepths: number[] = [];
  let depth = 0;
  for (const tok of tokens) {
    if (tok.text === "(") {
      depth++;
      continue;
    }
    if (tok.text === ")") {
      while (fromDepths.length > 0 && fromDepths[fromDepths.length - 1]! >= depth) {
        fromDepths.pop();
      }
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (tok.lower === "from") {
      if (fromDepths[fromDepths.length - 1] !== depth) fromDepths.push(depth);
      continue;
    }
    const activeFrom = fromDepths[fromDepths.length - 1];
    if (activeFrom === depth) {
      if (tok.text === ",") return true;
      if (stopWords.has(tok.lower)) fromDepths.pop();
    }
  }
  return false;
}

function extractCteNames(sanitizedSql: string): { ctes: Set<string>; reserved?: string } {
  const ctes = new Set<string>();
  const re = /(?:with(?:\s+recursive)?|,)\s*([a-z_][a-z0-9_]*)\s*(?:\([^)]*\))?\s+as\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sanitizedSql)) !== null) {
    if (m[1]) {
      const name = m[1].toLowerCase();
      if (RESERVED_CTE_NAMES.has(name)) return { ctes, reserved: name };
      ctes.add(name);
    }
  }
  return { ctes };
}

const TABLE_POSITION_STOP_WORDS: ReadonlySet<string> = new Set([
  "where", "group", "order", "limit", "having", "union", "intersect", "except",
  "window", "offset", "fetch", "for", "on", "using",
]);

function extractTableRefs(strippedSql: string): string[] {
  const tokenRe = /\(|\)|,|\.|\b[a-z_][a-z0-9_]*\b/gi;
  const tokens: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(strippedSql)) !== null) tokens.push(m[0].toLowerCase());
  const refs: string[] = [];
  // One context per parenthesis depth. `inFrom` marks an active FROM table
  // list at that depth, `expectTable` that the next identifier is a table
  // reference, and `wasTablePosition` that a parenthesized group itself
  // sits in table position. A comma only re-arms table expectation inside
  // an active FROM list at its own depth, so select-list, IN-list, USING
  // and function-argument commas never invent table references, while a
  // table-list comma — including one inside a parenthesized table
  // expression such as `(analytics.funnel_daily, members)`, whose comma
  // sits one depth below the FROM keyword — always does.
  const stack: { inFrom: boolean; expectTable: boolean; wasTablePosition: boolean }[] = [
    { inFrom: false, expectTable: false, wasTablePosition: false },
  ];
  const ctx = () => stack[stack.length - 1]!;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "(") {
      const parent = ctx();
      stack.push({ inFrom: parent.expectTable, expectTable: parent.expectTable, wasTablePosition: parent.expectTable });
      continue;
    }
    if (tok === ")") {
      const closed = stack.pop()!;
      if (stack.length === 0) {
        stack.push({ inFrom: false, expectTable: false, wasTablePosition: false });
      } else if (closed.wasTablePosition) {
        ctx().expectTable = false;
      }
      continue;
    }
    const c = ctx();
    if (tok === "from" || tok === "join") {
      c.inFrom = true;
      c.expectTable = true;
      continue;
    }
    if (tok === ",") {
      if (c.inFrom) c.expectTable = true;
      continue;
    }
    if (tok === "select" || tok === "with") {
      c.expectTable = false;
      c.inFrom = false;
      continue;
    }
    if (TABLE_POSITION_STOP_WORDS.has(tok)) {
      c.expectTable = false;
      if (tok !== "on" && tok !== "using") c.inFrom = false;
      continue;
    }
    if (!c.expectTable) continue;
    let ref = tok;
    if (tokens[i + 1] === "." && tokens[i + 2] !== undefined && /^[a-z_]/.test(tokens[i + 2]!)) {
      ref = `${tok}.${tokens[i + 2]}`;
      i += 2;
    }
    refs.push(ref);
    c.expectTable = false;
  }
  return refs;
}

export function validateReadOnlyAnalyticsSql(rawSql: string): { ok: true; sql: string } | { ok: false; error: string; code: string } {
  const trimmed = rawSql.trim().replace(/;+\s*$/, "");
  if (!trimmed) return { ok: false, error: "SQL query is required", code: "empty_sql" };
  if (trimmed.length > 4000) return { ok: false, error: "SQL query exceeds 4000 characters", code: "sql_too_long" };
  if (trimmed.includes("--") || trimmed.includes("/*") || trimmed.includes("*/")) {
    return { ok: false, error: "SQL comments are not permitted in guarded analytics queries", code: "sql_comments_forbidden" };
  }
  if (trimmed.includes("\"") || trimmed.includes("`") || trimmed.includes("$")) {
    return { ok: false, error: "Quoted identifiers and dollar-quoted blocks are not permitted in guarded analytics SQL", code: "quoted_identifier_forbidden" };
  }
  if (trimmed.includes("\\") || FORBIDDEN_ESCAPE_LITERAL.test(trimmed)) {
    return { ok: false, error: "Backslash escapes and E'/U&' string literals are not permitted in guarded analytics SQL", code: "escape_syntax_forbidden" };
  }
  const stripped = stripSqlStringLiterals(trimmed);
  if (stripped.includes("'")) {
    return { ok: false, error: "Unterminated string literal in guarded analytics SQL", code: "unterminated_string_forbidden" };
  }
  if (stripped.includes(";")) {
    return { ok: false, error: "Only a single read-only SELECT statement is allowed", code: "multi_statement_forbidden" };
  }
  if (!/^(select|with)\b/i.test(stripped)) {
    return { ok: false, error: "Query must start with SELECT or WITH", code: "non_select_forbidden" };
  }
  if (FORBIDDEN_SQL_KEYWORDS.test(stripped)) {
    return { ok: false, error: "Mutating, administrative, or restricted SQL functions are blocked", code: "mutating_sql_forbidden" };
  }
  if (FORBIDDEN_SCHEMA_PREFIX.test(stripped) || FORBIDDEN_QUALIFIED_FUNCTION.test(stripped)) {
    return { ok: false, error: "Only allowlisted analytics.* tables may be queried", code: "table_not_allowlisted" };
  }
  if (FORBIDDEN_FROM_MODIFIER.test(stripped)) {
    return { ok: false, error: "FROM/JOIN modifiers such as ONLY and LATERAL are not permitted", code: "table_not_allowlisted" };
  }
  const analyticsRefRe = /\banalytics\s*\.\s*([a-z_][a-z0-9_]*)/gi;
  let aMatch: RegExpExecArray | null;
  while ((aMatch = analyticsRefRe.exec(stripped)) !== null) {
    const qualified = `analytics.${aMatch[1]!.toLowerCase()}`;
    if (!ALLOWED_ANALYTICS_SQL_TABLES.has(qualified)) {
      return {
        ok: false,
        error: `Table "${qualified}" is not in the read-only analytics allowlist (${[...ALLOWED_ANALYTICS_SQL_TABLES].join(", ")})`,
        code: "table_not_allowlisted",
      };
    }
  }
  if (hasCommaInFromClause(stripped)) {
    return { ok: false, error: "Comma-separated FROM joins are not permitted; use explicit JOIN with allowlisted tables", code: "comma_join_forbidden" };
  }
  const { ctes, reserved } = extractCteNames(stripped);
  if (reserved) {
    return { ok: false, error: `Reserved SQL keyword "${reserved}" cannot be used as a CTE name`, code: "table_not_allowlisted" };
  }
  let tableCount = 0;
  for (const ref of extractTableRefs(stripped)) {
    if (ctes.has(ref)) continue;
    tableCount++;
    if (!ALLOWED_ANALYTICS_SQL_TABLES.has(ref)) {
      return {
        ok: false,
        error: `Table "${ref}" is not in the read-only analytics allowlist (${[...ALLOWED_ANALYTICS_SQL_TABLES].join(", ")})`,
        code: "table_not_allowlisted",
      };
    }
  }
  if (tableCount === 0) {
    return {
      ok: false,
      error: `Query must reference an allowlisted analytics table (${[...ALLOWED_ANALYTICS_SQL_TABLES].join(", ")})`,
      code: "table_not_allowlisted",
    };
  }
  return { ok: true, sql: trimmed };
}

const SCOPED_ANALYTICS_CTES: Readonly<Record<string, string>> = {
  "analytics.funnel_daily": "_obs_funnel_daily",
  "analytics.outreach_hourly": "_obs_outreach_hourly",
  "analytics.site_events": "_obs_site_events",
  "analytics.trajectory_manifests": "_obs_trajectory_manifests",
};

/**
 * Rewrite a validated read-only analytics query so every reference to an allowlisted
 * `analytics.*` table reads from a per-app scoped CTE (`WHERE app_id = '<app>'`).
 */
export function scopeAnalyticsSqlToApp(validatedSql: string, appId: string): string {
  if (!/^[a-z]+$/.test(appId)) throw new Error(`Invalid analytics app scope: ${appId}`);
  const used = new Set<string>();
  const rewritten = validatedSql.replace(/'(?:''|[^'])*'|\banalytics\s*\.\s*([a-z_][a-z0-9_]*)\b/gi, (token, table?: string) => {
    if (!table) return token;
    const qualified = `analytics.${table.toLowerCase()}`;
    const alias = SCOPED_ANALYTICS_CTES[qualified];
    if (!alias) return token;
    used.add(qualified);
    return alias;
  });
  if (used.size === 0) return validatedSql;
  const defs = [...used].map(tbl => {
    const scopePredicate = tbl === "analytics.trajectory_manifests"
      ? `app_id IN ('${appId}', 'shared')`
      : tbl === "analytics.outreach_hourly"
        ? `app_id IN ('${appId}', 'all')`
        : `app_id = '${appId}'`;
    const projection = tbl === "analytics.trajectory_manifests"
      ? "trace_id, app_id, city, kind, entity_type, entity_id, status, model, span_count, input_tokens, output_tokens, cost_micros, duration_ms, flags, storage_driver, started_at"
      : "*";
    return `${SCOPED_ANALYTICS_CTES[tbl]} AS (SELECT ${projection} FROM ${tbl} WHERE ${scopePredicate})`;
  }).join(", ");
  const withRecursive = /^with\s+recursive\b/i.exec(rewritten);
  if (withRecursive) {
    return `WITH RECURSIVE ${defs}, ${rewritten.slice(withRecursive[0].length).trimStart()}`;
  }
  const withClause = /^with\b/i.exec(rewritten);
  if (withClause) {
    return `WITH ${defs}, ${rewritten.slice(withClause[0].length).trimStart()}`;
  }
  return `WITH ${defs} ${rewritten}`;
}

export function scrubSqlRows(rows: Record<string, unknown>[], maxRows = 500): ObservatorySqlResult {
  const truncated = rows.length > maxRows;
  const sliced = truncated ? rows.slice(0, maxRows) : rows;
  const colSet = new Set<string>();
  for (const r of sliced) {
    for (const k of Object.keys(r)) colSet.add(k);
  }
  const columns = [...colSet];
  const cleanRows = sliced.map(row => {
    const out: Record<string, string | number | boolean | null> = {};
    for (const col of columns) {
      const val = row[col];
      if (val === null || val === undefined) out[col] = null;
      else if (typeof val === "boolean" || typeof val === "number") out[col] = val;
      else if (val instanceof Date) out[col] = val.toISOString();
      else if (typeof val === "string") out[col] = maskPii(val);
      else out[col] = maskPii(JSON.stringify(val));
    }
    return out;
  });
  return { columns, rows: cleanRows, truncated };
}

export function redactHotTailForRole(spans: readonly TrajectorySpan[], allowPayload: boolean): TrajectorySpan[] {
  return spans.map(span => {
    const { payload, personId: _p, isMinor, ...meta } = span;
    if (!allowPayload || isMinor) return meta;
    return payload !== undefined ? { ...meta, payload } : meta;
  });
}

export function redactTraceDetailForRole(
  spans: readonly DecryptedTrajectorySpan[],
  allowPayload: boolean,
): DecryptedTrajectorySpan[] {
  return spans.map(span => {
    const { payload, payloadPlain: _plain, dekRef: _ref, ...rest } = span;
    const meta = { ...rest } as DecryptedTrajectorySpan & { personId?: unknown; isMinor?: unknown };
    delete meta.personId;
    delete meta.isMinor;
    if (!allowPayload || span.dekRef === "redacted" || span.payloadState === "redacted") {
      return { ...meta, payloadState: "redacted" };
    }
    if (span.payloadState === "shredded") {
      return { ...meta, payloadState: "shredded", payload: { status: "[crypto-shredded]" } };
    }
    return { ...meta, ...(payload !== undefined ? { payload } : {}) };
  });
}

export type { CohortMatrix, FunnelResult, OutreachHeatmap, SliceResult };
