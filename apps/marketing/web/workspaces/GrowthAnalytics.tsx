import { type FormEvent, useEffect, useState } from "react";
import {
  Button,
  CohortMatrix,
  DataCell,
  DataTable,
  Dialog,
  DialogContent,
  DialogTitle,
  HeatmapGrid,
  Input,
  Label,
  Segments,
  Select,
  SelectItem,
  SliceExplorer,
  StatusMark,
  TableRow,
  TimeSeriesChart,
  type CohortDriver,
  type CohortRow,
  type HeatmapMetric,
  type SliceQuery,
  type TimeSeriesSeries,
  type TimeSeriesVariant,
} from "@thenetwork/ui";
import type { BanditArm } from "../../src/types.ts";
import { formatPct, formatUsdCents, humanize, triggerDownload } from "../format.ts";
import { buildAnalyticsParams, marketingStore, useMarketingStore } from "../store.ts";
import type { AttributionModel, SupplyDeficitsPayload, TimeSeriesPoint } from "../types.ts";

const attributionModes: { value: AttributionModel; label: string }[] = [
  { value: "first_touch", label: "First touch" },
  { value: "last_touch", label: "Last touch" },
  { value: "linear", label: "Linear" },
];

const chartVariants: { value: TimeSeriesVariant; label: string }[] = [
  { value: "line", label: "Line" },
  { value: "area", label: "Area" },
  { value: "bar", label: "Bar" },
];

const granularities: { value: "hour" | "day" | "week"; label: string }[] = [
  { value: "hour", label: "1h" },
  { value: "day", label: "1d" },
  { value: "week", label: "1w" },
];

const appFilterOptions = [
  { value: "all", label: "All Apps" },
  { value: "ntwrk", label: "ntwrk.party" },
  { value: "slop", label: "slop.date" },
  { value: "peon", label: "peon.biz" },
  { value: "friends", label: "friends.help" },
];

const sliceMetrics = [
  { value: "verified_signups", label: "Verified 18+ Signups" },
  { value: "site_visits", label: "Site Visits" },
  { value: "irl_meetings", label: "First IRL Meetings" },
  { value: "spend_cents", label: "Spend" },
  { value: "outreach_sent", label: "Outreach Sent" },
  { value: "stop_rate", label: "STOP Rate" },
];

const sliceDimensions = [
  { value: "channel", label: "Channel" },
  { value: "city", label: "City" },
  { value: "desireLane", label: "Desire Lane" },
  { value: "appId", label: "App" },
];

function airGapClass(group?: string): string {
  if (group === "social_general") return "bg-chart-1";
  if (group === "extensible_ready" || group === "high_trust_curated") return "bg-chart-4";
  if (group === "romantic_isolated" || group === "romance") return "bg-chart-3";
  if (group === "work_isolated" || group === "economic_work") return "bg-chart-2";
  return "bg-chart-6";
}

function buildHeatmapGrid(cells: Array<{ dayOfWeek: number; hour: number; value: number }>): number[][] {
  const grid = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  for (const cell of cells) {
    if (cell.dayOfWeek >= 0 && cell.dayOfWeek < 7 && cell.hour >= 0 && cell.hour < 24) {
      const monFirstIdx = (cell.dayOfWeek + 6) % 7;
      grid[monFirstIdx][cell.hour] = cell.value;
    }
  }
  return grid;
}

