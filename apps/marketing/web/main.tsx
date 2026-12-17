import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Alert,
  BrandMark,
  Button,
  Segments,
  Select,
  SelectItem,
  SimControlBar,
  Spinner,
  StatusMark,
  Toast,
  Toaster,
  TokenPrompt,
  TopBar,
  type SimChaosOption,
  type SimResponseMode,
  type SimSpeed,
  type SimStepSize,
} from "@thenetwork/ui";
import { ntwrkBrand } from "../../../packages/core/src/generated/brandIdentity.ts";
import { gmailBrowserReady } from "./GmailConnectionPanel.tsx";
import { humanize } from "./format.ts";
import { marketingStore, useMarketingStore } from "./store.ts";
import type { BrandTheme, WorkspaceId } from "./types.ts";
import { CommandWorkspace } from "./workspaces/Command.tsx";
import { FieldTrustWorkspace } from "./workspaces/FieldTrust.tsx";
import { FleetOpsWorkspace } from "./workspaces/FleetOps.tsx";
import { GrowthAnalyticsWorkspace } from "./workspaces/GrowthAnalytics.tsx";
import { OutreachPipelinesWorkspace } from "./workspaces/OutreachPipelines.tsx";

const WORKSPACES: { value: WorkspaceId; label: string }[] = [
  { value: "command", label: "Command" },
  { value: "analytics", label: "Growth & Analytics" },
  { value: "outreach", label: "Outreach & Pipelines" },
  { value: "trust", label: "Field & Trust" },
  { value: "fleet", label: "Fleet & Ops" },
];

const DEFAULT_SCENARIOS = [
  { id: "city_launch", label: "City Launch" },
  { id: "viral_spike", label: "Viral Spike" },
  { id: "platform_crackdown", label: "Platform Crackdown" },
  { id: "cold_start", label: "Cold Start" },
  { id: "high_volume_stress", label: "High Volume Stress" },
];

const CHAOS_FAULTS: Array<{ id: string; label: string; payload: Record<string, unknown> }> = [
  { id: "rate_limit_spike", label: "429 Spike", payload: { id: "rate_limit_spike", services: ["x", "instagram", "tiktok"], probability: 0.7, faultKind: "rate_limit_spike" } },
  { id: "shadowban_wave", label: "Shadowban Wave", payload: { id: "shadowban_wave", services: ["x", "instagram", "tiktok"], probability: 1, faultKind: "shadowban_wave" } },
  { id: "gmail_bounce_storm", label: "Gmail Bounce Storm", payload: { id: "gmail_bounce_storm", service: "gmail_local", probability: 1, faultKind: "email_bounce_storm" } },
  { id: "stop_storm", label: "STOP Storm", payload: { id: "stop_storm", service: "blooio", probability: 0.8, faultKind: "blooio_safety" } },
  { id: "blooio_safety", label: "Blooio Safety", payload: { id: "blooio_safety", service: "blooio", probability: 1, faultKind: "blooio_safety" } },
  { id: "meta_ads_latency", label: "Meta Ads Latency", payload: { id: "meta_ads_latency", service: "meta_ads", probability: 0.8, faultKind: "latency" } },
  { id: "core_backlog", label: "Core Backlog", payload: { id: "core_backlog", service: "all", probability: 0.8, faultKind: "latency" } },
];

const VALID_SIM_SPEEDS = new Set<SimSpeed>(["1x", "10x", "60x", "360x", "1000x", "turbo"]);

function resolveSimSpeed(raw: string | undefined): SimSpeed {
  if (raw && VALID_SIM_SPEEDS.has(raw as SimSpeed)) return raw as SimSpeed;
  return "60x";
}

