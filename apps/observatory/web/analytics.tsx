import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert, Button, CohortMatrix, DataCell, DataTable, EmptyState, FactLine, FunnelChart, HeatmapGrid, Input, InspectorSection, Kpi, KpiGrid, Label, MeterBars, Segments, Select, SelectItem,
  SliceExplorer, StatusMark, TableRow, TimeSeriesChart, TraceWaterfall,
  type CohortDriver, type CohortRow as UiCohortRow, type DataColumn, type FunnelStep as UiFunnelStep, type HeatmapMetric, type MeterRow, type SliceOption, type SliceQuery as UiSliceQuery,
  type SliceTableRow, type TimeSeriesSeries, type TraceSpan,
} from "@thenetwork/ui";
import type {
  CohortMatrix as CoreCohortMatrix, FunnelResult, OutreachHeatmap, SliceDimension, SliceGranularity, SliceMetric, SliceResult,
} from "../../../packages/core/src/analytics/types.ts";
import { ladderView, maxProactiveHundredths, metricsSectionShown, proactiveWarns } from "../../../packages/core/src/generated/consolePanels.ts";
import { BiasMonitor, Growth, Scorecard } from "./admin.tsx";
import { CorporationWorkspace } from "./corporation.tsx";
import { CostPanel, panelStaffOf } from "./ops.tsx";
import {
  DAY, originLabel, originOf, store, useStore,
  type AnalyticsAnomaliesResponse, type AnalyticsTimeseriesResponse, type EmulateControlCitizen, type EmulateControlFault, type EmulateControlRequestEntry,
  type EmulatorManifestResponse, type MockChaosRule, type MockTrafficResponse, type TrajectoriesListResponse, type TrajectoryDetailResponse,
} from "./store.ts";
import { downloadTextFile, dur, humanize, num, pct, stamp } from "./ui.tsx";

type AnalyticsSubTab = "overview" | "cohorts" | "heatmap" | "trajectories" | "explorer" | "emulators" | "corporation";

function useThrottledVersion(version: number, delayMs = 1500): number {
  const [settled, setSettled] = useState(version);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef(version);
  latestRef.current = version;

  useEffect(() => {
    if (version === settled || timerRef.current !== null) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setSettled(latestRef.current);
    }, delayMs);
  }, [version, settled, delayMs]);

  useEffect(() => () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  return settled;
}

function rowsOf(data: Record<string, number>, label: (k: string) => string = humanize): MeterRow[] {
  return Object.entries(data).map(([k, v]) => ({ key: k, label: label(k), value: v, title: k }));
}

function deltaOf(values: number[]): { value: string; tone: "ok" | "warn" | "destructive" | "muted" } | undefined {
  if (values.length < 2) return undefined;
  const last = values.at(-1) ?? 0;
  const prev = values.at(-2) ?? 0;
  if (prev === 0) return last === 0 ? { value: "0%", tone: "muted" } : { value: `+${num(last)}`, tone: "ok" };
  const change = (last - prev) / Math.abs(prev);
  const sign = change >= 0 ? "+" : "";
  return { value: `${sign}${(change * 100).toFixed(0)}%`, tone: change > 0.02 ? "ok" : change < -0.05 ? "warn" : "muted" };
}

export function PipelineFunnel() {
  const s = useStore();
  const n = s.network;
  const ladder = ladderView(!!n, n?.kind === "stub");
  const [funnel, setFunnel] = useState<FunnelResult | null>(null);
  const [selectedStep, setSelectedStep] = useState<string | null>(null);
  const city = s.selectedCity === "all" ? undefined : s.selectedCity;
  const throttledVersion = useThrottledVersion(s.version);
  useEffect(() => {
    const controller = new AbortController();
    void store.analyticsFunnel({ city, fromMs: Number.isFinite(s.rangeStart()) ? s.rangeStart() : undefined }, controller.signal).then(r => {
      if (!controller.signal.aborted && r.data) setFunnel(r.data);
    });
    return () => { controller.abort(); };
  }, [s.app, s.mode, city, s.ui.filters.range, throttledVersion]);

  const fallbackSteps: UiFunnelStep[] = useMemo(() => {
    if (!n) return [];
    const c = (k: string) => n.counters[k] ?? 0;
    const candidates = c("engineProposals");
    const passed = Math.max(0, candidates - (c("gatedOut") - (n.gateReasons.daily_cap ?? 0)));
    const rv = n.review;
    return [
      { key: "candidates", label: "Candidates", count: candidates, title: "Engine candidates generated" },
      { key: "passed_gate", label: "Passed gate", count: passed, title: "Passed skeptical gate" },
      ...(rv ? [
        { key: "in_review", label: "In review", count: rv.queued + rv.approved + rv.rejected + rv.expired, title: `${rv.queued} open · ${rv.rejected} rejected · ${rv.expired} expired` },
        { key: "approved", label: "Approved", count: rv.approved, title: "Approved by judge or staff" },
      ] : []),
      { key: "probed", label: "Probed", count: c("probesSent"), title: "Availability probes sent" },
      { key: "probe_yes", label: "Probe yes", count: c("probeYes"), title: `${c("probeExpired")} unanswered` },
      { key: "revealed", label: "Revealed", count: c("oppsRevealed"), title: `${c("replacements")} alternates swapped in` },
      { key: "all_yes", label: "Everyone yes", count: c("oppsAllYes"), title: "All participants accepted" },
      { key: "scheduled", label: "Scheduled", count: c("scheduled"), title: "Booked meetings" },
      { key: "met", label: "Met", count: s.stats?.meetingsHeld ?? 0, title: "Completed IRL meetings" },
    ];
  }, [n, s.stats?.meetingsHeld]);

  if (ladder === "StubLadderNote") return <EmptyState title="Stub network: no consent data." />;

  const apiHasCounts = !!funnel && funnel.steps.some(st => st.count > 0);
  const steps: UiFunnelStep[] = apiHasCounts
    ? funnel!.steps.map(st => ({
      key: st.stage,
      label: humanize(st.stage),
      count: st.suppressed ? 0 : st.count,
      medianLatency: st.medianTimeFromPrevMs !== null ? dur(st.medianTimeFromPrevMs) : undefined,
      title: st.suppressed ? `Suppressed (<${funnel!.kFloor})` : `${pct(st.conversionFromStart)} from start`,
    }))
    : fallbackSteps;

  if (!steps.length) return null;

  const dropOffRows: MeterRow[] = (funnel?.dropOffReasons ?? [])
    .filter(d => !d.suppressed && d.count > 0)
    .map(d => ({ key: d.reason, label: humanize(d.reason), value: d.count, tone: "warn", title: `${pct(d.share)} of drop-offs` }));

  return (
    <div className="flex flex-col gap-2">
      <FunnelChart
        steps={steps}
        onSelectStep={step => setSelectedStep(prev => (prev === step.key ? null : step.key))}
        onInspectDropOff={step => setSelectedStep(step.key)}
      />
      {selectedStep && (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-3">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="font-medium">Drop-off & gate breakdown · {humanize(selectedStep)}</span>
            <Button variant="ghost" size="sm" onClick={() => setSelectedStep(null)}>Close</Button>
          </div>
          {dropOffRows.length > 0 ? (
            <MeterBars aria-label="Drop-off reasons" rows={dropOffRows} limit={8} format={num} />
          ) : n && Object.keys(n.gateReasons).length > 0 ? (
            <MeterBars aria-label="Gate reasons" rows={rowsOf(n.gateReasons)} limit={8} format={num} />
          ) : (
            <p className="text-sm text-muted-foreground">No drop-off reasons recorded for this stage yet.</p>
          )}
        </div>
      )}
    </div>
  );
}

export function AnalyticsWorkspace() {
  const s = useStore();
  const [sub, setSub] = useState<AnalyticsSubTab>("overview");
  const hasEmulators = Boolean(s.env?.mockBaseUrl) && s.canSim();
  const hasCorporation = s.can("analyst", "safety");
  if (!s.stats) return null;
  const activeSub: AnalyticsSubTab =
    (sub === "emulators" && !hasEmulators) || (sub === "corporation" && !hasCorporation) ? "overview" : sub;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          aria-label="Analytics view"
          value={activeSub}
          onValueChange={v => setSub(v as AnalyticsSubTab)}
          options={[
            { value: "overview", label: "Overview & Trends" },
            { value: "cohorts", label: "Cohorts" },
            { value: "heatmap", label: "Demand & Heatmap" },
            { value: "trajectories", label: "Trajectories" },
            { value: "explorer", label: "Explorer" },
            ...(hasCorporation ? [{ value: "corporation", label: "Corporation" }] : []),
            ...(hasEmulators ? [{ value: "emulators", label: "Emulators & Citizens" }] : []),
          ]}
        />
      </div>
      {activeSub === "overview" && <OverviewTrends />}
      {activeSub === "cohorts" && <CohortsView />}
      {activeSub === "heatmap" && <DemandHeatmapView />}
      {activeSub === "trajectories" && <TrajectoriesView key={`${s.app}:${s.mode}:${s.authEpoch}`} />}
      {activeSub === "explorer" && <ExplorerView />}
      {activeSub === "corporation" && <CorporationWorkspace />}
      {activeSub === "emulators" && <MockTrafficPanel />}
    </div>
  );
}