function collectAlignedLabels(seriesList: Array<TimeSeriesPoint[] | undefined>): string[] {
  const seen = new Set<string>();
  for (const points of seriesList) {
    if (!points) continue;
    for (const pt of points) {
      if (pt.label) seen.add(pt.label);
    }
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

function alignSeriesValues(
  labels: string[],
  points: TimeSeriesPoint[] | undefined,
  transform: (v: number) => number = (v) => v,
): (number | null)[] {
  const byLabel = new Map<string, number>();
  for (const pt of points ?? []) {
    byLabel.set(pt.label, pt.value);
  }
  return labels.map((label) => {
    const raw = byLabel.get(label);
    return raw !== undefined ? transform(raw) : 0;
  });
}

function formatPrivacyCellCount(value: number | null, suppressed: boolean): string {
  if (suppressed || value === null || (value > 0 && value < 5)) {
    return "< 5 (suppressed)";
  }
  return value.toLocaleString("en-US");
}

export function GrowthAnalyticsWorkspace() {
  const s = useMarketingStore();
  const [tsVariant, setTsVariant] = useState<TimeSeriesVariant>("line");
  const [busy, setBusy] = useState<string | null>(null);
  const [armWeights, setArmWeights] = useState<Record<string, string>>({});
  const [armDialogOpen, setArmDialogOpen] = useState(false);
  const [newArmLabel, setNewArmLabel] = useState("");
  const [newArmKey, setNewArmKey] = useState("");
  const [newArmTrack, setNewArmTrack] = useState("street_team");
  const [newArmWeightPct, setNewArmWeightPct] = useState("20");
  const [supplyDeficits, setSupplyDeficits] = useState<SupplyDeficitsPayload | null>(null);
  const [sliceQuery, setSliceQuery] = useState<SliceQuery>({
    metric: "verified_signups",
    groupBy: "channel",
    granularity: "1d",
    chartType: "bar",
  });

  const filters = s.analyticsFilters;

  useEffect(() => {
    const gran = sliceQuery.granularity === "1h" ? "hour" : sliceQuery.granularity === "1w" ? "week" : "day";
    void marketingStore.runSlice({ metric: sliceQuery.metric, groupBy: [sliceQuery.groupBy], granularity: gran });
  }, [s.selectedCampaignId, filters.city, filters.appId, filters.fromDate, filters.toDate, sliceQuery.metric, sliceQuery.groupBy, sliceQuery.granularity]);

  useEffect(() => {
    let active = true;
    void marketingStore.api.getSupplyDeficits(filters.city).then((res) => {
      if (active && res) setSupplyDeficits(res);
    });
    return () => {
      active = false;
    };
  }, [filters.city]);

  const handleRefreshDeficits = async () => {
    setBusy("supply-deficits");
    try {
      const res = await marketingStore.api.getSupplyDeficits(filters.city);
      setSupplyDeficits(res);
      marketingStore.pushToast("ok", `Loaded ${res?.deficits?.length ?? 0} k≥5 supply deficits`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to load supply deficits");
    } finally {
      setBusy(null);
    }
  };

  const tsData = s.timeseries?.series;
  const tsLabels = collectAlignedLabels([
    tsData?.visits,
    tsData?.signups,
    tsData?.spendCents,
    tsData?.cpaCents,
    tsData?.meetings,
    tsData?.stops,
  ]);
  const tsSeries: TimeSeriesSeries[] = [];
  if (tsData?.visits?.length) {
    tsSeries.push({ id: "visits", label: "Site Visits", values: alignSeriesValues(tsLabels, tsData.visits), color: "chart-1" });
  }
  if (tsData?.signups?.length) {
    tsSeries.push({ id: "signups", label: "Verified 18+", values: alignSeriesValues(tsLabels, tsData.signups), color: "chart-2" });
  }
  if (tsData?.spendCents?.length) {
    tsSeries.push({
      id: "spend",
      label: "Spend ($)",
      values: alignSeriesValues(tsLabels, tsData.spendCents, (v) => Math.round(v / 100)),
      color: "chart-3",
      format: (v) => `$${v}`,
    });
  }
  if (tsData?.cpaCents?.length) {
    tsSeries.push({
      id: "cpa",
      label: "CPA ($)",
      values: alignSeriesValues(tsLabels, tsData.cpaCents, (v) => Math.round(v / 100)),
      color: "chart-4",
      format: (v) => `$${v}`,
    });
  }
  if (tsData?.meetings?.length) {
    tsSeries.push({ id: "meetings", label: "IRL Meetings", values: alignSeriesValues(tsLabels, tsData.meetings), color: "chart-5" });
  }
  if (tsData?.stops?.length) {
    tsSeries.push({
      id: "stops",
      label: "STOP %",
      values: alignSeriesValues(tsLabels, tsData.stops, (v) => Math.round(v * 1000) / 10),
      color: "chart-6",
      format: (v) => `${v}%`,
    });
  }

  const heatmapCells = s.heatmap?.cells ?? [];
  const hasHeatmapData = heatmapCells.some((c) => c.sent > 0);
  const heatmapMetrics: HeatmapMetric[] = hasHeatmapData
    ? [
        {
          key: "reply",
          label: "Reply %",
          values: buildHeatmapGrid(heatmapCells.map((c) => ({ dayOfWeek: c.dayOfWeek, hour: c.hour, value: Math.round(c.replyRate * 1000) / 10 }))),
          format: (v) => `${v}%`,
        },
        {
          key: "click",
          label: "Click %",
          values: buildHeatmapGrid(heatmapCells.map((c) => ({ dayOfWeek: c.dayOfWeek, hour: c.hour, value: Math.round(c.clickRate * 1000) / 10 }))),
          format: (v) => `${v}%`,
        },
        {
          key: "stop",
          label: "STOP %",
          values: buildHeatmapGrid(heatmapCells.map((c) => ({ dayOfWeek: c.dayOfWeek, hour: c.hour, value: Math.round(c.stopRate * 1000) / 10 }))),
          format: (v) => `${v}%`,
        },
        {
          key: "sent",
          label: "Sent",
          values: buildHeatmapGrid(heatmapCells.map((c) => ({ dayOfWeek: c.dayOfWeek, hour: c.hour, value: c.sent }))),
        },
      ]
    : [];

  const cohortColumns = (s.cohorts?.horizons ?? [1, 3, 7, 14, 30]).map((day) => `D${day}`);
  const cohortRows: CohortRow[] = (s.cohorts?.rows ?? []).map((row) => ({
    key: row.cohortWeek,
    label: row.cohortWeek,
    size: row.cohortSize,
    retention: (s.cohorts?.horizons ?? [1, 3, 7, 14, 30]).map((day) => row.retention[day] ?? null),
  }));
  const cohortDrivers: CohortDriver[] = (s.cohorts?.drivers ?? [])
    .filter((driver) => !driver.suppressed)
    .map((driver) => ({
      key: driver.driverId,
      label: driver.label,
      liftPct: Math.round(driver.lift * 1000) / 10,
      sampleSize: driver.exposedCount,
    }));

  const lanes = s.summary?.desireLanes.lanes ?? [];
  const laneMetrics = s.summary?.desireLanes.metrics ?? {};
  const banditArms = s.datasets.banditArms.length > 0 ? s.datasets.banditArms : (s.summary?.overview.banditArms ?? []);
  const cities = s.summary?.cities ?? [];

  const sliceResultRows = s.sliceResult?.rows ?? [];
  const sliceLabels = sliceResultRows.map((row) => {
    const dimLabel = Object.values(row.dimensions).filter(Boolean).join(" · ");
    return dimLabel ? `${row.bucket} · ${dimLabel}` : row.bucket;
  });
  const sliceSeries: TimeSeriesSeries[] = sliceResultRows.length
    ? [
        {
          id: sliceQuery.metric,
          label: humanize(sliceQuery.metric),
          values: sliceResultRows.map((row) => (row.suppressed ? null : row.value)),
          color: "chart-1",
        },
      ]
    : [];
  const sliceRows = sliceResultRows.map((row) => ({
    bucket: row.bucket,
    group: Object.values(row.dimensions).join(" · ") || "all",
    value: row.suppressed ? "<5" : row.value,
    count: row.suppressed ? "<5" : row.sampleCount,
  }));

  const handleSliceChange = (next: SliceQuery) => {
    setSliceQuery(next);
  };

  const handleExportSlice = async (format: "csv" | "json") => {
    try {
      const gran = sliceQuery.granularity === "1h" ? "hour" : sliceQuery.granularity === "1w" ? "week" : "day";
      const filter = buildAnalyticsParams(s.selectedCampaignId, filters);
      const content = await marketingStore.api.exportSlice({
        metric: sliceQuery.metric,
        groupBy: [sliceQuery.groupBy],
        granularity: gran,
        format,
        filter,
      });
      triggerDownload(
        `marketing-${sliceQuery.metric}.${format}`,
        content,
        format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8",
      );
      marketingStore.pushToast("ok", `Exported scrubbed ${format.toUpperCase()}`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Export failed");
    }
  };

  const handleExportEntity = async (entity: string, format: "csv" | "json") => {
    setBusy(`export-${entity}-${format}`);
    try {
      const content = await marketingStore.api.exportEntity(entity, format, s.selectedCampaignId || undefined);
      triggerDownload(
        `marketing-${entity}.${format}`,
        content,
        format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8",
      );
      marketingStore.pushToast("ok", `Exported ${entity} (${format.toUpperCase()})`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Entity export failed");
    } finally {
      setBusy(null);
    }
  };

  const handleUpdateArm = async (arm: BanditArm, patch: { status?: "active" | "paused" | "killed"; weight?: number }) => {
    setBusy(`arm-${arm.id}`);
    try {
      await marketingStore.api.updateBanditArm(arm.id, {
        campaignId: arm.campaignId,
        armKey: arm.armKey,
        label: arm.label,
        track: arm.track,
        ...patch,
      });
      marketingStore.pushToast("ok", `Updated bandit arm "${arm.label}"`);
      await Promise.all([marketingStore.loadCore(), marketingStore.loadWorkspaceData("analytics")]);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Bandit update failed");
    } finally {
      setBusy(null);
    }
  };

  const handleRebalance = async () => {
    setBusy("rebalance-analytics");
    try {
      await marketingStore.api.rebalanceBandit(s.selectedCampaignId || undefined);
      marketingStore.pushToast("ok", "Rebalanced bandit arms");
      await Promise.all([marketingStore.loadCore(), marketingStore.loadWorkspaceData("analytics")]);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Rebalance failed");
    } finally {
      setBusy(null);
    }
  };

  const handleCreateArm = async (event: FormEvent) => {
    event.preventDefault();
    const campaignId = s.selectedCampaignId || s.datasets.campaigns[0]?.id;
    const cleanLabel = newArmLabel.trim();
    if (!campaignId) {
      marketingStore.pushToast("destructive", "Create or select a campaign before adding a bandit arm.");
      return;
    }
    if (!cleanLabel) {
      marketingStore.pushToast("destructive", "Enter a bandit arm label.");
      return;
    }
    const cleanKey =
      newArmKey.trim() ||
      cleanLabel
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
    const weightPct = Math.max(0, Math.min(100, Number.parseFloat(newArmWeightPct) || 20));
    setBusy("create-arm");
    try {
      await marketingStore.api.createBanditArm({
        campaignId,
        armKey: cleanKey || "custom_arm",
        label: cleanLabel,
        track: newArmTrack.trim() || "street_team",
        weight: Number((weightPct / 100).toFixed(4)),
        status: "active",
      });
      setArmDialogOpen(false);
      setNewArmLabel("");
      setNewArmKey("");
      marketingStore.pushToast("ok", `Added bandit arm "${cleanLabel}"`);
      await Promise.all([marketingStore.loadCore(), marketingStore.loadWorkspaceData("analytics")]);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to create bandit arm");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card p-3">
        <div className="w-36">
          <Select
            aria-label="Filter by city"
            value={filters.city}
            onValueChange={(city) => marketingStore.setAnalyticsFilters({ city })}
            className="h-8 text-xs"
          >
            <SelectItem value="all">All Cities</SelectItem>
            {cities.map((c) => (
              <SelectItem key={c.code} value={c.code}>
                {c.label ?? c.name ?? c.code.toUpperCase()}
              </SelectItem>
            ))}
          </Select>
        </div>
        <div className="w-32">
          <Select
            aria-label="Filter by app"
            value={filters.appId}
            onValueChange={(appId) => marketingStore.setAnalyticsFilters({ appId })}
            className="h-8 text-xs"
          >
            {appFilterOptions.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
            ))}
          </Select>
        </div>
        <Input
          aria-label="From date"
          type="date"
          value={filters.fromDate}
          onChange={(e) => marketingStore.setAnalyticsFilters({ fromDate: e.target.value })}
          className="h-8 w-36 text-xs"
        />
        <Input
          aria-label="To date"
          type="date"
          value={filters.toDate}
          onChange={(e) => marketingStore.setAnalyticsFilters({ toDate: e.target.value })}
          className="h-8 w-36 text-xs"
        />
        <Segments
          aria-label="Time series granularity"
          value={filters.granularity}
          onValueChange={(g) => marketingStore.setAnalyticsFilters({ granularity: g as "hour" | "day" | "week" })}
          options={granularities}
        />
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => marketingStore.setAnalyticsFilters({ city: "all", appId: "all", fromDate: "", toDate: "", granularity: "day" })}
          >
            Reset
          </Button>
          <Button
            variant="outline"
            size="sm"
            loading={busy === "export-attribution-csv"}
            onClick={() => void handleExportEntity("attribution", "csv")}
          >
            Export Attribution CSV
          </Button>
          <Button
            variant="outline"
            size="sm"
            loading={busy === "export-attribution-json"}
            onClick={() => void handleExportEntity("attribution", "json")}
          >
            Export Attribution JSON
          </Button>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Growth Velocity & Spend</h2>
          <Segments aria-label="Chart geometry" value={tsVariant} onValueChange={(v) => setTsVariant(v as TimeSeriesVariant)} options={chartVariants} />
        </div>
        <TimeSeriesChart labels={tsLabels} series={tsSeries} variant={tsVariant} empty="No timeseries points recorded yet." />
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Bandit Arm Controls & Weight Tuner</h2>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" size="sm" onClick={() => setArmDialogOpen(true)}>
              Add Bandit Arm
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={banditArms.length === 0}
              loading={busy === "rebalance-analytics"}
              onClick={() => void handleRebalance()}
            >
              Rebalance Thompson Weights
            </Button>
          </div>
        </div>
        <div className="overflow-x-auto rounded-md border border-border bg-card">
          <DataTable
            columns={[
              { key: "arm", label: "Arm" },
              { key: "track", label: "Track" },
              { key: "signups", label: "Signups", numeric: true },
              { key: "spend", label: "Spend", numeric: true },
              { key: "stop", label: "STOPs", numeric: true },
              { key: "weight", label: "Weight %" },
              { key: "status", label: "Status" },
              { key: "actions", label: "Controls" },
            ]}
            empty={banditArms.length === 0 ? "No bandit arms configured." : undefined}
          >
            {banditArms.map((arm) => {
              const weightStr = armWeights[arm.id] ?? String(Math.round(arm.weight * 100));
              return (
                <TableRow key={arm.id}>
                  <DataCell>{arm.label}</DataCell>
                  <DataCell muted>{humanize(arm.track)}</DataCell>
                  <DataCell numeric>{arm.signups}</DataCell>
                  <DataCell numeric>{formatUsdCents(arm.spendCents)}</DataCell>
                  <DataCell numeric>{arm.stopEvents}</DataCell>
                  <DataCell>
                    <form
                      className="flex items-center gap-1"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const pct = Math.max(0, Math.min(100, Number.parseFloat(weightStr) || 0));
                        void handleUpdateArm(arm, { weight: Number((pct / 100).toFixed(4)) });
                      }}
                    >
                      <Input
                        aria-label={`Weight percent for ${arm.label}`}
                        type="number"
                        min="0"
                        max="100"
                        value={weightStr}
                        onChange={(e) => setArmWeights((prev) => ({ ...prev, [arm.id]: e.target.value }))}
                        className="h-7 w-16 text-xs"
                      />
                      <Button type="submit" variant="outline" size="sm" loading={busy === `arm-${arm.id}`}>
                        Set
                      </Button>
                    </form>
                  </DataCell>
                  <DataCell>
                    <StatusMark
                      tone={arm.status === "killed" ? "destructive" : arm.status === "paused" ? "warn" : "ok"}
                      label={humanize(arm.status)}
                      showLabel
                    />
                  </DataCell>
                  <DataCell>
                    <div className="flex items-center gap-1">
                      <Button
                        variant="outline"
                        size="sm"
                        loading={busy === `arm-${arm.id}`}
                        onClick={() => void handleUpdateArm(arm, { status: arm.status === "paused" ? "active" : "paused" })}
                      >
                        {arm.status === "paused" ? "Resume" : "Pause"}
                      </Button>
                      {arm.status !== "killed" ? (
                        <Button
                          variant="destructive"
                          size="sm"
                          loading={busy === `arm-${arm.id}`}
                          onClick={() => void handleUpdateArm(arm, { status: "killed", weight: 0 })}
                        >
                          Kill
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          loading={busy === `arm-${arm.id}`}
                          onClick={() => void handleUpdateArm(arm, { status: "active" })}
                        >
                          Revive
                        </Button>
                      )}
                    </div>
                  </DataCell>
                </TableRow>
              );
            })}
          </DataTable>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Channel Attribution & ROI</h2>
          <Segments
            aria-label="Attribution model"
            value={s.attributionModel}
            onValueChange={(m) => marketingStore.setAttributionModel(m as AttributionModel)}
            options={attributionModes}
          />
        </div>
        <div className="overflow-x-auto rounded-md border border-border bg-card">
          <DataTable
            columns={[
              { key: "channel", label: "Channel" },
              { key: "lane", label: "Desire Lane" },
              { key: "visits", label: "Visits", numeric: true },
              { key: "signups", label: "Verified 18+", numeric: true },
              { key: "meetings", label: "Meetings", numeric: true },
              { key: "d30", label: "Retained D30", numeric: true },
              { key: "spend", label: "Spend", numeric: true },
              { key: "cac", label: "CAC", numeric: true },
              { key: "conv", label: "Visit → 18+", numeric: true },
            ]}
            empty={(s.attribution?.rows.length ?? 0) === 0 ? "No attributed conversions yet." : undefined}
          >
            {(s.attribution?.rows ?? []).map((row) => (
              <TableRow key={`${row.channel}-${row.campaignId}-${row.desireLane}`}>
                <DataCell>{humanize(row.channel)}</DataCell>
                <DataCell muted>{humanize(row.desireLane)}</DataCell>
                <DataCell numeric>{row.visits.toLocaleString("en-US")}</DataCell>
                <DataCell numeric>{row.verifiedAdultSignups.toLocaleString("en-US")}</DataCell>
                <DataCell numeric>{row.firstMeetings.toLocaleString("en-US")}</DataCell>
                <DataCell numeric>{row.retainedD30.toLocaleString("en-US")}</DataCell>
                <DataCell numeric>{formatUsdCents(row.spendCents)}</DataCell>
                <DataCell numeric>{row.cacCents !== null ? formatUsdCents(row.cacCents) : "—"}</DataCell>
                <DataCell numeric>{formatPct(row.visitToAdultSignupRate)}</DataCell>
              </TableRow>
            ))}
          </DataTable>
        </div>
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold text-foreground">7×24 Outreach Timing Heatmap</h2>
          <HeatmapGrid metrics={heatmapMetrics} empty="No outreach timing data yet." />
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold text-foreground">Desire-Lane Pipeline & Air-Gap</h2>
          <div className="overflow-x-auto rounded-md border border-border bg-card">
            <DataTable
              columns={[
                { key: "lane", label: "Lane" },
                { key: "airgap", label: "Air-Gap" },
                { key: "outcomes", label: "Verified", numeric: true },
                { key: "deals", label: "Venues", numeric: true },
                { key: "vips", label: "VIPs", numeric: true },
                { key: "videos", label: "Videos", numeric: true },
              ]}
              empty={lanes.length === 0 ? "No desire lanes loaded." : undefined}
            >
              {lanes.map((lane) => {
                const m = laneMetrics[lane.id];
                const group = lane.airGapGroup ?? "social_general";
                return (
                  <TableRow key={lane.id}>
                    <DataCell>{lane.label}</DataCell>
                    <DataCell>
                      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                        <span aria-hidden className={`size-2 rounded-sm ${airGapClass(group)}`} />
                        <span>{humanize(group)}</span>
                      </span>
                    </DataCell>
                    <DataCell numeric>{m?.verifiedOutcomes ?? 0}</DataCell>
                    <DataCell numeric>{m?.bdDeals ?? 0}</DataCell>
                    <DataCell numeric>{m?.vipProspects ?? 0}</DataCell>
                    <DataCell numeric>{m?.videos ?? 0}</DataCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
        </section>
      </div>

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Supply vs Demand (k ≥ 5)</h2>
          <StatusMark tone="primary" label="Privacy-safe k ≥ 5 floor" showLabel />
        </div>
        <div className="overflow-x-auto rounded-md border border-border bg-card">
          <DataTable
            columns={[
              { key: "city", label: "City" },
              { key: "lane", label: "Desire Lane" },
              { key: "supply", label: "Supply", numeric: true },
              { key: "demand", label: "Demand", numeric: true },
              { key: "status", label: "Privacy Status" },
            ]}
            empty={s.datasets.supplyDemandCells.length === 0 ? "No supply/demand cells available yet." : undefined}
          >
            {s.datasets.supplyDemandCells.map((cell) => {
              const isSuppressed =
                cell.suppressed ||
                cell.supply === null ||
                cell.demand === null ||
                (cell.supply > 0 && cell.supply < 5) ||
                (cell.demand > 0 && cell.demand < 5);
              return (
                <TableRow key={`${cell.city}-${cell.lane}`}>
                  <DataCell>{cell.city.toUpperCase()}</DataCell>
                  <DataCell muted>{humanize(cell.lane)}</DataCell>
                  <DataCell numeric muted={isSuppressed}>
                    {formatPrivacyCellCount(cell.supply, isSuppressed)}
                  </DataCell>
                  <DataCell numeric muted={isSuppressed}>
                    {formatPrivacyCellCount(cell.demand, isSuppressed)}
                  </DataCell>
                  <DataCell>
                    <StatusMark
                      tone={isSuppressed ? "warn" : "ok"}
                      label={isSuppressed ? "< 5 (suppressed)" : "k ≥ 5 visible"}
                      showLabel
                    />
                  </DataCell>
                </TableRow>
              );
            })}
          </DataTable>
        </div>
      </section>

      <section className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Live Supply Deficits & Bandit Multipliers (k ≥ 5)</h2>
          <Button variant="outline" size="sm" loading={busy === "supply-deficits"} onClick={() => void handleRefreshDeficits()}>
            Refresh Deficits
          </Button>
        </div>
        {supplyDeficits && Object.keys(supplyDeficits.demandMultipliers ?? {}).length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(supplyDeficits.demandMultipliers).map(([lane, mult]) => (
              <span
                key={lane}
                className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 text-xs text-foreground"
              >
                <span>{humanize(lane)}</span>
                <span className="font-mono text-muted-foreground">×{mult.toFixed(2)}</span>
              </span>
            ))}
          </div>
        ) : null}
        <div className="overflow-x-auto rounded-md border border-border bg-card">
          <DataTable
            columns={[
              { key: "city", label: "City" },
              { key: "lane", label: "Desire Lane" },
              { key: "unmet", label: "Unmet (k≥5)", numeric: true },
              { key: "urgency", label: "Urgency", numeric: true },
              { key: "tags", label: "Top Themes" },
            ]}
            empty={(supplyDeficits?.deficits?.length ?? 0) === 0 ? "No k ≥ 5 supply deficits reported for current filter." : undefined}
          >
            {(supplyDeficits?.deficits ?? []).map((deficit) => (
              <TableRow key={`${deficit.city}-${deficit.domain}-${deficit.desireLane}`}>
                <DataCell>{deficit.city.toUpperCase()}</DataCell>
                <DataCell muted>{humanize(deficit.desireLane)}</DataCell>
                <DataCell numeric>{deficit.unmetAdultBucket.toLocaleString("en-US")}</DataCell>
                <DataCell numeric>{deficit.urgencyScore}</DataCell>
                <DataCell muted>{deficit.topTags.slice(0, 3).join(", ") || "—"}</DataCell>
              </TableRow>
            ))}
          </DataTable>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Cohort Retention & Drivers</h2>
          <StatusMark tone="primary" label={`k-anonymity ≥ ${s.cohorts?.kFloor ?? 5}`} showLabel />
        </div>
        <CohortMatrix columns={cohortColumns} rows={cohortRows} minCohortSize={s.cohorts?.kFloor ?? 5} drivers={cohortDrivers} />
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-foreground">Slice & Dice Explorer</h2>
        <SliceExplorer
          metrics={sliceMetrics}
          dimensions={sliceDimensions}
          query={sliceQuery}
          onQueryChange={handleSliceChange}
          labels={sliceLabels}
          series={sliceSeries}
          rows={sliceRows}
          onExport={(fmt) => void handleExportSlice(fmt)}
        />
      </section>

      <Dialog open={armDialogOpen} onOpenChange={setArmDialogOpen}>
        <DialogContent>
          <DialogTitle>Add Bandit Arm</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleCreateArm(e)}>
            <div className="flex flex-col gap-1">
              <Label htmlFor="arm-label" className="text-xs">Arm Label</Label>
              <Input
                id="arm-label"
                placeholder="SoHo Local Gmail Salons"
                value={newArmLabel}
                onChange={(e) => setNewArmLabel(e.target.value)}
                className="h-8 text-xs"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="arm-key" className="text-xs">Arm Key (optional)</Label>
                <Input
                  id="arm-key"
                  placeholder="soho_gmail_salons"
                  value={newArmKey}
                  onChange={(e) => setNewArmKey(e.target.value)}
                  className="h-8 text-xs"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="arm-weight" className="text-xs">Initial Weight %</Label>
                <Input
                  id="arm-weight"
                  type="number"
                  min="0"
                  max="100"
                  value={newArmWeightPct}
                  onChange={(e) => setNewArmWeightPct(e.target.value)}
                  className="h-8 text-xs"
                />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Budget Track</Label>
              <Select aria-label="Bandit arm track" value={newArmTrack} onValueChange={setNewArmTrack} className="h-8 text-xs">
                <SelectItem value="street_team">Street Team</SelectItem>
                <SelectItem value="creators">Creators</SelectItem>
                <SelectItem value="events_venues">Events & Venues</SelectItem>
                <SelectItem value="qr_print">QR Print</SelectItem>
                <SelectItem value="vip_salons">VIP Salons</SelectItem>
                <SelectItem value="gmail_local">Local Gmail</SelectItem>
              </Select>
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setArmDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "create-arm"}>Add Arm</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
