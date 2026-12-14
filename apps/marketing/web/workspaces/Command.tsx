import { type FormEvent, useState } from "react";
import {
  Alert,
  Button,
  DataCell,
  DataTable,
  Dialog,
  DialogContent,
  DialogTitle,
  FunnelChart,
  Input,
  Kpi,
  KpiGrid,
  Label,
  MeterBars,
  Progress,
  Segments,
  Select,
  SelectItem,
  StatusMark,
  TableRow,
  type FunnelStep,
  type MeterRow,
} from "@thenetwork/ui";
import type { DiscoveredLead } from "../../src/types.ts";
import { formatDurationMs, formatMicrosUsd, formatPct, formatUsdCents, humanize, parseUsdToCents } from "../format.ts";
import { marketingStore, useMarketingStore } from "../store.ts";
import { CommandOperatorTools } from "./OperatorTools.tsx";

const riskDials = [
  { value: "conservative", label: "Conservative" },
  { value: "balanced", label: "Balanced" },
  { value: "blitz", label: "Blitz" },
  { value: "lockdown", label: "Lockdown" },
];

const appOptions = [
  { value: "all", label: "All Apps" },
  { value: "ntwrk", label: "ntwrk.party" },
  { value: "slop", label: "slop.date" },
  { value: "peon", label: "peon.biz" },
  { value: "friends", label: "friends.help" },
];