function OverviewTrends() {
  const s = useStore();
  const st = s.stats!;
  const [granularity, setGranularity] = useState<"hour" | "day" | "week">("day");
  const [variant, setVariant] = useState<"line" | "area" | "bar">("area");
  const [ts, setTs] = useState<AnalyticsTimeseriesResponse | null>(null);
  const [anomalies, setAnomalies] = useState<AnalyticsAnomaliesResponse | null>(null);
  const city = s.selectedCity === "all" ? undefined : s.selectedCity;
  const throttledVersion = useThrottledVersion(s.version);

  useEffect(() => {
    const controller = new AbortController();
    void store.analyticsTimeseries(granularity, { city }, controller.signal).then(r => { if (!controller.signal.aborted && r.data) setTs(r.data); });
    void store.analyticsAnomalies({ city }, controller.signal).then(r => { if (!controller.signal.aborted && r.data) setAnomalies(r.data); });
    return () => { controller.abort(); };
  }, [s.app, s.mode, city, granularity, throttledVersion]);

  const weeks = Math.max(1 / 7, ((s.clock?.now ?? 0) - (s.clock?.start ?? 0)) / (7 * DAY));
  const staff = panelStaffOf(s);
  const game = metricsSectionShown("TruthSection", staff);
  const n = s.network;
  const learned = ["introduced", "met", "enjoyed", "would_interact_again", "avoid", "blocked"];
  const proactiveRate = st.scorecard?.find(m => m.key === "attention_burden")?.value;
  const proactiveHundredths = proactiveRate != null && Number.isFinite(proactiveRate)
    ? Math.ceil(Math.round(proactiveRate * 1000) / 10)
    : null;
  const showDen = st.attended + st.noShows + st.cancelledWithNotice;
  const c = (k: string) => n?.counters[k] ?? 0;
  const inviteYes = n?.kind === "consent" ? (c("reveals") ? c("revealYes") / c("reveals") : 0) : st.invites ? st.accepts / st.invites : 0;
  const byOrigin: Record<string, number> = {};
  for (const o of s.opps.values()) if (o.source !== "shadow" && s.inRange(o.createdAt) && s.matchOpp(o, { range: true, members: true, stateGroup: true })) { const k = originLabel(originOf(o)); byOrigin[k] = (byOrigin[k] ?? 0) + 1; }
  const byState: Record<string, number> = {};
  let metSomeone = 0;
  for (const m of s.members.values()) {
    if (!s.inBorough(m) || !s.matchMemberDomain(m)) continue;
    byState[m.state] = (byState[m.state] ?? 0) + 1;
    if (m.counters.meetings > 0) metSomeone++;
  }

  const pointsOf = (key: string) => (ts?.series?.[key] ?? []).map(p => p.value);
  const labels = ts?.labels ?? [];
  const allSeries: TimeSeriesSeries[] = [
    { id: "signups", label: "Signups", values: pointsOf("signups"), color: "chart-1", format: num },
    { id: "visits", label: "Visits", values: pointsOf("visits"), color: "chart-2", format: num },
    { id: "proposals", label: "Proposals", values: pointsOf("proposals"), color: "chart-3", format: num },
    { id: "meetings", label: "Meetings", values: pointsOf("meetings"), color: "chart-4", format: num },
    { id: "messages", label: "Messages", values: pointsOf("messages"), color: "chart-5", format: num },
    { id: "stops", label: "STOPs", values: pointsOf("stops"), color: "chart-6", format: num },
  ];
  const chartSeries = allSeries.filter(sr => sr.values.length > 0);

  return (
    <div className="flex flex-col gap-4">
      {anomalies && anomalies.alerts.length > 0 && (
        <div className="flex flex-col gap-2">
          {anomalies.alerts.slice(0, 4).map(a => (
            <Alert key={a.id} variant={a.severity === "critical" ? "destructive" : a.severity === "warn" ? "warn" : "info"}>
              <span className="font-medium">{humanize(a.metric)}:</span> {a.message} (observed {a.observed.toFixed(2)} vs expected {a.expected.toFixed(2)})
            </Alert>
          ))}
        </div>
      )}
      <KpiGrid className="lg:grid-cols-4">
        <Kpi label="messages / member / week" value={(st.messages / Math.max(1, st.joined) / weeks).toFixed(1)} sparkline={pointsOf("messages")} delta={deltaOf(pointsOf("messages"))} />
        <Kpi
          label="proactive / member / week"
          value={proactiveHundredths === null ? "–" : (proactiveHundredths / 100).toFixed(2)}
          tone={proactiveHundredths !== null && proactiveWarns(proactiveHundredths) ? "warn" : undefined}
          target={maxProactiveHundredths / 100}
          title={proactiveHundredths !== null ? "Observed membership time from PRD 28.2 scorecard" : `Budget: normal <= ${maxProactiveHundredths / 100} proactive messages per member per week`}
        />
        <Kpi label="invite yes rate" value={pct(inviteYes)} sparkline={pointsOf("proposals")} delta={deltaOf(pointsOf("proposals"))} title={n?.kind === "consent" ? "Yes answers to revealed invitations" : "Accepts per invite sent"} />
        <Kpi label={`show rate · ${st.noShows} no-shows · ${st.cancelledWithNotice} with notice`} value={pct(showDen ? st.attended / showDen : 0)} sparkline={pointsOf("meetings")} delta={deltaOf(pointsOf("meetings"))} />
        <Kpi label="mean enjoyment" value={st.enjoymentN ? pct(st.enjoymentSum / st.enjoymentN) : "–"} />
        <Kpi label="members who met someone" value={num(metSomeone)} sparkline={pointsOf("signups")} delta={deltaOf(pointsOf("signups"))} title="Members in the selected area with at least one held meeting, all time" />
        {game && <Kpi label="precision (truth)" value={pct(st.oracleJudged ? st.compatible / st.oracleJudged : 0)} title="Proposals the hidden truth says were truly compatible" />}
        {game && <Kpi label="unsafe" value={num(st.unsafe)} tone={st.unsafe ? "destructive" : "ok"} title="Proposals the hidden truth says were unsafe" />}
        <Kpi label="opt-outs" value={num(st.optOuts)} tone={st.optOuts ? "warn" : undefined} sparkline={pointsOf("stops")} />
      </KpiGrid>

      <InspectorSection
        title="Activity & outcome trends"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Segments aria-label="Granularity" value={granularity} onValueChange={v => setGranularity(v as "hour" | "day" | "week")} options={[{ value: "hour", label: "Hourly" }, { value: "day", label: "Daily" }, { value: "week", label: "Weekly" }]} />
            <Segments aria-label="Chart type" value={variant} onValueChange={v => setVariant(v as "line" | "area" | "bar")} options={[{ value: "area", label: "Area" }, { value: "line", label: "Line" }, { value: "bar", label: "Bar" }]} />
          </div>
        }
      >
        <TimeSeriesChart labels={labels} series={chartSeries} variant={variant} empty="Run the simulation or widen the range to populate trend series." />
      </InspectorSection>

      {n?.kind === "consent" && (
        <div className="flex flex-col gap-1 text-sm">
          <p>requests {num(n.requests.total)} · fulfilled {num(n.requests.fulfilled)} · plans {num(n.requests.plans)}</p>
          {!st.growth && <p>growth asks {num(c("growthAsks"))} · invites {num(c("invitesSent"))} · joined {num(c("inviteesJoined"))}</p>}
        </div>
      )}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {st.scorecard && <InspectorSection title="Scorecard (PRD 28.2)"><Scorecard rows={st.scorecard} /></InspectorSection>}
        <Growth />
        {metricsSectionShown("BiasSection", staff) && <InspectorSection title="Bias monitor (weekly)"><BiasMonitor /></InspectorSection>}
        {metricsSectionShown("CostSection", staff) && <InspectorSection title="Cost (estimated)"><CostPanel /></InspectorSection>}
      </div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <InspectorSection title="Proposals by origin"><MeterBars rows={rowsOf(byOrigin, k => k)} empty={s.nothing()} /></InspectorSection>
        <InspectorSection title="Relationships learned"><MeterBars rows={rowsOf(Object.fromEntries(learned.map(k => [k, st.edgesByType[k] ?? 0])))} empty={s.nothing()} /></InspectorSection>
        <InspectorSection title="Members by state"><MeterBars rows={rowsOf(byState)} empty={s.nothing()} /></InspectorSection>
      </div>
    </div>
  );
}