export function App() {
  const s = useMarketingStore();
  const [tokenInput, setTokenInput] = useState("");

  useEffect(() => {
    if (s.token) {
      void marketingStore.loadAll();
      marketingStore.connectSse();
    }
    return () => {
      marketingStore.disconnectSse();
    };
  }, [s.token]);

  useEffect(() => {
    if (s.authStatus !== "authed") return;
    const detectChrome = () => {
      if (document.visibilityState === "visible") void marketingStore.refreshGmailConnection();
    };
    detectChrome();
    document.addEventListener("visibilitychange", detectChrome);
    window.addEventListener("focus", detectChrome);
    return () => {
      document.removeEventListener("visibilitychange", detectChrome);
      window.removeEventListener("focus", detectChrome);
    };
  }, [s.authStatus, s.token]);

  if (s.authStatus === "unauthorized" || (!s.token && s.authStatus !== "authed")) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
        <div className="flex w-full max-w-md flex-col gap-4 rounded-lg border border-border bg-card p-6 shadow-md">
          <h1 className="flex items-center gap-2 text-base font-semibold">
            <BrandMark logo={ntwrkBrand.logo} className="size-6" />
            <span>Global Growth Command Center</span>
          </h1>
          {s.authMessage ? <Alert variant="destructive">{s.authMessage}</Alert> : null}
          <TokenPrompt
            title="Bearer token required"
            inputLabel="Marketing bearer token"
            placeholder="Paste MARKETING_TOKEN"
            submitLabel="Connect"
            value={tokenInput}
            onValueChange={setTokenInput}
            canSubmit={tokenInput.trim().length > 0}
            onSubmitToken={(tok) => {
              marketingStore.setToken(tok);
              setTokenInput("");
            }}
          />
        </div>
      </main>
    );
  }

  if (s.authStatus === "checking" && !s.summary) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
        <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-card px-8 py-6 shadow-sm">
          <Spinner />
          <h1 className="text-sm font-semibold text-foreground">Connecting to Growth Command Center</h1>
          <p className="text-xs text-muted-foreground">Loading campaigns, telemetry, and compliance gates…</p>
        </div>
      </main>
    );
  }

  if (s.authStatus === "error" && !s.summary) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
        <div className="flex w-full max-w-md flex-col gap-4 rounded-lg border border-border bg-card p-6 shadow-md">
          <h1 className="flex items-center gap-2 text-base font-semibold">
            <BrandMark logo={ntwrkBrand.logo} className="size-6" />
            <span>Global Growth Command Center</span>
          </h1>
          <Alert variant="destructive" title="Unable to reach Marketing API">
            {s.authMessage ?? "Check that the marketing server is running and retry."}
          </Alert>
          <div className="flex items-center gap-2">
            <Button variant="primary" size="sm" loading={s.loading} onClick={() => void marketingStore.loadAll()}>
              Retry Connection
            </Button>
            <Button variant="outline" size="sm" onClick={() => marketingStore.setToken("")}>
              Change Token
            </Button>
          </div>
        </div>
      </main>
    );
  }

  const snap = s.simState?.snapshot;
  const simRunning = snap?.paused !== undefined ? !snap.paused : Boolean(snap?.playing ?? snap?.running);
  const simSpeed: SimSpeed = resolveSimSpeed(snap?.speedPreset ?? snap?.speed);
  const simMode: SimResponseMode =
    snap?.effectiveResponseMode ?? snap?.responseStats?.effectiveMode ?? snap?.responseMode ?? snap?.responseStats?.mode ?? s.simState?.responseMode ?? "canned";
  const simScenarioId = s.simState?.scenarioId ?? "city_launch";
  const simScenarios =
    s.simState?.scenarios && s.simState.scenarios.length > 0
      ? s.simState.scenarios.map((sc) => ({ id: sc.id, label: sc.title ?? sc.label ?? sc.name ?? humanize(sc.id) }))
      : DEFAULT_SCENARIOS;

  const budgetSpentUsd =
    snap?.llmBudget?.spentUsd ??
    (snap?.llmBudget?.spentMicros !== undefined ? snap.llmBudget.spentMicros / 1_000_000 : undefined) ??
    snap?.responseStats?.spentUsd ??
    snap?.responseStats?.costUsd ??
    (s.summary?.llmUsage.usage.costMicros ?? 0) / 1_000_000;
  const budgetLimitUsd =
    snap?.llmBudget?.limitUsd ??
    (snap?.llmBudget?.limitMicros !== undefined ? snap.llmBudget.limitMicros / 1_000_000 : undefined) ??
    snap?.responseStats?.budgetLimitUsd ??
    (s.summary?.llmUsage.caps.dailyCostCapMicros ?? 10_000_000) / 1_000_000;

  const score = Math.round(snap?.scorecard?.totalScore ?? snap?.scorecard?.score ?? snap?.score ?? 100);
  const safetyViolations =
    snap?.scorecard?.safetyViolations ??
    snap?.safetyViolations ??
    (s.anomalies?.safety.canaryLeaks ?? 0) +
      (s.anomalies?.safety.teenViolationContacts ?? 0) +
      (s.anomalies?.safety.crossAppLeaks ?? 0) +
      (s.anomalies?.safety.unverifiedAdultPayouts ?? 0);

  const activeChaosIds = new Set(
    (snap?.activeChaos ?? []).map((item) => (typeof item === "string" ? item : item.id)),
  );
  const isChaosActive = (id: string) =>
    activeChaosIds.has(id) || [...activeChaosIds].some((activeId) => activeId.startsWith(`${id}-`));
  const chaosOptions: SimChaosOption[] = CHAOS_FAULTS.map((fault) => ({
    id: fault.id,
    label: fault.label,
    active: isChaosActive(fault.id),
  }));

  const simDay = snap?.simDay ?? snap?.scorecard?.simDay;
  const simTimeLabel = (() => {
    if (snap?.simTimeLabel) return snap.simTimeLabel;
    if (snap?.simTimeMs !== undefined && Number.isFinite(snap.simTimeMs)) {
      const dt = new Date(snap.simTimeMs);
      const hh = String(dt.getUTCHours()).padStart(2, "0");
      const mm = String(dt.getUTCMinutes()).padStart(2, "0");
      return `Day ${Math.max(0, Math.floor(simDay ?? 0))} · ${hh}:${mm}`;
    }
    if (simDay !== undefined) return `Day ${Math.max(0, Math.floor(simDay))} · 00:00`;
    return "Sim Ready";
  })();

  const handleStep = (step: SimStepSize) => {
    const preset = step === "15m" ? "+15m" : step === "1h" ? "+1h" : "+1d";
    void marketingStore.sendSimCommand({ type: "step", step: preset });
  };

  const handleToggleChaos = (chaosId: string) => {
    const active = isChaosActive(chaosId);
    const fault = CHAOS_FAULTS.find((f) => f.id === chaosId);
    if (active) {
      const matching = [...activeChaosIds].filter((id) => id === chaosId || id.startsWith(`${chaosId}-`));
      void (async () => {
        for (const id of matching) {
          await marketingStore.sendSimCommand({ type: "clear_chaos", id });
        }
        marketingStore.pushToast("ok", `Cleared ${fault?.label ?? chaosId}`);
      })();
    } else if (fault) {
      void marketingStore.sendSimCommand({ type: "trigger_chaos", ...fault.payload }, `Injected ${fault.label}`);
    }
  };

  const activeWorkspaceLabel = WORKSPACES.find((w) => w.value === s.workspace)?.label ?? "Command";
  const campaigns = s.datasets.campaigns;
  const activeCampaign = campaigns.find((c) => c.id === s.selectedCampaignId) ?? campaigns[0];
  const emergencyLockdown =
    Boolean(s.summary?.overview?.emergencyLockdown) ||
    (s.summary?.overview?.campaigns?.lockdownCount ?? 0) > 0 ||
    activeCampaign?.riskDial === "lockdown";
  const slopCash = s.summary?.overview?.slopCash;

  return (
    <div className="flex min-h-screen flex-col overflow-x-clip bg-background text-foreground">
      <TopBar
        brand={
          <span className="inline-flex items-center gap-2">
            <BrandMark logo={ntwrkBrand.logo} className="size-5" />
            <span>Command Center</span>
          </span>
        }
        end={
          <div className="flex max-w-full flex-wrap items-center gap-2">
            {campaigns.length > 0 ? (
              <div className="w-full max-w-52 sm:w-52">
                <Select
                  aria-label="Active campaign"
                  value={s.selectedCampaignId || campaigns[0]?.id || ""}
                  onValueChange={(id) => marketingStore.setSelectedCampaign(id)}
                  className="h-8 truncate whitespace-nowrap text-xs"
                >
                  {campaigns.map((camp) => {
                    const shortName = camp.name.length > 24 ? `${camp.name.slice(0, 23)}…` : camp.name;
                    return (
                      <SelectItem key={camp.id} value={camp.id}>
                        {`${shortName} (${camp.city.toUpperCase()})`}
                      </SelectItem>
                    );
                  })}
                </Select>
              </div>
            ) : null}
            <div className="w-28">
              <Select aria-label="Brand theme" value={s.brand} onValueChange={(b) => marketingStore.setBrand(b as BrandTheme)} className="h-8 text-xs">
                <SelectItem value="network">ntwrk.party</SelectItem>
                <SelectItem value="love">slop.date</SelectItem>
                <SelectItem value="career">peon.biz</SelectItem>
                <SelectItem value="friendship">friends.help</SelectItem>
              </Select>
            </div>
            <StatusMark tone={s.sseConnected ? "ok" : "warn"} label={s.sseConnected ? "Live SSE" : "Polling (15s)"} showLabel />
            {s.gmailCheck === "idle" && (s.gmailCheckError || s.gmailStatus) ? (
              <Button variant="outline" size="sm" onClick={() => marketingStore.openLocalGmailWorkspace()}>
                {s.gmailStatus?.needsTakeover
                  ? "Gmail: Action needed"
                  : gmailBrowserReady(s)
                    ? s.gmailStatus?.sendEnabled
                      ? "Gmail: Direct send"
                      : "Gmail: Drafts only"
                    : "Set up local Gmail"}
              </Button>
            ) : null}
            <Button variant="outline" size="sm" loading={s.loading || s.workspaceLoading} onClick={() => void marketingStore.loadAll()}>
              Refresh
            </Button>
          </div>
        }
      >
        <div className="max-w-full overflow-x-auto">
          <Segments
            aria-label="Command Center workspace"
            value={s.workspace}
            onValueChange={(w) => marketingStore.setWorkspace(w as WorkspaceId)}
            options={WORKSPACES}
          />
        </div>
      </TopBar>

      {emergencyLockdown ? (
        <div role="alert" className="border-b border-destructive bg-destructive/15 px-4 py-2.5 text-destructive">
          <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <StatusMark tone="destructive" label="EMERGENCY LOCKDOWN" showLabel />
              <span className="font-medium text-foreground">
                Lockdown is active — automated outreach, paid ad spend, and autopilot dispatch are halted.
              </span>
            </div>
            <div className="flex items-center gap-2">
              {s.workspace !== "command" ? (
                <Button variant="destructive" size="sm" onClick={() => marketingStore.setWorkspace("command")}>
                  Open Campaign Controls
                </Button>
              ) : null}
              {s.workspace !== "trust" ? (
                <Button variant="outline" size="sm" onClick={() => marketingStore.setWorkspace("trust")}>
                  Compliance Audit
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {s.simEnabled ? (
        <div className="max-w-full overflow-x-auto border-b border-border bg-background/95 px-4 py-2">
          <SimControlBar
            running={simRunning}
            onToggleRun={() => void marketingStore.sendSimCommand({ type: simRunning ? "pause" : "play" })}
            onStep={handleStep}
            speed={simSpeed}
            onSpeedChange={(speed) => void marketingStore.sendSimCommand({ type: "set_speed", speed })}
            scenarios={simScenarios}
            scenarioId={simScenarioId}
            onScenarioChange={(scenarioId) =>
              void marketingStore.sendSimCommand({ type: "reset_scenario", scenarioId }, `Loaded ${scenarioId}`)
            }
            responseMode={simMode}
            onResponseModeChange={(mode) =>
              void marketingStore.sendSimCommand({ type: "set_response_mode", mode }, `Response mode: ${mode}`)
            }
            budgetSpentUsd={budgetSpentUsd}
            budgetLimitUsd={budgetLimitUsd}
            chaosOptions={chaosOptions}
            onTriggerChaos={handleToggleChaos}
            score={score}
            safetyViolations={safetyViolations}
            simTimeLabel={simTimeLabel}
          />
          {snap?.llmUnavailableReason ? (
            <div className="mt-1.5 text-xs text-warn">
              {`LLM fallback active: ${snap.llmUnavailableReason}`}
            </div>
          ) : null}
        </div>
      ) : null}

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 p-4 pb-12">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-lg font-semibold text-foreground">{activeWorkspaceLabel}</h1>
          {s.workspaceLoading ? <Spinner /> : null}
        </div>
        {s.workspace === "command" ? <CommandWorkspace /> : null}
        {s.workspace === "analytics" ? <GrowthAnalyticsWorkspace /> : null}
        {s.workspace === "outreach" ? <OutreachPipelinesWorkspace /> : null}
        {s.workspace === "trust" ? <FieldTrustWorkspace /> : null}
        {s.workspace === "fleet" ? <FleetOpsWorkspace /> : null}
      </main>

      <footer className="border-t border-border bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
        <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span>slop.cash settlement hook</span>
            <StatusMark tone="neutral" label={slopCash?.enabled ? "Enabled" : "Locked off"} showLabel />
          </div>
          <div className="flex flex-wrap items-center gap-3 tabular-nums">
            {emergencyLockdown ? <StatusMark tone="destructive" label="Lockdown active" showLabel /> : null}
            <span>{`City: ${s.selectedCity.toUpperCase()}`}</span>
            <StatusMark tone={s.sseConnected ? "ok" : "warn"} label={s.sseConnected ? "SSE live" : "Polling (15s)"} showLabel />
          </div>
        </div>
      </footer>

      <Toaster className="bottom-4 left-4 right-4 w-auto sm:right-auto sm:w-96">
        {s.toasts.map((toast) => (
          <Toast key={toast.id} variant={toast.tone} onDismiss={() => marketingStore.dismissToast(toast.id)}>
            {toast.message}
          </Toast>
        ))}
      </Toaster>
    </div>
  );
}

const mount = document.getElementById("root");
if (mount) {
  createRoot(mount).render(<App />);
}