export function CommandWorkspace() {
  const s = useMarketingStore();
  const [busy, setBusy] = useState<string | null>(null);
  const [dropOffFocus, setDropOffFocus] = useState<{ from: string; to: string; dropped: number } | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [campName, setCampName] = useState("");
  const [campSlug, setCampSlug] = useState("");
  const [campCity, setCampCity] = useState("nyc");
  const [campAppId, setCampAppId] = useState("all");
  const [campMonthlyUsd, setCampMonthlyUsd] = useState("10000");
  const [campDailyUsd, setCampDailyUsd] = useState("500");
  const [campMaxTaskUsd, setCampMaxTaskUsd] = useState("1500");
  const [campDial, setCampDial] = useState("conservative");

  const summary = s.summary;
  const overview = summary?.overview;
  const campaigns = Array.isArray(s.datasets.campaigns) ? s.datasets.campaigns : [];
  const activeCampaign = campaigns.find((c) => c.id === s.selectedCampaignId) ?? campaigns[0];
  const cities = Array.isArray(summary?.cities) ? summary.cities : [];
  const selectedCityPack = cities.find((c) => c.code === s.selectedCity) ?? cities[0];

  const monthlyBudget = activeCampaign?.monthlyBudgetCents ?? overview?.budget?.monthlyBudgetCents ?? 1_000_000;
  const spentCents = activeCampaign?.spentCents ?? overview?.budget?.spentCents ?? 0;
  const reservedCents = activeCampaign?.reservedCents ?? overview?.budget?.reservedCents ?? 0;
  const spendShare = monthlyBudget > 0 ? (spentCents + reservedCents) / monthlyBudget : 0;

  const siteVisits = overview?.attribution?.siteVisits ?? 0;
  const verifiedSignups =
    overview?.attribution?.verifiedAdultSignups ??
    overview?.attribution?.verifiedSignups ??
    overview?.attribution?.signups ??
    0;
  const cpaCents =
    overview?.attribution?.blendedCpaCents ??
    overview?.attribution?.cpaCents ??
    (verifiedSignups > 0 ? Math.round(spentCents / verifiedSignups) : 0);
  const targetCpaCents =
    overview?.attribution?.targetCpaCents ??
    selectedCityPack?.budgetDefaults?.targetCpaCents ??
    2500;
  const cpaHistory = (Array.isArray(overview?.attribution?.cpaHistoryCents) ? overview.attribution.cpaHistoryCents : []).map((c) => Math.round(c / 100));

  const signals = summary?.corePressure.signals ?? [];
  const openReviews = signals.reduce((sum, item) => sum + (item.openReviewCount ?? 0), 0);
  const overdueReviews = signals.reduce((sum, item) => sum + (item.overdueReviewCount ?? 0), 0);
  const outboundWaiting = signals.reduce((sum, item) => sum + (item.outboundWaitingCount ?? 0), 0);
  const pressurePaused = Boolean(summary?.corePressure.paused);

  const llmUsage = summary?.llmUsage;
  const llmCostMicros = llmUsage?.usage.costMicros ?? 0;
  const llmCostCapMicros = llmUsage?.caps.dailyCostCapMicros ?? 10_000_000;
  const llmCalls = llmUsage?.usage.calls ?? 0;
  const llmCached = llmUsage?.usage.cachedCalls ?? 0;
  const llmCacheRate = llmCalls > 0 ? llmCached / llmCalls : 0;

  const funnelSteps: FunnelStep[] = (s.funnel?.steps ?? []).map((step) => ({
    key: step.stage,
    label: humanize(step.stage),
    count: step.count,
    medianLatency: formatDurationMs(step.medianTimeFromPrevMs),
  }));

  const rawTracks = overview?.tracks ?? s.directory?.tracks ?? [];
  const trackRows: MeterRow[] = rawTracks.map((track, idx) => {
    const budget =
      track.amountCents ??
      track.monthlyBudgetCents ??
      track.budgetCents ??
      track.allocationCents ??
      track.monthlyCents ??
      0;
    return {
      key: track.track ?? track.key ?? track.id ?? `track-${idx}`,
      label: track.label ?? track.name ?? humanize(track.track ?? track.key ?? `Track ${idx + 1}`),
      value: Math.round(budget / 100),
      tone: "primary",
    };
  });

  const banditArms = overview?.banditArms ?? s.datasets.banditArms;

  const alerts = s.anomalies?.alerts ?? [];
  const safetyViolations =
    (s.anomalies?.safety.canaryLeaks ?? 0) +
    (s.anomalies?.safety.teenViolationContacts ?? 0) +
    (s.anomalies?.safety.crossAppLeaks ?? 0) +
    (s.anomalies?.safety.unverifiedAdultPayouts ?? 0);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(null);
    }
  };

  const handleCreateCampaign = async (event: FormEvent) => {
    event.preventDefault();
    const cleanName = campName.trim();
    if (!cleanName) {
      marketingStore.pushToast("destructive", "Enter a campaign name.");
      return;
    }
    const cleanSlug =
      campSlug.trim() ||
      cleanName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
    const monthlyBudgetCents = parseUsdToCents(campMonthlyUsd);
    const dailyCapCents = parseUsdToCents(campDailyUsd);
    const maxTaskCents = parseUsdToCents(campMaxTaskUsd);
    if (
      monthlyBudgetCents === null || monthlyBudgetCents < 100 ||
      dailyCapCents === null || dailyCapCents < 100 ||
      maxTaskCents === null || maxTaskCents < 100
    ) {
      marketingStore.pushToast("destructive", "Enter each budget as a dollar amount of at least $1, with at most two decimal places.");
      return;
    }
    await runAction("create-campaign", async () => {
      const res = await marketingStore.api.createCampaign({
        name: cleanName,
        slug: cleanSlug || `camp-${campCity}`,
        city: campCity,
        appId: campAppId,
        riskDial: campDial,
        monthlyBudgetCents,
        dailyCapCents,
        maxTaskCents,
        status: "active",
      });
      const created = res.campaign as { id?: string } | undefined;
      setCreateOpen(false);
      setCampName("");
      setCampSlug("");
      marketingStore.pushToast("ok", `Created campaign "${cleanName}"`);
      await marketingStore.loadCore();
      if (created?.id) {
        marketingStore.setSelectedCampaign(created.id);
      }
    });
  };

  const handleConvertLead = async (lead: DiscoveredLead, target: "bd" | "vip") => {
    const campaignId = s.selectedCampaignId || activeCampaign?.id || campaigns[0]?.id;
    if (!campaignId) {
      marketingStore.pushToast("destructive", "Create or seed a campaign before converting leads.");
      return;
    }
    await runAction(`convert-${lead.dedupeKey}-${target}`, async () => {
      await marketingStore.api.convertDiscoveredLead({
        lead: lead as unknown as Record<string, unknown>,
        target,
        campaignId,
      });
      marketingStore.pushToast(
        "ok",
        `Converted "${lead.title}" to ${target === "bd" ? "BD Deal" : "VIP Prospect"}`,
      );
      await marketingStore.loadCore();
    });
  };

  const readiness = selectedCityPack?.readiness;
  const waitlistCount = readiness?.waitlistCount ?? readiness?.verifiedWaitlistAdults ?? 0;
  const signedVenuesCount = readiness?.signedVenuesCount ?? readiness?.signedVenues ?? 0;
  const canPromote = Boolean(readiness?.canPromote ?? readiness?.readyForNext);
  const readinessBlockers = readiness?.blockers ?? [];

  const simDigest = s.simState?.snapshot?.digest ?? s.lastLaunchSim?.digest;
  const simSeed = s.simState?.snapshot?.seed ?? s.lastLaunchSim?.seeds?.[0];
  const cityOptions = cities.length ? cities : [{ code: "nyc", label: "New York City", stage: "seed_waitlist" }];
  const formatBlocker = (raw: string) =>
    raw
      .replace(/\(unmeasuredc\)/gi, "(unmeasured)")
      .replace(/\((\d+)c\)/g, (_m, cents: string) => `(${formatUsdCents(Number.parseInt(cents, 10))})`);

  return (
    <div className="flex flex-col gap-4">
      <KpiGrid className="lg:grid-cols-4">
        <Kpi
          label="Spend Velocity"
          value={formatUsdCents(spentCents)}
          delta={{ value: `${formatPct(spendShare)} of ${formatUsdCents(monthlyBudget)}`, tone: spendShare > 0.9 ? "warn" : "muted" }}
          tone={spendShare > 0.95 ? "warn" : undefined}
          title={`Reserved: ${formatUsdCents(reservedCents)}`}
        />
        <Kpi
          label="Blended CPA"
          value={cpaCents > 0 ? formatUsdCents(cpaCents) : "—"}
          delta={{
            value: `Target ${formatUsdCents(targetCpaCents)}`,
            tone: cpaCents > 0 && cpaCents <= targetCpaCents ? "ok" : cpaCents > targetCpaCents ? "warn" : "muted",
          }}
          sparkline={cpaHistory.length >= 2 ? cpaHistory : undefined}
          target={Math.round(targetCpaCents / 100)}
          tone={cpaCents > targetCpaCents ? "warn" : cpaCents > 0 ? "ok" : undefined}
        />
        <Kpi
          label="Verified 18+ Signups"
          value={verifiedSignups.toLocaleString("en-US")}
          delta={{ value: `${siteVisits.toLocaleString("en-US")} visits`, tone: verifiedSignups > 0 ? "ok" : "muted" }}
        />
        <Kpi
          label="Core Queue Pressure"
          value={`${openReviews} open`}
          delta={{
            value: `${overdueReviews} overdue · ${outboundWaiting} queued`,
            tone: overdueReviews > 0 || pressurePaused ? "destructive" : "ok",
          }}
          tone={pressurePaused || overdueReviews > 0 ? "destructive" : "ok"}
          toneLabel={pressurePaused ? "Backpressure paused" : "Core healthy"}
        />
      </KpiGrid>

      {pressurePaused || overdueReviews > 0 || alerts.length > 0 || safetyViolations > 0 ? (
        <div className="flex flex-col gap-2">
          {pressurePaused || overdueReviews > 0 ? (
            <Alert variant="warn" title="Core queue backpressure">
              {`Paused queues: ${(summary?.corePressure.pausedQueues ?? []).join(", ") || "none"} · ${overdueReviews} overdue reviews · ${outboundWaiting} outbound waiting.`}
            </Alert>
          ) : null}
          {safetyViolations > 0 ? (
            <Alert variant="destructive" title="Safety invariant alert">
              {`${safetyViolations} safety invariant violations detected. Paid acquisition and outreach require immediate inspection.`}
            </Alert>
          ) : null}
          {alerts.slice(0, 3).map((alert) => (
            <Alert key={alert.id} variant={alert.severity === "critical" ? "destructive" : "warn"} title={humanize(alert.metric)}>
              {alert.message}
            </Alert>
          ))}
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-12">
        <section className="flex flex-col gap-2 lg:col-span-7">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">9-Stage Acquisition & Consent Funnel</h2>
            {s.funnel ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {`${s.funnel.totalActors.toLocaleString("en-US")} actors · k≥${s.funnel.kFloor}`}
              </span>
            ) : null}
          </div>
          <FunnelChart
            steps={funnelSteps}
            onInspectDropOff={(from, to) => setDropOffFocus({ from: from.label, to: to.label, dropped: Math.max(0, from.count - to.count) })}
            empty="Seed a city or step the simulation to populate funnel stages."
          />
          {dropOffFocus ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs">
              <span className="text-foreground">
                {`Drop-off ${dropOffFocus.from} → ${dropOffFocus.to}: ${dropOffFocus.dropped.toLocaleString("en-US")} actors`}
              </span>
              <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                {(s.funnel?.dropOffReasons ?? []).slice(0, 3).map((reason) => (
                  <span key={reason.reason} className="tabular-nums">
                    {`${humanize(reason.reason)}: ${reason.suppressed ? "<5" : reason.count}`}
                  </span>
                ))}
                <Button variant="ghost" size="sm" onClick={() => setDropOffFocus(null)}>
                  Clear
                </Button>
              </div>
            </div>
          ) : null}
        </section>

        <div className="flex flex-col gap-4 lg:col-span-5">
          <section className="flex flex-col gap-2 rounded-md border border-border bg-card p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">Bandit Allocation</h2>
              <Button
                variant="outline"
                size="sm"
                disabled={banditArms.length === 0}
                loading={busy === "rebalance"}
                onClick={() =>
                  void runAction("rebalance", async () => {
                    await marketingStore.api.rebalanceBandit(activeCampaign?.id);
                    marketingStore.pushToast("ok", "Rebalanced bandit arms");
                    await marketingStore.loadCore();
                  })
                }
              >
                Rebalance
              </Button>
            </div>
            <div className="overflow-x-auto">
              <DataTable
                columns={[
                  { key: "arm", label: "Arm" },
                  { key: "weight", label: "Wt", numeric: true },
                  { key: "cpa", label: "CPA / Target", numeric: true },
                  { key: "stop", label: "STOP%", numeric: true },
                  { key: "ftc", label: "FTC" },
                ]}
                empty={banditArms.length === 0 ? "No bandit arms seeded." : undefined}
              >
                {banditArms.map((arm) => {
                  const armCpa =
                    arm.cpaCents !== undefined
                      ? arm.cpaCents
                      : arm.signups > 0
                        ? Math.round(arm.spendCents / arm.signups)
                        : null;
                  const armTargetCpa = arm.targetCpaCents ?? targetCpaCents;
                  const armStopRate =
                    arm.stopRate !== undefined
                      ? arm.stopRate
                      : arm.totalContacts > 0
                        ? arm.stopEvents / arm.totalContacts
                        : 0;
                  const ftcFailCount = arm.ftcFailCount ?? 0;
                  const overCpa = armCpa !== null && armTargetCpa > 0 && armCpa > armTargetCpa;
                  return (
                    <TableRow key={arm.id}>
                      <DataCell>
                        <div className="font-medium text-foreground">{arm.label}</div>
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span>{humanize(arm.track)}</span>
                          {arm.status !== "active" ? (
                            <StatusMark
                              tone={arm.status === "killed" ? "destructive" : "warn"}
                              label={humanize(arm.status)}
                              showLabel
                            />
                          ) : null}
                        </div>
                      </DataCell>
                      <DataCell numeric>{`${Math.round(arm.weight * 100)}%`}</DataCell>
                      <DataCell numeric>
                        <span className={overCpa ? "font-semibold text-warn" : "text-foreground"}>
                          {armCpa !== null ? formatUsdCents(armCpa) : "—"}
                        </span>
                        <span className="text-muted-foreground">{` / ${formatUsdCents(armTargetCpa)}`}</span>
                      </DataCell>
                      <DataCell numeric>
                        <span className={armStopRate >= 0.05 ? "font-semibold text-destructive" : armStopRate >= 0.02 ? "text-warn" : "text-foreground"}>
                          {formatPct(armStopRate)}
                        </span>
                      </DataCell>
                      <DataCell>
                        <StatusMark
                          tone={ftcFailCount > 0 ? "destructive" : "ok"}
                          label={ftcFailCount > 0 ? `${ftcFailCount} fail` : "Pass"}
                          showLabel
                        />
                      </DataCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          </section>

          <section className="flex flex-col gap-2 rounded-md border border-border bg-card p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">City Budget Tracks</h2>
              <span className="text-xs tabular-nums text-muted-foreground">{formatUsdCents(monthlyBudget)}</span>
            </div>
            <MeterBars rows={trackRows} ranked={false} format={(v) => `$${v.toLocaleString("en-US")}`} empty="No budget tracks configured." />
          </section>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <section className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">City Readiness</h2>
            <div className="w-36">
              <Select aria-label="Target city" value={s.selectedCity} onValueChange={(city) => marketingStore.setSelectedCity(city)} className="h-8 text-xs">
                {cityOptions.map((city) => (
                  <SelectItem key={city.code} value={city.code}>
                    {city.label ?? city.name ?? city.code.toUpperCase()}
                  </SelectItem>
                ))}
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 text-xs tabular-nums">
            <div className="rounded-sm bg-muted/50 p-2">
              <div className="text-muted-foreground">Stage</div>
              <div className="font-semibold text-foreground">
                {humanize(selectedCityPack?.overrideStage ?? readiness?.currentStage ?? selectedCityPack?.stage ?? "researching")}
              </div>
            </div>
            <div className="rounded-sm bg-muted/50 p-2">
              <div className="text-muted-foreground">Waitlist 18+</div>
              <div className="font-semibold text-foreground">{waitlistCount}</div>
            </div>
            <div className="rounded-sm bg-muted/50 p-2">
              <div className="text-muted-foreground">Signed venues</div>
              <div className="font-semibold text-foreground">{signedVenuesCount}</div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-xs">
            <StatusMark
              tone={canPromote ? "ok" : readinessBlockers.length > 0 ? "warn" : "neutral"}
              label={canPromote ? `Ready for ${humanize(readiness?.nextStage ?? "next")}` : `${readinessBlockers.length} readiness blockers`}
              showLabel
            />
          </div>

          {readinessBlockers.length > 0 ? (
            <ul className="flex flex-col gap-1 rounded-sm bg-muted/40 p-2 text-xs text-muted-foreground">
              {readinessBlockers.slice(0, 3).map((blocker) => (
                <li key={blocker}>{formatBlocker(blocker)}</li>
              ))}
            </ul>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              loading={busy === "seed"}
              onClick={() =>
                void runAction("seed", async () => {
                  await marketingStore.api.seedCity(s.selectedCity);
                  marketingStore.pushToast("ok", `Seeded ${s.selectedCity.toUpperCase()} launch pack`);
                  await marketingStore.loadAll();
                })
              }
            >
              {`Seed ${s.selectedCity.toUpperCase()}`}
            </Button>
            <Button
              variant="outline"
              size="sm"
              loading={busy === "discover"}
              onClick={() =>
                void runAction("discover", async () => {
                  const res = await marketingStore.api.discoverCity(s.selectedCity, { includeVipBd: true });
                  const leads = Array.isArray(res.leads) ? res.leads : [];
                  const persisted = res.persistedCount ?? res.summary?.persistedCount ?? 0;
                  marketingStore.recordDiscoveredLeads(leads as typeof s.datasets.discoveredLeads);
                  marketingStore.pushToast(
                    "ok",
                    `Discovered ${leads.length} ${s.selectedCity.toUpperCase()} leads (${persisted} persisted)`,
                  );
                })
              }
            >
              Discover Leads
            </Button>
          </div>

          {s.datasets.discoveredLeads.length > 0 ? (
            <div className="flex flex-col gap-1.5 border-t border-border pt-2">
              <div className="text-xs font-medium text-muted-foreground">
                {`Latest Discovered Leads (${s.datasets.discoveredLeads.length})`}
              </div>
              <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto text-xs">
                {s.datasets.discoveredLeads.slice(0, 12).map((lead) => (
                  <div
                    key={lead.dedupeKey || `${lead.source}-${lead.title}-${lead.score}`}
                    className="flex flex-col gap-1 rounded-sm border border-border bg-muted/30 px-2 py-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-foreground">{lead.title}</span>
                      <span className="shrink-0 font-mono text-muted-foreground">
                        {`${lead.category} · ${lead.score}`}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="truncate text-muted-foreground">
                        {`${lead.source}${lead.contactHint ? ` · ${lead.contactHint}` : ""}`}
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          variant="outline"
                          size="sm"
                          loading={busy === `convert-${lead.dedupeKey}-bd`}
                          onClick={() => void handleConvertLead(lead, "bd")}
                        >
                          → BD
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          loading={busy === `convert-${lead.dedupeKey}-vip`}
                          onClick={() => void handleConvertLead(lead, "vip")}
                        >
                          → VIP
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </section>

        <section className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">LLM Burn & Sim Digest</h2>
            <StatusMark
              tone={llmUsage?.budgetDecision?.allowed === false ? "destructive" : "ok"}
              label={llmUsage?.budgetDecision?.allowed === false ? "Cap reached" : "Within cap"}
              showLabel
            />
          </div>
          <div className="flex flex-col gap-1 text-xs tabular-nums">
            <div className="flex items-baseline justify-between">
              <span className="text-muted-foreground">{`${llmCalls} calls · ${llmCached} cached (${formatPct(llmCacheRate)})`}</span>
              <span className="font-mono font-semibold text-foreground">{`${formatMicrosUsd(llmCostMicros)} / ${formatMicrosUsd(llmCostCapMicros)}`}</span>
            </div>
            <Progress value={llmCostMicros} max={Math.max(1, llmCostCapMicros)} aria-label="Daily LLM cost usage" className="h-1.5" />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-xs">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate font-mono text-muted-foreground">
                {simDigest ? `Digest ${simDigest.slice(0, 12)} · seed ${simSeed ?? 11}` : "No launch sim digest yet"}
              </span>
              {s.lastLaunchSim ? (
                <StatusMark
                  tone={s.lastLaunchSim.pass ? "ok" : "destructive"}
                  label={
                    s.lastLaunchSim.blockingTotal !== undefined
                      ? `${s.lastLaunchSim.blockingPassed ?? 0}/${s.lastLaunchSim.blockingTotal} blocking gates`
                      : s.lastLaunchSim.pass
                        ? "Gates passed"
                        : "Gates failed"
                  }
                  showLabel
                />
              ) : null}
            </div>
            <Button
              variant="outline"
              size="sm"
              loading={busy === "launch-sim"}
              onClick={() => void runAction("launch-sim", () => marketingStore.runLaunchSim(s.selectedCity))}
            >
              Dry-Run Sim
            </Button>
          </div>
        </section>

        <section className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">Campaign Controls</h2>
            <div className="flex items-center gap-2">
              <StatusMark
                tone={overview?.daemon?.running ? "ok" : "neutral"}
                label={overview?.daemon?.running ? "Autopilot on" : "Autopilot idle"}
                showLabel
              />
              <Button variant="outline" size="sm" onClick={() => { setCampCity(s.selectedCity); setCreateOpen(true); }}>
                New Campaign
              </Button>
            </div>
          </div>
          {activeCampaign ? (
            <>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-medium text-foreground">{`${activeCampaign.name} · ${activeCampaign.city.toUpperCase()}`}</span>
                <StatusMark
                  tone={activeCampaign.status === "active" ? "ok" : activeCampaign.status === "paused" ? "warn" : "neutral"}
                  label={humanize(activeCampaign.status)}
                  showLabel
                />
              </div>
              <Segments
                aria-label="Campaign risk dial"
                value={activeCampaign.riskDial}
                onValueChange={(dial) =>
                  void runAction("risk", async () => {
                    await marketingStore.api.setRiskDial(activeCampaign.id, dial);
                    marketingStore.pushToast("ok", `Risk dial set to ${dial}`);
                    await marketingStore.loadCore();
                  })
                }
                options={riskDials}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={activeCampaign.billingArmed ? "destructive" : "outline"}
                  size="sm"
                  loading={busy === "billing"}
                  onClick={() =>
                    void runAction("billing", async () => {
                      await marketingStore.api.setRiskDial(activeCampaign.id, activeCampaign.riskDial, !activeCampaign.billingArmed);
                      marketingStore.pushToast("ok", activeCampaign.billingArmed ? "Billing disarmed" : "Billing armed");
                      await marketingStore.loadCore();
                    })
                  }
                >
                  {activeCampaign.billingArmed ? "Disarm Billing" : "Arm Billing"}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  loading={busy === "camp-status"}
                  onClick={() =>
                    void runAction("camp-status", async () => {
                      const nextStatus = activeCampaign.status === "paused" ? "active" : "paused";
                      await marketingStore.api.updateCampaign(activeCampaign.id, { status: nextStatus });
                      marketingStore.pushToast("ok", `Campaign ${nextStatus}`);
                      await marketingStore.loadCore();
                    })
                  }
                >
                  {activeCampaign.status === "paused" ? "Resume Campaign" : "Pause Campaign"}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  loading={busy === "daemon"}
                  onClick={() =>
                    void runAction("daemon", async () => {
                      await marketingStore.api.toggleDaemon(!overview?.daemon?.running);
                      marketingStore.pushToast("ok", overview?.daemon?.running ? "Autopilot stopped" : "Autopilot started");
                      await marketingStore.loadCore();
                    })
                  }
                >
                  {overview?.daemon?.running ? "Stop Autopilot" : "Start Autopilot"}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  loading={busy === "daemon-tick"}
                  onClick={() =>
                    void runAction("daemon-tick", async () => {
                      await marketingStore.api.runDaemonTick(activeCampaign.id);
                      marketingStore.pushToast("ok", "Completed manual autopilot tick");
                      await marketingStore.loadCore();
                    })
                  }
                >
                  Run Autopilot Tick
                </Button>
              </div>
              <div className="text-xs tabular-nums text-muted-foreground">
                {`Ticks: ${overview?.daemon?.tickCount ?? 0}${overview?.daemon?.lastTickAt ? ` · Last: ${overview.daemon.lastTickAt.slice(11, 19)}Z` : ""}`}
              </div>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">Seed a city or create a campaign to activate controls.</p>
          )}
        </section>
      </div>

      <CommandOperatorTools />

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogTitle>Create Marketing Campaign</DialogTitle>
          <form className="flex flex-col gap-3" onSubmit={(e) => void handleCreateCampaign(e)}>
            <div className="flex flex-col gap-1">
              <Label htmlFor="camp-name" className="text-xs">Campaign Name</Label>
              <Input id="camp-name" placeholder="NYC Spring Launch" value={campName} onChange={(e) => setCampName(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="camp-slug" className="text-xs">Slug (optional)</Label>
                <Input id="camp-slug" placeholder="nyc-spring" value={campSlug} onChange={(e) => setCampSlug(e.target.value)} className="h-8 text-xs" />
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-xs">City</Label>
                <Select aria-label="Campaign city" value={campCity} onValueChange={setCampCity} className="h-8 text-xs">
                  {cityOptions.map((c) => (
                    <SelectItem key={c.code} value={c.code}>
                      {c.label ?? c.name ?? c.code.toUpperCase()}
                    </SelectItem>
                  ))}
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-xs">App</Label>
                <Select aria-label="Campaign app" value={campAppId} onValueChange={setCampAppId} className="h-8 text-xs">
                  {appOptions.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                  ))}
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Risk Dial</Label>
                <Select aria-label="Initial risk dial" value={campDial} onValueChange={setCampDial} className="h-8 text-xs">
                  {riskDials.map((d) => (
                    <SelectItem key={d.value} value={d.value}>{d.label}</SelectItem>
                  ))}
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="camp-monthly" className="text-xs">Monthly ($)</Label>
                <Input id="camp-monthly" type="number" min="1" step="0.01" value={campMonthlyUsd} onChange={(e) => setCampMonthlyUsd(e.target.value)} className="h-8 text-xs" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="camp-daily" className="text-xs">Daily Cap ($)</Label>
                <Input id="camp-daily" type="number" min="1" step="0.01" value={campDailyUsd} onChange={(e) => setCampDailyUsd(e.target.value)} className="h-8 text-xs" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="camp-task" className="text-xs">Max Task ($)</Label>
                <Input id="camp-task" type="number" min="1" step="0.01" value={campMaxTaskUsd} onChange={(e) => setCampMaxTaskUsd(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setCreateOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "create-campaign"}>Create Campaign</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