function CohortsView() {
  const s = useStore();
  const [data, setData] = useState<CoreCohortMatrix | null>(null);
  const [error, setError] = useState("");
  const city = s.selectedCity === "all" ? undefined : s.selectedCity;
  const throttledVersion = useThrottledVersion(s.version);
  useEffect(() => {
    const controller = new AbortController();
    void store.analyticsCohorts({ city }, controller.signal).then(r => {
      if (controller.signal.aborted) return;
      if (r.data) { setData(r.data); setError(""); }
      else if (r.error) setError(r.error);
    });
    return () => { controller.abort(); };
  }, [s.app, s.mode, city, throttledVersion]);

  if (error) return <Alert variant="destructive">{error}</Alert>;
  if (!data) return <p className="text-sm text-muted-foreground">Loading cohorts…</p>;

  const columns = data.horizons.map(h => `D${h}`);
  const rows: UiCohortRow[] = data.rows.map(r => ({
    key: r.cohortWeek,
    label: r.cohortWeek,
    size: r.cohortSize,
    retention: data.horizons.map(h => (r.suppressed ? null : r.retention[h] ?? null)),
  }));
  const drivers: CohortDriver[] = data.drivers
    .filter(d => !d.suppressed)
    .map(d => ({
      key: d.driverId,
      label: d.label,
      liftPct: Math.round(d.lift * 100),
      sampleSize: d.exposedCount,
      title: `Exposed D30: ${pct(d.exposedD30Rate)} vs baseline ${pct(d.baselineD30Rate)}`,
    }));

  return (
    <InspectorSection title="Retention cohorts & drivers">
      <CohortMatrix columns={columns} rows={rows} minCohortSize={data.kFloor} drivers={drivers} />
    </InspectorSection>
  );
}

const templateColumns: DataColumn[] = [
  { key: "template", label: "Template" },
  { key: "channel", label: "Channel" },
  { key: "sent", label: "Sent", numeric: true },
  { key: "reply", label: "Reply", numeric: true },
  { key: "conv", label: "Convert", numeric: true },
  { key: "stop", label: "STOP", numeric: true },
];

const demandColumns: DataColumn[] = [
  { key: "lane", label: "Desire lane" },
  { key: "open", label: "Open 7d", numeric: true },
  { key: "fulfilled", label: "Fulfilled 7d", numeric: true },
  { key: "unfulfilled", label: "Unfulfilled", numeric: true },
];

function DemandHeatmapView() {
  const s = useStore();
  const [heatmap, setHeatmap] = useState<OutreachHeatmap | null>(null);
  const [anomalies, setAnomalies] = useState<AnalyticsAnomaliesResponse | null>(null);
  const [error, setError] = useState("");
  const city = s.selectedCity === "all" ? undefined : s.selectedCity;
  const throttledVersion = useThrottledVersion(s.version);

  useEffect(() => {
    const controller = new AbortController();
    void store.analyticsHeatmap({ city }, controller.signal).then(r => {
      if (controller.signal.aborted) return;
      if (r.data) { setHeatmap(r.data); setError(""); }
      else if (r.error) setError(r.error);
    });
    void store.analyticsAnomalies({ city }, controller.signal).then(r => { if (!controller.signal.aborted && r.data) setAnomalies(r.data); });
    return () => { controller.abort(); };
  }, [s.app, s.mode, city, throttledVersion]);

  if (error) return <Alert variant="destructive">{error}</Alert>;
  if (!heatmap) return <p className="text-sm text-muted-foreground">Loading heatmap…</p>;

  const gridOf = (pick: (cell: OutreachHeatmap["cells"][number]) => number) => {
    const grid = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
    for (const cell of heatmap.cells) {
      if (cell.dayOfWeek >= 0 && cell.dayOfWeek < 7 && cell.hour >= 0 && cell.hour < 24) {
        grid[cell.dayOfWeek]![cell.hour] = pick(cell);
      }
    }
    return grid;
  };

  const metrics: HeatmapMetric[] = [
    { key: "sent", label: "Activity / Sent", values: gridOf(c => c.sent), format: num },
    { key: "reply", label: "Reply rate", values: gridOf(c => c.replyRate), format: v => pct(v, 1) },
    { key: "conversion", label: "Conversion", values: gridOf(c => c.conversionRate), format: v => pct(v, 1) },
    { key: "stop", label: "STOP rate", values: gridOf(c => c.stopRate), format: v => pct(v, 1) },
    { key: "rate429", label: "429 rate", values: gridOf(c => c.rateLimit429Rate), format: v => pct(v, 1) },
  ];

  const intentDemand = anomalies?.intentDemand ?? [];

  return (
    <div className="flex flex-col gap-6">
      <InspectorSection title={`7×24 activity, response & STOP heatmap (${num(heatmap.totalSent)} sends)`}>
        <HeatmapGrid metrics={metrics} />
      </InspectorSection>
      <div className="grid gap-6 lg:grid-cols-2">
        <InspectorSection title="Demand vs supply by desire lane">
          {intentDemand.length > 0 ? (
            <DataTable columns={demandColumns}>
              {intentDemand.map((d, idx) => {
                const laneName = typeof d.desireLane === "string" && d.desireLane ? d.desireLane : "unknown";
                const open = Number.isFinite(d.openRequests7d) ? d.openRequests7d : 0;
                const fulfilled = Number.isFinite(d.fulfilledProposals7d) ? d.fulfilledProposals7d : 0;
                const unfulfilled = Number.isFinite(d.unfulfilledDemandRatio) ? d.unfulfilledDemandRatio : (open > 0 ? Math.max(0, 1 - fulfilled / open) : 0);
                return (
                  <TableRow key={`${d.appId ?? ""}:${d.city ?? ""}:${laneName}:${idx}`}>
                    <DataCell>{humanize(laneName)}{d.city ? <span className="ml-1.5 text-xs text-muted-foreground">{d.city.toUpperCase()}</span> : null}</DataCell>
                    <DataCell numeric>{num(open)}</DataCell>
                    <DataCell numeric>{num(fulfilled)}</DataCell>
                    <DataCell numeric className={unfulfilled > 0.5 ? "text-warn" : "text-ok"}>{pct(unfulfilled)}</DataCell>
                  </TableRow>
                );
              })}
            </DataTable>
          ) : (
            <EmptyState title="No desire-lane demand signals yet." />
          )}
        </InspectorSection>
        <InspectorSection title="Outreach template lift">
          <DataTable columns={templateColumns} empty="No template lift rows yet.">
            {heatmap.templateLift.slice(0, 20).map(t => (
              <TableRow key={`${t.templateId}:${t.channel}`}>
                <DataCell>{t.templateId}</DataCell>
                <DataCell muted>{t.channel}</DataCell>
                <DataCell numeric>{num(t.sent)}</DataCell>
                <DataCell numeric>{pct(t.replyRate, 1)}</DataCell>
                <DataCell numeric>{pct(t.conversionRate, 1)}</DataCell>
                <DataCell numeric className={t.stopGuardrailBreached ? "text-destructive" : undefined}>{pct(t.stopRate, 1)}</DataCell>
              </TableRow>
            ))}
          </DataTable>
        </InspectorSection>
      </div>
    </div>
  );
}

const TRACE_STATUS_MAP: Record<string, TraceSpan["status"]> = {
  ok: "ok",
  fallback: "fallback",
  leak_blocked: "leak_blocked",
  flagged: "flagged",
  error: "error",
  budget_blocked: "flagged",
};

function TrajectoriesView() {
  const s = useStore();
  const [kind, setKind] = useState("all");
  const [status, setStatus] = useState("all");
  const [entityId, setEntityId] = useState("");
  const [list, setList] = useState<TrajectoriesListResponse | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TrajectoryDetailResponse | null>(null);
  const [error, setError] = useState("");

  const listAbortRef = useRef<AbortController | null>(null);
  const entityIdRef = useRef(entityId);
  entityIdRef.current = entityId;
  const load = useCallback(() => {
    setList(null);
    setDetail(null);
    setSelectedId(null);
    setError("");
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    void store.trajectories({ kind, status, entityId: entityIdRef.current.trim() || undefined, limit: 80 }, controller.signal).then(r => {
      if (controller.signal.aborted) return;
      if (r.data) {
        setList(r.data);
        setError("");
      } else if (r.error) {
        setError(r.error);
      }
    });
  }, [kind, status]);
  useEffect(() => {
    load();
    return () => { listAbortRef.current?.abort(); };
  }, [s.app, s.mode, load]);

  const selected = list?.traces.find(t => t.traceId === selectedId);
  const grant = selected?.entityType === "member" && selected.entityId ? s.revealFor(selected.entityId) : undefined;
  useEffect(() => {
    setDetail(null);
    if (!selectedId) return;
    const controller = new AbortController();
    const expire = () => {
      controller.abort();
      setDetail(null);
    };
    const timer = grant && setInterval(() => {
      if (store.revealFor(grant.memberId)?.until !== grant.until) expire();
    }, 1000);
    void store.trajectoryDetail(selectedId, controller.signal, grant).then(r => {
      if (controller.signal.aborted) return;
      if (grant && store.revealFor(grant.memberId)?.until !== grant.until) return expire();
      if (r.error) setError(r.error);
      setDetail(r.data ?? null);
    });
    return () => { controller.abort(); clearInterval(timer); };
  }, [selectedId, grant?.until]);

  const spans: TraceSpan[] = useMemo(() => {
    const raw = detail?.traceId === selectedId ? detail.spans : [];
    if (!raw.length) return [];
    const base = Math.min(...raw.map(x => x.startedAt));
    return raw.map(sp => {
      let input: unknown;
      let output: unknown;
      if (sp.payloadState === "shredded") {
        input = "[crypto-shredded]";
        output = "[crypto-shredded]";
      } else if (sp.payloadState === "redacted") {
        input = "[redacted for role]";
        output = "[redacted for role]";
      } else if (sp.payload) {
        const p = sp.payload as Record<string, unknown>;
        if ("prompt" in p || "request" in p) {
          input = p.prompt ?? p.request;
          const rest = Object.fromEntries(Object.entries(p).filter(([k]) => k !== "prompt" && k !== "request"));
          output = "completion" in p ? p.completion : "response" in p ? p.response : Object.keys(rest).length ? rest : undefined;
        } else {
          output = p;
        }
      }
      const attrs: Record<string, string | number | boolean | null> = { ...(sp.tags ?? {}) };
      if (sp.metrics?.provider) attrs.provider = sp.metrics.provider;
      if (sp.metrics?.inputTokens !== undefined) attrs.inputTokens = sp.metrics.inputTokens;
      if (sp.metrics?.outputTokens !== undefined) attrs.outputTokens = sp.metrics.outputTokens;
      if (sp.metrics?.reasoningTokens !== undefined) attrs.reasoningTokens = sp.metrics.reasoningTokens;
      return {
        id: sp.spanId,
        parentId: sp.parentSpanId,
        name: sp.name,
        service: sp.kind,
        startMs: Math.max(0, sp.startedAt - base),
        durationMs: Math.max(1, sp.durationMs),
        status: TRACE_STATUS_MAP[sp.status] ?? "ok",
        tokens: sp.metrics ? (sp.metrics.inputTokens ?? 0) + (sp.metrics.outputTokens ?? 0) : undefined,
        costUsd: sp.metrics?.costMicros ? sp.metrics.costMicros / 1_000_000 : undefined,
        model: sp.metrics?.model,
        ...(input !== undefined ? { input } : {}),
        ...(output !== undefined ? { output } : {}),
        attributes: attrs,
      };
    });
  }, [detail, selectedId]);

  return (
    <div className="flex flex-col gap-3">
      <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); load(); }}>
        <Select className="h-8 w-36" aria-label="Trajectory kind" value={kind} onValueChange={setKind}>
          <SelectItem value="all">All kinds</SelectItem>
          <SelectItem value="turn">Turn</SelectItem>
          <SelectItem value="llm">LLM</SelectItem>
          <SelectItem value="match_run">Match run</SelectItem>
          <SelectItem value="review_judge">Review judge</SelectItem>
          <SelectItem value="outreach">Outreach</SelectItem>
          <SelectItem value="funnel">Funnel</SelectItem>
          <SelectItem value="safety">Safety</SelectItem>
        </Select>
        <Select className="h-8 w-36" aria-label="Trajectory status" value={status} onValueChange={setStatus}>
          <SelectItem value="all">All statuses</SelectItem>
          <SelectItem value="ok">OK</SelectItem>
          <SelectItem value="fallback">Fallback</SelectItem>
          <SelectItem value="flagged">Flagged</SelectItem>
          <SelectItem value="leak_blocked">Leak blocked</SelectItem>
          <SelectItem value="error">Error</SelectItem>
        </Select>
        <Input className="h-8 w-44" aria-label="Filter by entity id" placeholder="Member / opp id…" value={entityId} onChange={e => setEntityId(e.target.value)} />
        <Button variant="outline" size="sm" type="submit">Refresh</Button>
        {list && <span className="ml-auto text-xs text-muted-foreground">driver: {list.driver} · {list.traces.length} traces</span>}
      </form>
      {error && <Alert variant="destructive">{error}</Alert>}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="flex max-h-96 flex-col gap-1 overflow-y-auto rounded-md border border-border p-2">
          {(list?.traces ?? []).map(t => (
            <Button
              key={t.traceId}
              variant={selectedId === t.traceId ? "secondary" : "ghost"}
              size="sm"
              className="h-auto flex-col items-start gap-0.5 py-2 text-left font-normal"
              onClick={() => { setError(""); setSelectedId(t.traceId); }}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="font-mono text-xs">{t.traceId.slice(0, 12)}</span>
                <StatusMark tone={t.status === "ok" ? "ok" : t.status === "error" || t.status === "leak_blocked" ? "destructive" : "warn"} label={humanize(t.status)} showLabel />
              </div>
              <FactLine parts={[humanize(t.kind), `${t.spanCount} spans`, `${t.durationMs}ms`, t.costMicros > 0 ? `$${(t.costMicros / 1_000_000).toFixed(4)}` : undefined]} />
            </Button>
          ))}
          {!list && !error && <p className="p-2 text-sm text-muted-foreground">Loading trajectories…</p>}
          {list && !list.traces.length && <EmptyState title="No trajectories recorded yet." />}
        </div>
        <div className="min-w-0 lg:col-span-2">
          {selectedId ? (
            <TraceWaterfall spans={spans} />
          ) : (
            <EmptyState title="Select a trajectory to inspect its span waterfall." />
          )}
        </div>
      </div>
    </div>
  );
}

const SLICE_METRICS: SliceOption[] = [
  { value: "verified_signups", label: "Verified signups" },
  { value: "site_visits", label: "Site visits" },
  { value: "proposals", label: "Proposals" },
  { value: "irl_meetings", label: "IRL meetings" },
  { value: "retained_d30", label: "Retained D30" },
  { value: "outreach_sent", label: "Outreach sent" },
  { value: "spend_cents", label: "Spend (cents)" },
  { value: "stop_rate", label: "STOP rate" },
];

const SLICE_DIMENSIONS: SliceOption[] = [
  { value: "none", label: "No breakdown" },
  { value: "appId", label: "App" },
  { value: "city", label: "City" },
  { value: "desireLane", label: "Desire lane" },
  { value: "channel", label: "Channel" },
  { value: "campaignId", label: "Campaign" },
  { value: "ageBand", label: "Age band" },
  { value: "entrySurface", label: "Entry surface" },
];

const GRAN_TO_API: Record<UiSliceQuery["granularity"], SliceGranularity> = { "1h": "hour", "1d": "day", "1w": "week" };

function ExplorerView() {
  const s = useStore();
  const [query, setQuery] = useState<UiSliceQuery>({ metric: "verified_signups", groupBy: "city", granularity: "1d", chartType: "bar" });
  const [result, setResult] = useState<SliceResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [sqlError, setSqlError] = useState<string | undefined>();
  const [sqlColumns, setSqlColumns] = useState<string[]>([]);
  const [sqlRows, setSqlRows] = useState<Record<string, string | number | null>[]>([]);

  const apiQuery = useMemo(() => ({
    metric: query.metric as SliceMetric,
    groupBy: query.groupBy === "none" ? [] : [query.groupBy as SliceDimension],
    granularity: GRAN_TO_API[query.granularity],
    filter: s.selectedCity === "all" ? undefined : { city: s.selectedCity },
  }), [query, s.selectedCity]);

  const throttledVersion = useThrottledVersion(s.version);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void store.analyticsSlice(apiQuery, controller.signal).then(r => {
      if (controller.signal.aborted) return;
      setLoading(false);
      if (r.data && Array.isArray(r.data.rows)) setResult(r.data);
    });
    return () => { controller.abort(); };
  }, [apiQuery, s.app, s.mode, throttledVersion]);

  const { labels, series, rows } = useMemo(() => {
    const rawRows = result?.rows ?? [];
    const buckets = [...new Set(rawRows.map(r => r.bucket))].sort();
    const groups = [...new Set(rawRows.map(r => Object.values(r.dimensions).join(" / ") || "Total"))];
    const palette = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6"] as const;
    const seriesOut: TimeSeriesSeries[] = groups.slice(0, 6).map((g, i) => ({
      id: g,
      label: g,
      color: palette[i % palette.length],
      values: buckets.map(b => {
        const hit = rawRows.find(r => r.bucket === b && (Object.values(r.dimensions).join(" / ") || "Total") === g);
        return !hit || hit.suppressed ? null : hit.value;
      }),
    }));
    const tableRows: SliceTableRow[] = rawRows.map((r, i) => ({
      key: `${r.bucket}-${i}`,
      bucket: r.bucket,
      group: Object.values(r.dimensions).join(" / ") || "Total",
      value: r.suppressed ? 0 : r.value,
      formattedValue: r.suppressed ? `<${result?.kFloor ?? 5}` : num(r.value),
    }));
    return { labels: buckets, series: seriesOut, rows: tableRows };
  }, [result]);

  const handleExport = async (format: "csv" | "json") => {
    if (format === "json") {
      downloadTextFile(`observatory-slice-${query.metric}.json`, JSON.stringify(result ?? {}, null, 2), "application/json");
      return;
    }
    const r = await store.analyticsSliceCsv(apiQuery);
    if (r.csv !== undefined) downloadTextFile(`observatory-slice-${query.metric}.csv`, r.csv, "text/csv");
    else store.toast(r.error ?? "Export failed", "bad");
  };

  const handleRunSql = async (sql: string) => {
    setSqlError(undefined);
    const r = await store.analyticsSlice({ sql });
    if (r.data && Array.isArray(r.data.columns)) {
      setSqlColumns(r.data.columns);
      setSqlRows((r.data.rows ?? []).map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "boolean" ? String(v) : v]))));
    } else {
      setSqlError(r.error ?? r.data?.error ?? "SQL query refused");
    }
  };

  const canSql = s.can("analyst") || s.can("engineer");

  return (
    <SliceExplorer
      metrics={SLICE_METRICS}
      dimensions={SLICE_DIMENSIONS}
      query={query}
      onQueryChange={setQuery}
      labels={labels}
      series={series}
      rows={rows}
      loading={loading}
      onExport={fmt => void handleExport(fmt)}
      enableSql={canSql}
      initialSql="SELECT day, app_id, stage, SUM(unique_actors) AS actors FROM analytics.funnel_daily GROUP BY 1, 2, 3 ORDER BY 1 DESC LIMIT 50"
      onRunSql={sql => void handleRunSql(sql)}
      sqlError={sqlError}
      sqlColumns={sqlColumns}
      sqlRows={sqlRows}
    />
  );
}

const trafficColumns: DataColumn[] = [
  { key: "at", label: "Time" },
  { key: "service", label: "Service" },
  { key: "req", label: "Request" },
  { key: "fault", label: "Fault / Hook" },
  { key: "status", label: "Status", numeric: true },
  { key: "latency", label: "Latency", numeric: true },
];

const controlReqColumns: DataColumn[] = [
  { key: "at", label: "Time" },
  { key: "req", label: "Request" },
  { key: "fault", label: "Fault" },
  { key: "status", label: "Status", numeric: true },
  { key: "latency", label: "Duration", numeric: true },
];

const manifestColumns: DataColumn[] = [
  { key: "service", label: "Service" },
  { key: "kind", label: "Kind" },
  { key: "status", label: "Status" },
  { key: "env", label: "Base URL Env" },
  { key: "aliases", label: "Aliases" },
];

const BASE_MOCK_SERVICES = [
  "llm",
  "blooio",
  "twilio",
  "venues",
  "events",
  "luma",
  "discovery",
  "email",
  "social",
  "ads",
  "turnstile",
  "workers_ai",
  "cf_access",
  "s3",
  "stripe",
  "tremendous",
  "ops",
] as const;

const STATE_SLICE_OPTIONS = [
  "llm",
  "blooio",
  "twilio",
  "venues",
  "events",
  "email",
  "social",
  "ads",
  "workers_ai",
  "s3",
  "stripe",
  "ops",
  "apollo",
  "beacon",
  "dub",
  "cloud_auth",
  "devices",
  "wda",
  "gmail_web",
  "jobs",
  "dating",
  "exchange",
  "rentahuman",
  "webhooks_sink",
  "citizens",
  "layer2",
] as const;

const CITIZEN_ARCHETYPE_OPTIONS = [
  "enthusiastic_responder",
  "skeptical_objector",
  "slow_ghoster",
  "permanent_ignorer",
  "hard_stop_optout",
  "hostile_spam_reporter",
  "hard_bounce_invalid",
  "soft_bounce_then_deliver",
  "out_of_office_auto",
  "underage_minor_13_17",
  "catfish_sybil_fraud",
  "already_member_or_stopped",
  "busy_founder_hiring",
  "freelancer_gig_seeker",
  "venue_owner_event_host",
  "dating_prospect_connector",
] as const;

const CITIZEN_TRIGGER_ACTIONS = [
  { action: "accept_linkedin", label: "Accept LI" },
  { action: "reply_positive", label: "Reply+" },
  { action: "reply_stop", label: "STOP" },
  { action: "reply_ooo", label: "OOO" },
  { action: "bounce_hard", label: "Bounce" },
  { action: "click_dub", label: "Click Dub" },
] as const;

const citizenColumns: DataColumn[] = [
  { key: "name", label: "Citizen" },
  { key: "city", label: "City" },
  { key: "archetype", label: "Archetype" },
  { key: "linkedin", label: "LinkedIn" },
  { key: "email", label: "Apollo Email" },
  { key: "activity", label: "Touches / Replies", numeric: true },
  { key: "member", label: "Member" },
];

const FAULT_SERVICE_PATHS: Record<string, string> = {
  "*": "*",
  llm: "/llm/*",
  blooio: "/blooio/*",
  twilio: "/twilio/*",
  venues: "/venues/*",
  events: "/events/*",
  luma: "/ops/luma/*",
  discovery: "/discovery/*",
  email: "/email/*",
  social: "/social/*",
  ads: "/ads/*",
  turnstile: "/turnstile/*",
  workers_ai: "/cf/*",
  cf_access: "/cf-access/*",
  s3: "/s3/*",
  stripe: "/ops/stripe/*",
  tremendous: "/ops/tremendous/*",
  ops: "/ops/*",
};

type EmulateSubTab = "traffic" | "requests" | "citizens" | "state" | "manifest";
type FaultMode = "429" | "500" | "503" | "latency" | "stall";

function citizenIdOf(c: EmulateControlCitizen): string {
  return c.citizenId ?? c.id ?? c.name;
}

function citizenToneOf(c: EmulateControlCitizen): "ok" | "warn" | "destructive" | "neutral" {
  if (c.state?.convertedMemberId) return "ok";
  if (c.state?.stopped || c.state?.bounced || c.state?.spamReported) return "destructive";
  if ((c.state?.repliesSent ?? 0) > 0 || c.state?.linkedinConnection === "1st") return "warn";
  return "neutral";
}

export function MockTrafficPanel() {
  const s = useStore();
  const canWriteMocks = s.can("engineer");
  const [subTab, setSubTab] = useState<EmulateSubTab>("traffic");
  const [service, setService] = useState("all");
  const [traffic, setTraffic] = useState<MockTrafficResponse | null>(null);
  const [rules, setRules] = useState<MockChaosRule[]>([]);
  const [manifest, setManifest] = useState<EmulatorManifestResponse | null>(null);
  const [controlReqs, setControlReqs] = useState<EmulateControlRequestEntry[]>([]);
  const [controlReqsTotal, setControlReqsTotal] = useState<number | null>(null);
  const [selectedReqKey, setSelectedReqKey] = useState<string | null>(null);
  const [citizens, setCitizens] = useState<EmulateControlCitizen[]>([]);
  const [citizensTotal, setCitizensTotal] = useState<number | null>(null);
  const [citizenCity, setCitizenCity] = useState("all");
  const [citizenArchetype, setCitizenArchetype] = useState("all");
  const [citizenQuery, setCitizenQuery] = useState("");
  const [selectedCitizenId, setSelectedCitizenId] = useState<string | null>(null);
  const [selectedCitizenDetail, setSelectedCitizenDetail] = useState<EmulateControlCitizen | null>(null);
  const [controlState, setControlState] = useState<unknown>(null);
  const [stateSlice, setStateSlice] = useState("all");
  const [armedFaults, setArmedFaults] = useState<EmulateControlFault[]>([]);
  const [faultService, setFaultService] = useState("llm");
  const [faultPath, setFaultPath] = useState("/llm/*");
  const [faultMode, setFaultMode] = useState<FaultMode>("429");
  const [faultDelayMs, setFaultDelayMs] = useState(500);
  const [faultRetryAfter, setFaultRetryAfter] = useState(5);
  const [faultCount, setFaultCount] = useState(1);
  const [manifestFilter, setManifestFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [forbidden, setForbidden] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setForbidden(false);
  }, [s.app, s.mode, s.authEpoch]);

  const load = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const signal = controller.signal;
    void store.mockTraffic({ service, limit: 60 }, signal).then(r => {
      if (signal.aborted) return;
      if (r.status === 403) {
        setForbidden(true);
        setError(r.error ?? "Mock traffic is unavailable for this role or mode");
        return;
      }
      if (r.data) { setTraffic(r.data); setError(""); }
      else if (r.error) setError(r.error);
    });
    void store.mockChaos(signal).then(r => {
      if (!signal.aborted && r.data?.rules) setRules(r.data.rules);
    });
    void store.mockControlFaults(undefined, signal).then(r => {
      if (!signal.aborted && Array.isArray(r.data?.armed)) setArmedFaults(r.data.armed);
    });
    void store.mockManifest(signal).then(r => {
      if (!signal.aborted && r.data) setManifest(r.data);
    });
    if (subTab === "requests") {
      const reqPathPrefix = service !== "all"
        ? (FAULT_SERVICE_PATHS[service]?.replace(/\*+$/, "") || `/${service}/`)
        : undefined;
      void store.mockControlRequests({ ...(reqPathPrefix ? { path: reqPathPrefix } : {}), limit: 80 }, signal).then(r => {
        if (!signal.aborted && Array.isArray(r.data?.requests)) {
          setControlReqs(r.data.requests);
          setControlReqsTotal(typeof r.data.total === "number" ? r.data.total : r.data.requests.length);
        }
      });
    } else if (subTab === "citizens") {
      void store.mockControlCitizens(
        {
          city: citizenCity !== "all" ? citizenCity : undefined,
          archetype: citizenArchetype !== "all" ? citizenArchetype : undefined,
          q: citizenQuery.trim() || undefined,
          limit: 120,
        },
        signal,
      ).then(r => {
        if (!signal.aborted && r.data) {
          const list = Array.isArray(r.data.citizens) ? r.data.citizens : [];
          setCitizens(list);
          setCitizensTotal(typeof r.data.total === "number" ? r.data.total : list.length);
        }
      });
    } else if (subTab === "state") {
      void store.mockControlState({ service: stateSlice }, signal).then(r => {
        if (!signal.aborted && r.data) setControlState(r.data.state ?? r.data);
      });
    }
  }, [service, subTab, stateSlice, citizenCity, citizenArchetype, citizenQuery]);

  useEffect(() => {
    if (!selectedCitizenId || subTab !== "citizens") {
      setSelectedCitizenDetail(null);
      return;
    }
    const controller = new AbortController();
    void store.mockControlCitizen(selectedCitizenId, controller.signal).then(r => {
      if (!controller.signal.aborted && r.data?.citizen) {
        setSelectedCitizenDetail(r.data.citizen);
      }
    });
    return () => { controller.abort(); };
  }, [selectedCitizenId, subTab, citizens]);

  useEffect(() => {
    if (forbidden) return;
    load();
    const h = setInterval(load, 2500);
    return () => {
      clearInterval(h);
      abortRef.current?.abort();
    };
  }, [s.app, s.mode, forbidden, load]);

  const serviceOptions = useMemo(() => {
    const set = new Set<string>(BASE_MOCK_SERVICES);
    for (const key of Object.keys(traffic?.stats?.byService ?? {})) set.add(key);
    for (const item of manifest?.services ?? []) set.add(item.service);
    return [...set].sort();
  }, [traffic?.stats?.byService, manifest?.services]);

  const removeRule = async (id: string) => {
    const r = await store.deleteMockChaos(id);
    if (r.error) {
      setError(r.error);
      store.toast(r.error, "bad");
      return;
    }
    if (r.data?.rules) setRules(r.data.rules);
    else load();
    store.toast(id === "all" ? "Cleared chaos rules" : `Removed chaos rule ${id}`, "good");
  };

  const handleRemoveArmedFault = async (id: string) => {
    setBusy(true);
    try {
      const r = await store.clearMockControlFaults({ id });
      if (r.error) {
        setError(r.error);
        store.toast(r.error, "bad");
        return;
      }
      if (r.data?.armed) setArmedFaults(r.data.armed);
      if (r.data?.chaosRules) setRules(r.data.chaosRules);
      setError("");
      store.toast(`Removed fault ${id}`, "good");
    } finally {
      setBusy(false);
    }
  };

  const handleArmFault = async () => {
    setBusy(true);
    try {
      const trimmedPath = faultPath.trim();
      const defaultPath = FAULT_SERVICE_PATHS[faultService];
      const useServiceExpansion = faultService !== "*" && (!trimmedPath || trimmedPath === defaultPath);
      const isInfinite = !Number.isFinite(faultCount) || faultCount <= 0;
      const payload: Record<string, unknown> = {
        ...(faultService !== "*" ? { service: faultService } : {}),
        ...(!useServiceExpansion && trimmedPath ? { path: trimmedPath } : {}),
        ...(isInfinite ? { remaining: 0, infinite: true } : { remaining: Math.floor(faultCount) }),
      };
      if (faultMode === "429") {
        payload.status = 429;
        if (faultRetryAfter > 0) payload.retryAfter = faultRetryAfter;
      } else if (faultMode === "500") {
        payload.status = 500;
      } else if (faultMode === "503") {
        payload.status = 503;
      } else if (faultMode === "latency") {
        payload.delayMs = Math.max(10, faultDelayMs);
      } else if (faultMode === "stall") {
        payload.stall = true;
      }
      const r = await store.armMockControlFault(payload);
      if (r.data?.armed) setArmedFaults(r.data.armed);
      if (r.data?.chaosRules) setRules(r.data.chaosRules);
      if (r.error) {
        setError(r.error);
        store.toast(r.error, "bad");
      } else {
        setError("");
        store.toast(`Armed ${faultMode} fault on ${faultService === "*" ? (trimmedPath || "*") : faultService}`, "good");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClearAllFaults = async () => {
    setBusy(true);
    try {
      const r = await store.armMockControlFault({ clear: true });
      if (r.data?.armed) setArmedFaults(r.data.armed);
      if (r.data?.chaosRules) setRules(r.data.chaosRules);
      if (r.error) {
        setError(r.error);
        store.toast(r.error, "bad");
      } else {
        setError("");
        store.toast("Cleared all armed faults and chaos rules", "good");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleTickCitizens = async (advanceMs?: number) => {
    setBusy(true);
    try {
      const r = await store.tickMockCitizens(advanceMs ? { advanceMs } : {});
      if (r.error) {
        setError(r.error);
        store.toast(r.error, "bad");
      } else {
        setError("");
        load();
        const count = typeof r.data?.executedCount === "number"
          ? r.data.executedCount
          : Array.isArray(r.data?.executed)
            ? r.data.executed.length
            : 0;
        store.toast(`Ticked citizens (${count} reactions)`, "good");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleTriggerCitizen = async (cid: string, action: string) => {
    setBusy(true);
    try {
      const r = await store.triggerMockCitizen(cid, { action });
      if (r.error) {
        setError(r.error);
        store.toast(r.error, "bad");
      } else {
        setError("");
        if (r.data?.citizen) setSelectedCitizenDetail(r.data.citizen);
        load();
        store.toast(`Triggered ${action} on ${cid}`, "good");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResetTwins = async () => {
    setBusy(true);
    try {
      const r = await store.resetMockControl({ all: true });
      if (r.error) {
        setError(r.error);
        store.toast(r.error, "bad");
      } else {
        setError("");
        setSelectedReqKey(null);
        setArmedFaults([]);
        setRules([]);
        load();
        store.toast("Reset all mock twins", "good");
      }
    } finally {
      setBusy(false);
    }
  };

  const entries = traffic?.entries ?? [];
  const total = traffic?.stats?.total ?? entries.length;
  const count429 = traffic?.stats?.byStatus?.["429"] ?? entries.filter(e => e.status === 429).length;
  const count5xx = Object.entries(traffic?.stats?.byStatus ?? {}).reduce((sum, [code, n]) => sum + (Number(code) >= 500 ? n : 0), 0);
  const filteredManifest = useMemo(() => {
    const rows = manifest?.services ?? [];
    const q = manifestFilter.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(m =>
      m.service.toLowerCase().includes(q)
      || m.kind.toLowerCase().includes(q)
      || (m.baseUrlEnv ?? "").toLowerCase().includes(q)
      || (m.baseUrlEnvs ?? []).some(env => env.toLowerCase().includes(q))
      || (m.aliases ?? []).some(a => a.toLowerCase().includes(q)));
  }, [manifest?.services, manifestFilter]);
  const keyOfReq = (req: EmulateControlRequestEntry, fallback: number): string =>
    req.id ?? (req.seq !== undefined ? `seq:${req.seq}` : `${req.ts ?? req.at ?? fallback}:${req.method}:${req.path}`);
  const selectedReq = selectedReqKey !== null
    ? controlReqs.find((req, idx) => keyOfReq(req, idx) === selectedReqKey) ?? null
    : null;

  return (
    <div className="flex flex-col gap-4">
      <InspectorSection
        title="Vibestack emulate control plane & fault armory"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Select className="h-8 w-40" aria-label="Mock service filter" value={service} onValueChange={setService}>
              <SelectItem value="all">All services</SelectItem>
              {serviceOptions.map(opt => <SelectItem key={opt} value={opt}>{opt}</SelectItem>)}
            </Select>
            <Button variant="outline" size="sm" onClick={() => { setForbidden(false); load(); }}>Refresh</Button>
            {canWriteMocks && (armedFaults.length > 0 || rules.length > 0) && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleClearAllFaults()}>
                Clear faults
              </Button>
            )}
            {canWriteMocks && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleResetTwins()}>
                Reset twins
              </Button>
            )}
          </div>
        }
      >
        {error && <Alert variant="warn">{error}</Alert>}
        <KpiGrid compact>
          <Kpi label="emulator" value={manifest?.healthy ? "Healthy" : manifest ? "Offline" : "Starting"} tone={manifest?.healthy ? "ok" : "warn"} />
          <Kpi label="manifest twins" value={manifest ? `${manifest.summary.verified}/${manifest.summary.total} verified` : "–"} />
          <Kpi label="mock requests" value={num(total)} />
          <Kpi label="429 rate-limited" value={num(count429)} tone={count429 > 0 ? "warn" : "ok"} />
          <Kpi label="5xx errors" value={num(count5xx)} tone={count5xx > 0 ? "destructive" : "ok"} />
          <Kpi label="armed faults" value={num(armedFaults.length + rules.filter(r => r.enabled).length)} tone={(armedFaults.length > 0 || rules.some(r => r.enabled)) ? "warn" : "ok"} />
        </KpiGrid>

        <div className="flex flex-col gap-2.5 rounded-md border border-border bg-muted/30 p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">Fault Armory (/__control/fault)</span>
            {manifest?.baseUrl && <span className="font-mono text-xs text-muted-foreground">{manifest.baseUrl}</span>}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Label className="flex flex-col gap-1 font-normal">
              <span className="text-xs text-muted-foreground">Service</span>
              <Select
                className="h-8 w-36"
                aria-label="Fault target service"
                value={faultService}
                onValueChange={next => {
                  setFaultService(next);
                  setFaultPath(FAULT_SERVICE_PATHS[next] ?? `/${next}/*`);
                }}
              >
                <SelectItem value="*">Any (*)</SelectItem>
                {serviceOptions.map(opt => <SelectItem key={opt} value={opt}>{opt}</SelectItem>)}
              </Select>
            </Label>
            <Label className="flex flex-col gap-1 font-normal">
              <span className="text-xs text-muted-foreground">Path prefix</span>
              <Input className="h-8 w-52 font-mono text-xs" aria-label="Fault path prefix" value={faultPath} onChange={e => setFaultPath(e.target.value)} placeholder="/llm/*" />
            </Label>
            <Label className="flex flex-col gap-1 font-normal">
              <span className="text-xs text-muted-foreground">Fault mode</span>
              <Select className="h-8 w-40" aria-label="Fault mode" value={faultMode} onValueChange={v => setFaultMode(v as FaultMode)}>
                <SelectItem value="429">429 Rate limit</SelectItem>
                <SelectItem value="500">500 Server error</SelectItem>
                <SelectItem value="503">503 Unavailable</SelectItem>
                <SelectItem value="latency">Latency (delayMs)</SelectItem>
                <SelectItem value="stall">Stall (hang)</SelectItem>
              </Select>
            </Label>
            {faultMode === "429" && (
              <Label className="flex flex-col gap-1 font-normal">
                <span className="text-xs text-muted-foreground">Retry-After (s)</span>
                <Input type="number" min={1} max={300} className="h-8 w-24" value={faultRetryAfter} onChange={e => setFaultRetryAfter(Number(e.target.value))} />
              </Label>
            )}
            {faultMode === "latency" && (
              <Label className="flex flex-col gap-1 font-normal">
                <span className="text-xs text-muted-foreground">Delay (ms)</span>
                <Input type="number" min={10} max={30000} className="h-8 w-24" value={faultDelayMs} onChange={e => setFaultDelayMs(Number(e.target.value))} />
              </Label>
            )}
            <Label className="flex flex-col gap-1 font-normal">
              <span className="text-xs text-muted-foreground">Hits (0=∞)</span>
              <Input type="number" min={0} max={1000} className="h-8 w-20" value={faultCount} onChange={e => setFaultCount(Number(e.target.value))} />
            </Label>
            <Button variant="primary" size="sm" disabled={busy || !canWriteMocks} onClick={() => void handleArmFault()}>Arm fault</Button>
          </div>
          {(armedFaults.length > 0 || rules.length > 0) && (
            <div className="flex flex-wrap items-center gap-2">
              {armedFaults.map((f, idx) => (
                <span key={f.id ?? `${f.path ?? f.service ?? "fault"}-${idx}`} className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-xs">
                  <StatusMark tone="warn" label={f.service ?? f.path ?? "*"} showLabel />
                  <span className="font-mono">
                    {f.stall ? "stall" : f.status ? `HTTP ${f.status}` : f.delayMs ? `${f.delayMs}ms` : "fault"}
                    {f.infinite || f.remaining === 0 ? " ×∞" : f.remaining !== undefined ? ` ×${f.remaining}` : ""}
                  </span>
                  {canWriteMocks && f.id && (
                    <Button variant="ghost" size="sm" className="h-5 px-1" aria-label={`Remove fault ${f.id}`} disabled={busy} onClick={() => void handleRemoveArmedFault(f.id!)}>×</Button>
                  )}
                </span>
              ))}
              {rules.map(rule => (
                <span key={rule.id} className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted px-2 py-1 text-xs">
                  <StatusMark tone={rule.enabled ? "warn" : "neutral"} label={rule.service} showLabel />
                  <span>{String(rule.fault.kind ?? rule.id)}</span>
                  {canWriteMocks && (
                    <Button variant="ghost" size="sm" className="h-5 px-1" aria-label={`Remove ${rule.id}`} onClick={() => void removeRule(rule.id)}>×</Button>
                  )}
                </span>
              ))}
            </div>
          )}
        </div>

        <Segments
          aria-label="Emulate control view"
          value={subTab}
          onValueChange={v => setSubTab(v as EmulateSubTab)}
          options={[
            { value: "traffic", label: `Traffic (${total})` },
            { value: "requests", label: `Control Requests (${controlReqsTotal ?? controlReqs.length})` },
            { value: "citizens", label: `Citizens (${citizensTotal ?? citizens.length})` },
            { value: "state", label: "Twin State" },
            { value: "manifest", label: `Manifest (${manifest?.summary.total ?? 0})` },
          ]}
        />

        {subTab === "traffic" && (
          <DataTable columns={trafficColumns} empty="No mock HTTP traffic recorded yet.">
            {entries.slice(0, 60).map((e, i) => (
              <TableRow key={e.id ?? `${e.ts}-${i}`}>
                <DataCell muted>{e.ts ? stamp(e.ts) : "–"}</DataCell>
                <DataCell>{e.service}</DataCell>
                <DataCell className="font-mono text-xs">{e.method} {e.path}</DataCell>
                <DataCell>
                  <div className="flex flex-wrap items-center gap-1">
                    {(e.chaosApplied || e.chaosRuleId) && <StatusMark tone="warn" label={e.chaosApplied ?? e.chaosRuleId!} showLabel />}
                    {(e.webhookTriggered?.length || e.webhook) && (
                      <StatusMark tone="ok" label={e.webhookTriggered?.length ? `hook:${e.webhookTriggered.join(",")}` : "hook"} showLabel />
                    )}
                    {!e.chaosApplied && !e.chaosRuleId && !e.webhook && !(e.webhookTriggered?.length) && <span className="text-muted-foreground">–</span>}
                  </div>
                </DataCell>
                <DataCell numeric className={e.status >= 500 ? "text-destructive" : e.status === 429 ? "text-warn" : "text-ok"}>{e.status}</DataCell>
                <DataCell numeric muted>{e.latencyMs}ms</DataCell>
              </TableRow>
            ))}
          </DataTable>
        )}

        {subTab === "requests" && (
          <div className="flex flex-col gap-3">
            <DataTable columns={controlReqColumns} empty="No control requests recorded yet.">
              {controlReqs.slice().reverse().slice(0, 60).map((req, i) => {
                const origIdx = controlReqs.length - 1 - i;
                const rowKey = keyOfReq(req, origIdx);
                const reqTs = req.ts ?? req.at;
                const reqStatus = typeof req.status === "number" ? req.status : undefined;
                const reqDuration = typeof req.durationMs === "number" ? `${req.durationMs}ms` : "–";
                return (
                  <TableRow
                    key={rowKey}
                    className={selectedReqKey === rowKey ? "bg-accent" : "cursor-pointer"}
                    onClick={() => setSelectedReqKey(prev => (prev === rowKey ? null : rowKey))}
                  >
                    <DataCell muted>{reqTs ? stamp(reqTs) : "–"}</DataCell>
                    <DataCell className="font-mono text-xs">{req.method} {req.path}</DataCell>
                    <DataCell>{req.faultApplied ? <StatusMark tone="warn" label={req.faultApplied} showLabel /> : <span className="text-muted-foreground">–</span>}</DataCell>
                    <DataCell numeric className={reqStatus !== undefined ? (reqStatus >= 500 ? "text-destructive" : reqStatus === 429 ? "text-warn" : "text-ok") : "text-muted-foreground"}>{reqStatus ?? "–"}</DataCell>
                    <DataCell numeric muted>{reqDuration}</DataCell>
                  </TableRow>
                );
              })}
            </DataTable>
            {selectedReq && (
              <pre className="max-h-64 overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">
                {JSON.stringify(selectedReq, null, 2)}
              </pre>
            )}
          </div>
        )}

        {subTab === "citizens" && (() => {
          const activeCitizen = selectedCitizenDetail
            ?? (selectedCitizenId ? citizens.find(c => citizenIdOf(c) === selectedCitizenId) ?? null : null);
          const timeline = activeCitizen?.state?.timeline ?? [];
          return (
            <div className="flex min-w-0 flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Select className="h-8 w-28" aria-label="Citizen city filter" value={citizenCity} onValueChange={setCitizenCity}>
                  <SelectItem value="all">All cities</SelectItem>
                  <SelectItem value="nyc">NYC</SelectItem>
                  <SelectItem value="sf">SF</SelectItem>
                  <SelectItem value="la">LA</SelectItem>
                  <SelectItem value="chicago">Chicago</SelectItem>
                  <SelectItem value="miami">Miami</SelectItem>
                </Select>
                <Select className="h-8 w-48" aria-label="Citizen archetype filter" value={citizenArchetype} onValueChange={setCitizenArchetype}>
                  <SelectItem value="all">All archetypes</SelectItem>
                  {CITIZEN_ARCHETYPE_OPTIONS.map(a => <SelectItem key={a} value={a}>{humanize(a)}</SelectItem>)}
                </Select>
                <Input
                  className="h-8 w-48"
                  aria-label="Search citizens"
                  placeholder="Name, handle, email…"
                  value={citizenQuery}
                  onChange={e => setCitizenQuery(e.target.value)}
                />
                {canWriteMocks && (
                  <>
                    <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleTickCitizens(3_600_000)}>
                      Tick Citizens
                    </Button>
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleTickCitizens(24 * 3_600_000)}>
                      +24h
                    </Button>
                  </>
                )}
              </div>
              <div className="overflow-x-auto">
                <DataTable columns={citizenColumns} empty="No external citizens loaded.">
                  {citizens.slice(0, 80).map(c => {
                    const cid = citizenIdOf(c);
                    const liState = c.state?.linkedinConnection ?? "none";
                    const emailStatus = c.identities?.emailStatus ?? "–";
                    const touches = c.state?.touchesReceived ?? 0;
                    const replies = c.state?.repliesSent ?? 0;
                    const memberId = c.state?.convertedMemberId;
                    return (
                      <TableRow
                        key={cid}
                        className={selectedCitizenId === cid ? "bg-accent" : "cursor-pointer"}
                        onClick={() => setSelectedCitizenId(prev => (prev === cid ? null : cid))}
                      >
                        <DataCell>
                          <div className="flex items-center gap-1.5">
                            <StatusMark tone={citizenToneOf(c)} label={c.archetype} />
                            <span className="font-medium">{c.name}</span>
                          </div>
                        </DataCell>
                        <DataCell muted>{c.city.toUpperCase()}</DataCell>
                        <DataCell className="font-mono text-xs">{c.archetype}</DataCell>
                        <DataCell muted>{liState}</DataCell>
                        <DataCell className="font-mono text-xs">
                          {c.identities?.email ? `${c.identities.email} (${emailStatus})` : emailStatus}
                        </DataCell>
                        <DataCell numeric>{`${touches} / ${replies}`}</DataCell>
                        <DataCell className="font-mono text-xs">
                          {memberId ? (
                            <StatusMark tone="ok" label={memberId} showLabel />
                          ) : c.state?.stopped ? (
                            <StatusMark tone="destructive" label="STOP" showLabel />
                          ) : c.state?.bounced ? (
                            <StatusMark tone="destructive" label="bounced" showLabel />
                          ) : c.state?.spamReported ? (
                            <StatusMark tone="destructive" label="spam" showLabel />
                          ) : (
                            <span className="text-muted-foreground">–</span>
                          )}
                        </DataCell>
                      </TableRow>
                    );
                  })}
                </DataTable>
              </div>
              {activeCitizen && (
                <div className="flex min-w-0 flex-col gap-2.5 rounded-md border border-border bg-muted/30 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{activeCitizen.name}</span>
                      <span className="font-mono text-muted-foreground">{citizenIdOf(activeCitizen)}</span>
                      <span className="text-muted-foreground">{activeCitizen.role ?? ""}{activeCitizen.company ? ` · ${activeCitizen.company}` : ""}</span>
                    </div>
                    {canWriteMocks && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {CITIZEN_TRIGGER_ACTIONS.map(t => (
                          <Button
                            key={t.action}
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => void handleTriggerCitizen(citizenIdOf(activeCitizen), t.action)}
                          >
                            {t.label}
                          </Button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-col gap-1">
                    {timeline.length === 0 ? (
                      <span className="text-muted-foreground">No cross-surface events yet.</span>
                    ) : (
                      timeline.slice(-20).reverse().map((ev, idx) => {
                        const at = ev.atMs ?? ev.ts;
                        return (
                          <div key={`${at ?? idx}-${ev.surface ?? "s"}-${idx}`} className="flex flex-wrap items-center gap-2 font-mono">
                            <span className="text-muted-foreground">{at ? stamp(at) : "–"}</span>
                            <span className="text-foreground">{ev.surface ?? "world"}</span>
                            <span>{ev.kind ?? ev.action ?? "event"}</span>
                            {ev.text ? <span className="truncate text-muted-foreground">{ev.text}</span> : null}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {subTab === "state" && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <Select className="h-8 w-40" aria-label="Twin state service slice" value={stateSlice} onValueChange={setStateSlice}>
                <SelectItem value="all">All slices</SelectItem>
                {STATE_SLICE_OPTIONS.map(opt => <SelectItem key={opt} value={opt}>{opt}</SelectItem>)}
              </Select>
              <Button variant="outline" size="sm" onClick={load}>Reload state</Button>
            </div>
            <pre className="max-h-96 overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">
              {controlState !== null ? JSON.stringify(controlState, null, 2) : "Loading twin state…"}
            </pre>
          </div>
        )}

        {subTab === "manifest" && (
          <div className="flex flex-col gap-2">
            <Input
              className="h-8 w-64"
              aria-label="Filter manifest services"
              placeholder="Filter services, env, alias…"
              value={manifestFilter}
              onChange={e => setManifestFilter(e.target.value)}
            />
            <DataTable columns={manifestColumns} empty="No emulator manifest entries found.">
              {filteredManifest.map(m => {
                const envVars = [m.baseUrlEnv, ...(m.baseUrlEnvs ?? [])].filter((v): v is string => Boolean(v));
                return (
                  <TableRow key={m.service}>
                    <DataCell className="font-mono text-xs">{m.service}</DataCell>
                    <DataCell muted>{m.kind}</DataCell>
                    <DataCell>
                      <StatusMark tone={m.status === "verified" ? "ok" : m.status === "stale" ? "destructive" : "warn"} label={m.status} showLabel />
                    </DataCell>
                    <DataCell className="font-mono text-xs">{envVars.length ? [...new Set(envVars)].join(", ") : "–"}</DataCell>
                    <DataCell muted className="text-xs">{m.aliases?.join(", ") || "–"}</DataCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
        )}
      </InspectorSection>
    </div>
  );
}
