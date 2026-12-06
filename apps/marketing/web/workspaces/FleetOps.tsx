import { type FormEvent, useState } from "react";
import {
  Button,
  DataCell,
  DataTable,
  Dialog,
  DialogContent,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  Progress,
  Segments,
  Select,
  SelectItem,
  StatusMark,
  TableRow,
  Textarea,
  TraceWaterfall,
  type TraceSpan,
  type TraceSpanStatus,
} from "@thenetwork/ui";
import type { DeviceNode } from "../../src/types.ts";
import { GmailConnectionPanel, gmailBrowserReady } from "../GmailConnectionPanel.tsx";
import { formatMicrosUsd, humanize } from "../format.ts";
import { marketingStore, useMarketingStore } from "../store.ts";
import { FleetClockControls } from "./OperatorTools.tsx";

const providers = ["chatgpt", "claude", "gemini", "surplus"];
const emulatorServiceOptions = [
  "*",
  "llm",
  "email",
  "resend",
  "gmail_web",
  "twilio",
  "blooio",
  "social",
  "ads",
  "apollo",
  "stripe",
  "tremendous",
  "dub",
  "luma",
  "rentahuman",
  "devices",
  "discovery",
  "citizens",
];

const citizenArchetypes = [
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

const citizenQuickTriggers = [
  { action: "accept_linkedin", label: "Accept LI" },
  { action: "reply_positive", label: "Reply+" },
  { action: "reply_objection", label: "Objection" },
  { action: "reply_stop", label: "STOP" },
  { action: "reply_ooo", label: "OOO" },
  { action: "bounce_hard", label: "Bounce" },
  { action: "report_spam", label: "Spam" },
  { action: "click_dub", label: "Click Dub" },
] as const;
const faultPresets = [
  { id: "429", label: "HTTP 429 Rate Limit", status: 429, delayMs: 0 },
  { id: "500", label: "HTTP 500 Server Error", status: 500, delayMs: 0 },
  { id: "delay", label: "Slow Response (1500ms)", status: undefined, delayMs: 1500 },
  { id: "403", label: "HTTP 403 Challenge / Forbidden", status: 403, delayMs: 0 },
];

function toWaterfallStatus(status: string): TraceSpanStatus {
  if (status === "ok" || status === "cached") return "ok";
  if (status === "fallback") return "fallback";
  if (status === "leak_blocked") return "leak_blocked";
  if (status === "flagged" || status === "budget_blocked") return "flagged";
  return "error";
}

function countField(val: number | unknown[] | undefined): number {
  if (typeof val === "number") return val;
  if (Array.isArray(val)) return val.length;
  return 0;
}

export function FleetOpsWorkspace() {
  const s = useMarketingStore();
  const [busy, setBusy] = useState<string | null>(null);
  const [liveTickMode, setLiveTickMode] = useState(true);
  const [customPrompt, setCustomPrompt] = useState("");
  const [deviceLiveMode, setDeviceLiveMode] = useState(false);

  const [testTo, setTestTo] = useState("");
  const [testSubject, setTestSubject] = useState("Local Gmail session check");
  const [testBody, setTestBody] = useState("Quick operational check from The Network Command Center.");

  const [deviceDialogOpen, setDeviceDialogOpen] = useState(false);
  const [devLabel, setDevLabel] = useState("");
  const [devPlatform, setDevPlatform] = useState<"macbook" | "android" | "ios">("android");
  const [devHost, setDevHost] = useState("local-mac");
  const [devSerial, setDevSerial] = useState("");

  const [faultService, setFaultService] = useState("twilio");
  const [faultPreset, setFaultPreset] = useState("429");
  const [faultProb, setFaultProb] = useState("1");
  const [faultHits, setFaultHits] = useState("1");
  const [simSender, setSimSender] = useState("+12125550199");
  const [simText, setSimText] = useState("STOP");
  const [simGmailFrom, setSimGmailFrom] = useState("prospect@example.com");
  const [simGmailSubject, setSimGmailSubject] = useState("Re: Quick intro in NYC");
  const [simGmailBody, setSimGmailBody] = useState("Count me in for Thursday evening.");
  const [simDtmfDigits, setSimDtmfDigits] = useState("123456");
  const [selectedCitizenId, setSelectedCitizenId] = useState<string | null>(null);

  const agents = Array.isArray(s.datasets.agents) ? s.datasets.agents : [];
  const devices = Array.isArray(s.datasets.devices) ? s.datasets.devices : [];
  const paidAdapters = Array.isArray(s.summary?.overview.adapters) ? s.summary.overview.adapters : [];
  const socialAdapters = Array.isArray(s.summary?.overview.socialAdapters) ? s.summary.overview.socialAdapters : [];
  const adAdapters = Array.isArray(s.summary?.overview.adAdapters) ? s.summary.overview.adAdapters : [];
  const activeCampaignId = s.selectedCampaignId || s.datasets.campaigns[0]?.id;

  const gmail = s.gmailStatus;
  const gmailEnabled = gmail?.configured ?? s.gmailDraftsEnabled;
  const browserReady = gmailBrowserReady(s);
  const sendReady = browserReady && gmail?.sendEnabled === true;

  const waterfallSpans: TraceSpan[] =
    s.datasets.selectedTraceSpans.length > 0
      ? s.datasets.selectedTraceSpans.map((span) => ({
          id: span.spanId,
          parentId: span.parentSpanId ?? null,
          name: span.name,
          service: span.app,
          startMs: span.startedAt,
          durationMs: span.durationMs,
          status: toWaterfallStatus(span.status),
          tokens: (span.metrics?.inputTokens ?? 0) + (span.metrics?.outputTokens ?? 0) || undefined,
          costUsd: span.metrics?.costMicros ? span.metrics.costMicros / 1_000_000 : undefined,
          model: span.metrics?.model,
          input: span.payloadState === "shredded" ? "[crypto-shredded]" : span.payload,
          attributes: span.tags,
        }))
      : s.datasets.llmTrajectories.slice(0, 12).map((item, idx) => {
          const parsedTs = Date.parse(item.createdAt);
          return {
            id: item.id,
            name: `${item.provider}.${item.model}`,
            service: item.agentId ?? "marketing",
            startMs: Number.isFinite(parsedTs) ? parsedTs : idx * 200,
            durationMs: Math.max(10, item.latencyMs),
            status: toWaterfallStatus(item.status),
            tokens: item.inputTokens + item.outputTokens,
            costUsd: item.costMicros / 1_000_000,
            model: item.model,
            attributes: {
              cached: item.cached,
              leak_blocked: item.leakBlocked,
            },
          };
        });

  const runTestGmail = async (mode: "draft" | "send") => {
    if (!browserReady) return;
    if (mode === "send" && !sendReady) return;
    const to = testTo.trim() || gmail?.account || "";
    if (!to) {
      marketingStore.pushToast("destructive", "Enter a recipient email for the local Gmail test.");
      return;
    }
    const cleanSubject = testSubject.trim() || "Local Gmail test check";
    const cleanBody = testBody.trim() || "Quick operational check from The Network Command Center.";
    setBusy(mode === "send" ? "gmail-test-send" : "gmail-test-draft");
    try {
      const res =
        mode === "send"
          ? await marketingStore.api.sendGmailLocal({
              to,
              subject: cleanSubject,
              bodyText: cleanBody,
              campaignId: activeCampaignId,
              expectedEmail: true,
            })
          : await marketingStore.api.createGmailDraft({
              to,
              subject: cleanSubject,
              bodyText: cleanBody,
              campaignId: activeCampaignId,
              expectedEmail: true,
            });
      marketingStore.recordGmailReceipt({
        at: marketingStore.nowIso(),
        action: mode,
        ok: res.ok !== false,
        to,
        subject: cleanSubject,
        mode: typeof res.mode === "string" ? res.mode : mode,
        status: typeof res.status === "string" ? res.status : mode === "send" ? "sent" : "drafted",
        externalRef: typeof res.externalRef === "string" ? res.externalRef : null,
        threadId: typeof res.threadId === "string" ? res.threadId : null,
        outreachId: typeof res.outreachId === "string" ? res.outreachId : null,
        reason: typeof res.reason === "string" ? res.reason : null,
      });
      marketingStore.pushToast(
        "ok",
        mode === "send" ? `Sent local Gmail test email to ${to}` : `Opened local Gmail test draft to ${to}`,
      );
      await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("fleet")]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Test Gmail ${mode} failed`;
      marketingStore.recordGmailReceipt({
        at: marketingStore.nowIso(),
        action: mode,
        ok: false,
        to,
        subject: cleanSubject,
        mode,
        status: "failed",
        reason: msg,
      });
      marketingStore.pushToast("destructive", msg);
      await marketingStore.refreshGmailConnection();
    } finally {
      setBusy(null);
    }
  };

  const handleTestGmailDraft = async (event: FormEvent) => {
    event.preventDefault();
    await runTestGmail("draft");
  };

  const handlePollGmail = async () => {
    setBusy("gmail-poll");
    try {
      const res = await marketingStore.api.pollGmailInbox({ campaignId: activeCampaignId, sinceDays: 7 });
      marketingStore.recordGmailPoll(res);
      const scanned = res.scanned ?? res.polled ?? 0;
      const ignored = Array.isArray(res.messages)
        ? res.messages.filter((m) => m.isTracked === false || m.tracked === false || m.kind === "ignored").length
        : 0;
      const replies = res.repliesCount ?? countField(res.replies);
      const stops = res.stopsCount ?? countField(res.stops);
      const bounces = res.bouncesCount ?? countField(res.bounces);
      const minors = res.minorsCount ?? countField(res.minorSignals ?? res.minors);
      marketingStore.pushToast(
        res.ok === false ? "destructive" : "ok",
        res.ok === false
          ? (res.reason ?? "Gmail poll failed")
          : `Polled Gmail: ${scanned} scanned · ${replies} replies · ${bounces} bounces · ${stops} STOPs · ${minors} minors${ignored > 0 ? ` · ${ignored} untracked ignored` : ""}`,
      );
      await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("fleet")]);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Gmail poll failed");
    } finally {
      setBusy(null);
    }
  };

  const handleTickAgent = async (agentId: string, displayName: string) => {
    setBusy(`tick-${agentId}`);
    try {
      const prompt =
        customPrompt.trim() ||
        `Review ${s.selectedCity.toUpperCase()} active funnel pressure and propose next safe growth action.`;
      const res = await marketingStore.api.tickAgent(agentId, {
        campaignId: activeCampaignId,
        prompt,
        dryRun: !liveTickMode,
      });
      const isLeakBlocked = Boolean(res.leakBlocked || (res.leakReasons && res.leakReasons.length > 0));
      const errReason = res.blockedReason ?? res.reason ?? (isLeakBlocked ? `LeakGuard blocked (${res.leakReasons?.join(", ") ?? "policy"})` : "Tick blocked");
      marketingStore.recordAgentTick(agentId, { ...res, leakBlocked: isLeakBlocked });
      marketingStore.pushToast(res.ok ? "ok" : "destructive", res.ok ? `Ticked ${displayName} (${res.model ?? res.providerUsed ?? "agent"})` : errReason);
      await Promise.all([marketingStore.loadCore(), marketingStore.loadWorkspaceData("fleet")]);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Agent tick failed");
    } finally {
      setBusy(null);
    }
  };

  const handleRegisterDevice = async (event: FormEvent) => {
    event.preventDefault();
    if (!devLabel.trim() || !devSerial.trim()) {
      marketingStore.pushToast("destructive", "Enter device label and serial/UDID.");
      return;
    }
    setBusy("add-device");
    try {
      await marketingStore.api.createDevice({
        label: devLabel.trim(),
        platform: devPlatform,
        hostMachine: devHost.trim() || "local-mac",
        serialOrUdid: devSerial.trim(),
      });
      setDeviceDialogOpen(false);
      setDevLabel("");
      setDevSerial("");
      marketingStore.pushToast("ok", `Registered device ${devLabel.trim()}`);
      await marketingStore.loadCore();
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Device registration failed");
    } finally {
      setBusy(null);
    }
  };

  const handleDeviceAction = async (device: DeviceNode, kind: "tap" | "screenshot" | "resolve_takeover") => {
    setBusy(`dev-${device.id}-${kind}`);
    try {
      if (kind === "resolve_takeover") {
        try {
          await marketingStore.api.resolveDeviceTakeover(device.id, { resolution: "completed" });
        } catch (err) {
          if (s.simState?.active && s.simEnabled) {
            await marketingStore.sendSimCommand({ type: "resolve_device_takeover", challengeId: device.id });
          } else {
            throw err;
          }
        }
        marketingStore.pushToast("ok", `Cleared takeover on ${device.label}`);
      } else {
        const action =
          device.platform === "ios"
            ? kind === "tap"
              ? { kind: "wda_tap", x: 180, y: 420 }
              : { kind: "wda_screenshot" }
            : kind === "tap"
              ? { kind: "tap", x: 540, y: 1200 }
              : { kind: "screenshot" };
        await marketingStore.api.runDeviceAction(device.id, {
          action,
          leaseHolder: "operator",
          dryRun: !deviceLiveMode,
        });
        marketingStore.pushToast("ok", `Ran ${device.platform.toUpperCase()} ${action.kind} on ${device.label}`);
      }
      await marketingStore.loadCore();
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Device action blocked");
    } finally {
      setBusy(null);
    }
  };

  const handleInjectFault = async (event: FormEvent) => {
    event.preventDefault();
    setBusy("emu-fault");
    try {
      const preset = faultPresets.find((p) => p.id === faultPreset) ?? faultPresets[0];
      if (!preset) return;
      const prob = Math.max(0.05, Math.min(1, Number(faultProb) || 1));
      const parsedHits = Number.parseInt(faultHits.trim(), 10);
      const remaining = Number.isFinite(parsedHits) && parsedHits >= 0 ? Math.min(10_000, parsedHits) : 1;
      await marketingStore.api.injectEmulatorFault({
        service: faultService,
        ...(preset.status !== undefined ? { status: preset.status } : {}),
        ...(preset.delayMs > 0 ? { delayMs: preset.delayMs } : {}),
        probability: prob,
        remaining,
      });
      marketingStore.pushToast("ok", `Injected ${preset.label} fault on ${faultService}`);
      await marketingStore.loadEmulators();
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to inject fault");
    } finally {
      setBusy(null);
    }
  };

  const handleClearFault = async (id?: string) => {
    setBusy(id ? `emu-clear-${id}` : "emu-clear-all");
    try {
      await marketingStore.api.clearEmulatorFault(id);
      marketingStore.pushToast("ok", id ? `Cleared fault ${id}` : "Cleared all emulator faults");
      await marketingStore.loadEmulators();
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to clear fault");
    } finally {
      setBusy(null);
    }
  };

  const handleResetEmulators = async () => {
    setBusy("emu-reset");
    try {
      await marketingStore.api.resetEmulators();
      marketingStore.pushToast("ok", "Reset emulator state, traffic log, and re-registered webhooks");
      await marketingStore.loadEmulators();
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to reset emulators");
    } finally {
      setBusy(null);
    }
  };

  const runInboundSim = async (key: string, label: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
      marketingStore.pushToast("ok", label);
      await Promise.all([
        marketingStore.loadEmulators(),
        marketingStore.loadCore(),
      ]);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Simulation trigger failed");
    } finally {
      setBusy(null);
    }
  };

  const emuServiceFilter = s.emulatorServiceFilter;
  const emuStatus = s.emulatorStatus;
  const emuActive = Boolean(emuStatus?.emulateActive || s.emulatorManifest?.emulateActive);
  const manifestRawServices =
    s.emulatorManifest?.manifest.entries ?? s.emulatorManifest?.manifest.services;
  const manifestServices = Array.isArray(manifestRawServices)
    ? manifestRawServices.map((item, idx) => ({
        key: item.service ?? item.name ?? `svc-${idx}`,
        ...item,
      }))
    : manifestRawServices && typeof manifestRawServices === "object"
      ? Object.entries(manifestRawServices).map(([key, item]) => ({
          key,
          ...item,
        }))
      : [];
  const trafficRows =
    s.emulatorRequests.length > 0
      ? s.emulatorRequests
      : s.datasets.mockTraffic;

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-3">
        <GmailConnectionPanel>
          <Button variant="outline" size="sm" disabled={!browserReady} loading={busy === "gmail-poll"} onClick={() => void handlePollGmail()}>
            Poll Gmail Replies
          </Button>
          <Button variant="ghost" size="sm" onClick={() => marketingStore.openLocalGmailWorkspace()}>
            Open Full Outreach Composer
          </Button>
        </GmailConnectionPanel>

        <form className="flex flex-col gap-2.5 rounded-md border border-border bg-card p-4" onSubmit={(e) => void handleTestGmailDraft(e)}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">Quick Local Gmail Self-Test (Draft or Live Send)</h3>
            {gmail?.account ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => setTestTo(gmail.account ?? "")}>
                {`Use my Gmail (${gmail.account})`}
              </Button>
            ) : null}
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              aria-label="Test email recipient"
              placeholder={gmail?.account ?? "you@gmail.com"}
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
              className="h-8 text-xs"
            />
            <Input
              aria-label="Test email subject"
              placeholder="Subject"
              value={testSubject}
              onChange={(e) => setTestSubject(e.target.value)}
              className="h-8 text-xs"
            />
          </div>
          <Textarea
            aria-label="Test email body"
            placeholder="Write a short test message — CAN-SPAM disclosure and unsubscribe footer are auto-appended."
            value={testBody}
            onChange={(e) => setTestBody(e.target.value)}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {!browserReady
                ? "Verify Local Chrome connection above to draft or send."
                : !sendReady
                  ? "Draft-only mode — enable MARKETING_GMAIL_SEND_ENABLED=1 + allowlist to unlock Send Test Email."
                  : "Auto-appended CAN-SPAM footer: AI disclosure · postal address · one-click unsubscribe + Reply STOP."}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" variant="outline" size="sm" disabled={!browserReady} loading={busy === "gmail-test-draft"}>
                Open Test Draft
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={!sendReady}
                loading={busy === "gmail-test-send"}
                onClick={() => void runTestGmail("send")}
              >
                Send Test Email
              </Button>
            </div>
          </div>
        </form>

        {s.lastGmailReceipt ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <StatusMark
                tone={s.lastGmailReceipt.ok ? "ok" : "destructive"}
                label={`${humanize(s.lastGmailReceipt.action)} · ${humanize(s.lastGmailReceipt.status ?? s.lastGmailReceipt.mode ?? "done")}`}
                showLabel
              />
              <span className="font-mono text-foreground">{s.lastGmailReceipt.to}</span>
              {s.lastGmailReceipt.externalRef || s.lastGmailReceipt.threadId ? (
                <a
                  href={`https://mail.google.com/mail/u/0/#all/${encodeURIComponent(s.lastGmailReceipt.threadId ?? (s.lastGmailReceipt.externalRef ?? "").replace(/^gmail:thread:/, ""))}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-primary underline"
                >
                  {s.lastGmailReceipt.threadId ?? s.lastGmailReceipt.externalRef}
                </a>
              ) : null}
              {s.lastGmailReceipt.reason ? (
                <span className={s.lastGmailReceipt.ok ? "text-muted-foreground" : "text-destructive"}>
                  {s.lastGmailReceipt.reason}
                </span>
              ) : null}
            </div>
            <time dateTime={s.lastGmailReceipt.at} className="text-muted-foreground">
              {new Date(s.lastGmailReceipt.at).toLocaleTimeString()}
            </time>
          </div>
        ) : null}

        {s.lastGmailPoll ? (
          <div className="text-xs tabular-nums text-muted-foreground">
            {(() => {
              const scanned = s.lastGmailPoll.scanned ?? s.lastGmailPoll.polled ?? 0;
              const ignored = Array.isArray(s.lastGmailPoll.messages)
                ? s.lastGmailPoll.messages.filter((m) => m.isTracked === false || m.tracked === false || m.kind === "ignored").length
                : 0;
              return `Last poll (${scanned} scanned): ${s.lastGmailPoll.repliesCount ?? countField(s.lastGmailPoll.replies)} replies · ${s.lastGmailPoll.bouncesCount ?? countField(s.lastGmailPoll.bounces)} bounces · ${s.lastGmailPoll.stopsCount ?? countField(s.lastGmailPoll.stops)} STOPs · ${s.lastGmailPoll.minorsCount ?? countField(s.lastGmailPoll.minorSignals ?? s.lastGmailPoll.minors)} minors${ignored > 0 ? ` · ${ignored} untracked ignored` : ""}`;
            })()}
          </div>
        ) : null}
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">5-Agent Fleet</h2>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="Custom agent tick prompt"
              placeholder={`Prompt (default: Review ${s.selectedCity.toUpperCase()} funnel pressure...)`}
              value={customPrompt}
              onChange={(e) => setCustomPrompt(e.target.value)}
              className="h-8 w-72 text-xs"
            />
            <Segments
              aria-label="Agent tick mode"
              value={liveTickMode ? "live" : "dry_run"}
              onValueChange={(v) => setLiveTickMode(v === "live")}
              options={[
                { value: "live", label: "Live LLM" },
                { value: "dry_run", label: "Dry-Run" },
              ]}
            />
          </div>
        </div>
        {agents.length === 0 ? (
          <EmptyState title="No marketing agents registered yet." />
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {agents.map((agent) => {
              const tick = s.lastAgentTick[agent.id];
              const isPausedOrLimited =
                agent.status === "paused_stop" || agent.status === "cooldown" || agent.status === "rate_limited";
              return (
                <div key={agent.id} className="flex flex-col gap-2.5 rounded-md border border-border bg-card p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-foreground">{agent.displayName}</div>
                      <div className="text-xs text-muted-foreground">{`${agent.appId} · failover ${agent.failoverProvider ?? "none"}`}</div>
                    </div>
                    <StatusMark
                      tone={isPausedOrLimited ? "warn" : agent.sessionHealthy ? "ok" : "destructive"}
                      label={humanize(agent.status)}
                      showLabel
                    />
                  </div>

                  <div className="flex flex-col gap-1 text-xs tabular-nums">
                    <div className="flex items-baseline justify-between text-muted-foreground">
                      <span>Daily turns</span>
                      <span className="font-mono text-foreground">{`${agent.turnsUsedToday}/${agent.dailyTurnCap}`}</span>
                    </div>
                    <Progress value={agent.turnsUsedToday} max={Math.max(1, agent.dailyTurnCap)} aria-label={`Turns for ${agent.displayName}`} className="h-1.5" />
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="w-28">
                      <Select
                        aria-label={`Provider for ${agent.displayName}`}
                        value={agent.provider}
                        onValueChange={(provider) => {
                          void (async () => {
                            try {
                              await marketingStore.api.switchAgentProvider(agent.id, provider);
                              marketingStore.pushToast("ok", `${agent.displayName} switched to ${provider}`);
                              await marketingStore.loadCore();
                            } catch (err) {
                              marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Provider switch failed");
                            }
                          })();
                        }}
                        className="h-8 text-xs"
                      >
                        {providers.map((p) => (
                          <SelectItem key={p} value={p}>{p}</SelectItem>
                        ))}
                      </Select>
                    </div>
                    <Button variant="primary" size="sm" loading={busy === `tick-${agent.id}`} onClick={() => void handleTickAgent(agent.id, agent.displayName)}>
                      Tick
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      loading={busy === `toggle-${agent.id}`}
                      onClick={() => {
                        void (async () => {
                          setBusy(`toggle-${agent.id}`);
                          try {
                            if (isPausedOrLimited) await marketingStore.api.resumeAgent(agent.id);
                            else await marketingStore.api.pauseAgent(agent.id);
                            marketingStore.pushToast("ok", `${agent.displayName} ${isPausedOrLimited ? "resumed" : "paused"}`);
                            await marketingStore.loadCore();
                          } catch (err) {
                            marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Agent toggle failed");
                          } finally {
                            setBusy(null);
                          }
                        })();
                      }}
                    >
                      {isPausedOrLimited ? "Resume" : "Pause"}
                    </Button>
                  </div>

                  {tick ? (
                    <div className="flex flex-col gap-1 rounded-sm border border-border bg-background p-2 text-xs">
                      <div className="flex items-center justify-between gap-2 tabular-nums">
                        <span className="font-mono text-muted-foreground">
                          {`${tick.providerUsed ?? agent.provider}${tick.model ? `/${tick.model}` : ""}${tick.cached ? " · cached" : ""}${tick.dryRun ? " · dry-run" : ""}`}
                        </span>
                        <StatusMark
                          tone={tick.leakBlocked || (tick.leakReasons && tick.leakReasons.length > 0) ? "destructive" : tick.ok ? "ok" : "warn"}
                          label={tick.leakBlocked || (tick.leakReasons && tick.leakReasons.length > 0) ? "Leak blocked" : tick.ok ? "Clean" : (tick.blockedReason ?? "Blocked")}
                          showLabel
                        />
                      </div>
                      {tick.inputTokens !== undefined || tick.outputTokens !== undefined || tick.costMicros !== undefined ? (
                        <div className="font-mono text-xs text-muted-foreground tabular-nums">
                          {`${(tick.inputTokens ?? 0) + (tick.outputTokens ?? 0)} tok · ${formatMicrosUsd(tick.costMicros ?? 0)}${tick.latencyMs !== undefined ? ` · ${tick.latencyMs}ms` : ""}`}
                        </div>
                      ) : null}
                      {tick.leakReasons && tick.leakReasons.length > 0 ? (
                        <div className="text-destructive">{tick.leakReasons.join("; ")}</div>
                      ) : null}
                      {tick.outputText ? <p className="max-h-24 overflow-y-auto whitespace-pre-wrap text-foreground">{tick.outputText}</p> : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Trajectory Inspector</h2>
          {s.datasets.trajectories.length > 0 ? (
            <div className="w-72">
              <Select
                aria-label="Select trace"
                value={s.datasets.selectedTraceId ?? s.datasets.trajectories[0]?.traceId ?? ""}
                onValueChange={(id) => void marketingStore.selectTrace(id)}
                className="h-8 text-xs"
              >
                {s.datasets.trajectories.map((trace) => (
                  <SelectItem key={trace.traceId} value={trace.traceId}>
                    {`${trace.kind} · ${trace.traceId.slice(0, 10)} (${formatMicrosUsd(trace.costMicros)})`}
                  </SelectItem>
                ))}
              </Select>
            </div>
          ) : null}
        </div>
        <TraceWaterfall spans={waterfallSpans} empty="Tick an agent or step simulation to capture trajectory spans." />
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Device Telemetry</h2>
          <div className="flex flex-wrap items-center gap-2">
            <Segments
              aria-label="Device action mode"
              value={deviceLiveMode ? "live" : "dry_run"}
              onValueChange={(v) => setDeviceLiveMode(v === "live")}
              options={[
                { value: "dry_run", label: "Dry-Run" },
                { value: "live", label: "Live" },
              ]}
            />
            <Button variant="outline" size="sm" onClick={() => setDeviceDialogOpen(true)}>
              Add Device
            </Button>
            <Button
              variant="outline"
              size="sm"
              loading={busy === "scan-dev"}
              onClick={() => {
                void (async () => {
                  setBusy("scan-dev");
                  try {
                    const res = await marketingStore.api.scanDevices();
                    marketingStore.recordDeviceDiagnostics(res.diagnostics ?? null);
                    marketingStore.pushToast("ok", `Scanned connected devices (${res.devices.length} found)`);
                    await marketingStore.loadCore();
                  } catch (err) {
                    marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Device scan failed");
                  } finally {
                    setBusy(null);
                  }
                })();
              }}
            >
              Scan Devices
            </Button>
          </div>
        </div>
        {s.lastDeviceDiagnostics ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs text-muted-foreground">
            <span>Scan diagnostics:</span>
            {Object.entries(s.lastDeviceDiagnostics).map(([k, v]) => (
              <span key={k}>{`${k}=${typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v)}`}</span>
            ))}
          </div>
        ) : null}
        {devices.length === 0 ? (
          <EmptyState title="No devices registered yet.">
            <Button variant="outline" size="sm" onClick={() => setDeviceDialogOpen(true)}>
              Add Device
            </Button>
          </EmptyState>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {devices.map((device) => (
              <div key={device.id} className="flex flex-col gap-2 rounded-md border border-border bg-card p-3 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold text-foreground">{device.label}</div>
                    <div className="text-muted-foreground">{`${device.platform.toUpperCase()} · ${device.hostMachine} · Day ${device.warmupDay}`}</div>
                  </div>
                  <StatusMark
                    tone={device.status === "needs_takeover" || device.status === "thermal_cooldown" ? "destructive" : device.status === "online" ? "ok" : "warn"}
                    label={humanize(device.status)}
                    showLabel
                  />
                </div>
                <div className="grid grid-cols-3 gap-2 tabular-nums">
                  <div className="rounded-sm bg-muted/50 p-1.5">
                    <div className="text-muted-foreground">Battery</div>
                    <div className="font-semibold text-foreground">{`${device.batteryPct}%`}</div>
                  </div>
                  <div className="rounded-sm bg-muted/50 p-1.5">
                    <div className="text-muted-foreground">Temp</div>
                    <div className="font-semibold text-foreground">{`${device.tempC}°C`}</div>
                  </div>
                  <div className="rounded-sm bg-muted/50 p-1.5">
                    <div className="text-muted-foreground">Actions</div>
                    <div className="font-semibold text-foreground">{`${device.dailyActionsUsed}/${device.dailyActionCap}`}</div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {device.platform === "android" || device.platform === "ios" ? (
                    <>
                      <Button variant="outline" size="sm" loading={busy === `dev-${device.id}-tap`} onClick={() => void handleDeviceAction(device, "tap")}>
                        {device.platform === "ios" ? "WDA Tap" : "ADB Tap"}
                      </Button>
                      <Button variant="outline" size="sm" loading={busy === `dev-${device.id}-screenshot`} onClick={() => void handleDeviceAction(device, "screenshot")}>
                        {device.platform === "ios" ? "WDA Shot" : "ADB Shot"}
                      </Button>
                    </>
                  ) : (
                    <span className="text-muted-foreground">Host controller</span>
                  )}
                  {device.status === "needs_takeover" ? (
                    <Button
                      variant="destructive"
                      size="sm"
                      loading={busy === `dev-${device.id}-resolve_takeover`}
                      onClick={() => void handleDeviceAction(device, "resolve_takeover")}
                    >
                      Resolve Takeover
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold text-foreground">Core & Paid Adapter Readiness</h2>
          <div className="overflow-x-auto rounded-md border border-border bg-card">
            <DataTable
              columns={[
                { key: "adapter", label: "Adapter" },
                { key: "provider", label: "Active Provider" },
                { key: "status", label: "Readiness" },
              ]}
              empty={paidAdapters.length === 0 ? "No adapters reported." : undefined}
            >
              {paidAdapters.map((adapter) => {
                const isEmail = adapter.id === "email";
                const usesLocalGmail = isEmail && (adapter.activeProvider === "gmail_local" || gmailEnabled);
                const isReady = usesLocalGmail ? browserReady : adapter.readiness === "ready" || adapter.readiness === "live_ready" || Boolean(adapter.live);
                const isDryRun = adapter.readiness === "dry_run" || adapter.readiness === "configured_dry_run";
                const providerDisplay = isEmail
                  ? usesLocalGmail
                    ? "gmail_local (primary; Resend optional)"
                    : adapter.activeProvider === "resend"
                      ? "resend (retired fallback)"
                      : (adapter.activeProvider ?? "gmail_local unconfigured")
                  : (adapter.activeProvider ?? "none");
                const statusLabel = isReady
                  ? "Ready"
                  : usesLocalGmail
                    ? "Connection unverified"
                  : isDryRun
                    ? "Configured (dry-run)"
                    : adapter.readiness === "missing_credentials"
                      ? "Missing credentials"
                      : humanize(adapter.readiness ?? "dry_run");
                return (
                  <TableRow key={adapter.id}>
                    <DataCell>{adapter.label ?? humanize(adapter.id)}</DataCell>
                    <DataCell muted>{providerDisplay}</DataCell>
                    <DataCell>
                      <StatusMark tone={isReady ? "ok" : isDryRun ? "warn" : "neutral"} label={statusLabel} showLabel />
                    </DataCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold text-foreground">Social & Paid Ad Adapters</h2>
          <div className="overflow-x-auto rounded-md border border-border bg-card">
            <DataTable
              columns={[
                { key: "group", label: "Kind" },
                { key: "platform", label: "Platform" },
                { key: "mode", label: "Status" },
              ]}
              empty={socialAdapters.length === 0 && adAdapters.length === 0 ? "No social or ad adapters reported." : undefined}
            >
              {socialAdapters.map((sa) => (
                <TableRow key={`social-${sa.platform}`}>
                  <DataCell muted>Social</DataCell>
                  <DataCell>{humanize(sa.platform)}</DataCell>
                  <DataCell>
                    <StatusMark
                      tone={sa.configured && !sa.mockMode ? "ok" : sa.mockMode ? "warn" : "neutral"}
                      label={sa.mockMode ? "Mock HTTP" : sa.configured ? "Live ready" : "Dry-run"}
                      showLabel
                    />
                  </DataCell>
                </TableRow>
              ))}
              {adAdapters.map((aa) => (
                <TableRow key={`ad-${aa.platform}`}>
                  <DataCell muted>Paid Ads</DataCell>
                  <DataCell>{humanize(aa.platform)}</DataCell>
                  <DataCell>
                    <StatusMark
                      tone={aa.configured && !aa.mockMode ? "ok" : aa.mockMode ? "warn" : "neutral"}
                      label={aa.mockMode ? "Mock HTTP" : aa.configured ? "Live ready" : "Dry-run"}
                      showLabel
                    />
                  </DataCell>
                </TableRow>
              ))}
            </DataTable>
          </div>
        </section>
      </div>

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">Vibestack Emulators &amp; Fault Armory</h2>
            <StatusMark
              tone={emuActive ? "ok" : "neutral"}
              label={
                emuActive
                  ? emuStatus?.embedded
                    ? "Embedded Twin Active"
                    : "Emulator Connected"
                  : "Standby (start with MARKETING_EMULATE=1)"
              }
              showLabel
            />
            {emuStatus?.mockBaseUrl ? (
              <span className="font-mono text-xs text-muted-foreground">{emuStatus.mockBaseUrl}</span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              loading={busy === "emu-refresh"}
              onClick={() => {
                setBusy("emu-refresh");
                void marketingStore
                  .loadEmulators()
                  .finally(() => setBusy(null));
              }}
            >
              Refresh Emulators
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!emuActive}
              loading={busy === "emu-reset"}
              onClick={() => void handleResetEmulators()}
            >
              Reset Twin State
            </Button>
          </div>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <form className="flex flex-col gap-2.5 rounded-md border border-border bg-card p-3" onSubmit={(e) => void handleInjectFault(e)}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">Fault Injection Armory</h3>
              {s.emulatorFaults.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!emuActive}
                  loading={busy === "emu-clear-all"}
                  onClick={() => void handleClearFault()}
                >
                  Clear All Faults
                </Button>
              ) : null}
            </div>
            <div className="grid gap-2 sm:grid-cols-4">
              <Select aria-label="Fault target service" value={faultService} onValueChange={setFaultService} className="h-8 text-xs">
                {emulatorServiceOptions.map((svc) => (
                  <SelectItem key={svc} value={svc}>{svc === "*" ? "All Services (*)" : svc}</SelectItem>
                ))}
              </Select>
              <Select aria-label="Fault preset" value={faultPreset} onValueChange={setFaultPreset} className="h-8 text-xs">
                {faultPresets.map((p) => (
                  <SelectItem key={p.id} value={p.id}>{p.label}</SelectItem>
                ))}
              </Select>
              <Input
                aria-label="Fault probability"
                placeholder="Prob (0.05-1.0)"
                value={faultProb}
                onChange={(e) => setFaultProb(e.target.value)}
                className="h-8 text-xs"
              />
              <Input
                aria-label="Fault hit count"
                placeholder="Hits (0=∞)"
                value={faultHits}
                onChange={(e) => setFaultHits(e.target.value)}
                className="h-8 text-xs"
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground tabular-nums">
                {`${s.emulatorFaults.length} active fault rule(s) · ${emuStatus?.requestCount ?? trafficRows.length} requests · ${emuStatus?.webhooks.length ?? 0} webhooks registered`}
              </span>
              <Button type="submit" variant="primary" size="sm" disabled={!emuActive} loading={busy === "emu-fault"}>
                Inject Fault
              </Button>
            </div>
            {s.emulatorFaults.length > 0 ? (
              <div className="flex flex-col gap-1.5 border-t border-border pt-2">
                {s.emulatorFaults.map((rule, idx) => {
                  const ruleKey = rule.id ?? `${rule.method ?? "*"}-${rule.path ?? rule.service ?? idx}`;
                  const targetLabel = rule.path ?? rule.service ?? "*";
                  const effectLabel =
                    rule.status !== undefined
                      ? `HTTP ${rule.status}`
                      : rule.delayMs
                        ? `${rule.delayMs}ms`
                        : (rule.fault?.status !== undefined ? `HTTP ${rule.fault.status}` : (rule.fault?.kind ?? "fault"));
                  const remLabel =
                    rule.remaining === 0
                      ? "∞"
                      : rule.remaining !== undefined
                        ? `rem=${rule.remaining}`
                        : null;
                  const probLabel = `p=${rule.probability ?? 1}`;
                  const detailLabel = remLabel ? `${remLabel}, ${probLabel}` : probLabel;
                  return (
                    <div key={ruleKey} className="flex items-center justify-between gap-2 rounded-sm bg-muted/40 px-2 py-1 text-xs">
                      <span className="font-mono text-foreground">
                        {`${targetLabel} · ${effectLabel} (${detailLabel})`}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        loading={busy === (rule.id ? `emu-clear-${rule.id}` : "emu-clear-all")}
                        onClick={() => void handleClearFault(rule.id)}
                      >
                        Clear
                      </Button>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </form>

          <div className="flex flex-col gap-2.5 rounded-md border border-border bg-card p-3">
            <h3 className="text-xs font-semibold text-foreground">Inbound Webhook &amp; Event Simulators</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              <Input
                aria-label="Simulated SMS or social sender"
                placeholder="+12125550199 or @handle"
                value={simSender}
                onChange={(e) => setSimSender(e.target.value)}
                className="h-8 text-xs"
              />
              <Input
                aria-label="Simulated inbound message text"
                placeholder="STOP, Interested, or I am 16"
                value={simText}
                onChange={(e) => setSimText(e.target.value)}
                className="h-8 text-xs"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                variant="outline"
                size="sm"
                disabled={!emuActive}
                loading={busy === "sim-twilio"}
                onClick={() =>
                  void runInboundSim("sim-twilio", "Triggered Twilio SMS webhook", () =>
                    marketingStore.api.simulateWebhook({
                      service: "twilio",
                      type: "sms.received",
                      from: simSender,
                      body: simText,
                    }),
                  )
                }
              >
                Twilio SMS
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!emuActive}
                loading={busy === "sim-blooio"}
                onClick={() =>
                  void runInboundSim("sim-blooio", "Triggered Blooio inbound webhook", () =>
                    marketingStore.api.simulateWebhook({
                      service: "blooio",
                      type: "message.received",
                      from: simSender,
                      text: simText,
                    }),
                  )
                }
              >
                Blooio Inbound
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!emuActive}
                loading={busy === "sim-social"}
                onClick={() =>
                  void runInboundSim("sim-social", "Triggered X inbound DM webhook", () =>
                    marketingStore.api.simulateSocialInbound({
                      platform: "x",
                      fromHandle: simSender.replace(/^\+/, "user_"),
                      text: simText,
                      kind: "dm",
                    }),
                  )
                }
              >
                Social DM (X)
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!emuActive}
                loading={busy === "sim-device"}
                onClick={() =>
                  void runInboundSim("sim-device", "Simulated Android CAPTCHA challenge telemetry", () =>
                    marketingStore.api.simulateDeviceTelemetry({
                      platform: "android",
                      batteryPct: 78,
                      tempC: 35.4,
                      captchaActive: true,
                    }),
                  )
                }
              >
                Device CAPTCHA
              </Button>
            </div>
            <div className="grid gap-2 border-t border-border pt-2 sm:grid-cols-3">
              <Input
                aria-label="Simulated Gmail sender"
                placeholder="sender@example.com"
                value={simGmailFrom}
                onChange={(e) => setSimGmailFrom(e.target.value)}
                className="h-8 text-xs"
              />
              <Input
                aria-label="Simulated Gmail subject"
                placeholder="Subject"
                value={simGmailSubject}
                onChange={(e) => setSimGmailSubject(e.target.value)}
                className="h-8 text-xs"
              />
              <Input
                aria-label="Simulated Gmail snippet"
                placeholder="Reply body"
                value={simGmailBody}
                onChange={(e) => setSimGmailBody(e.target.value)}
                className="h-8 text-xs"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Input
                  aria-label="Simulated DTMF digits"
                  placeholder="6-digit PIN"
                  value={simDtmfDigits}
                  onChange={(e) => setSimDtmfDigits(e.target.value)}
                  className="h-8 w-28 font-mono text-xs"
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!emuActive}
                  loading={busy === "sim-dtmf"}
                  onClick={() =>
                    void runInboundSim("sim-dtmf", `Simulated Twilio DTMF (${simDtmfDigits})`, () =>
                      marketingStore.api.simulateTwilioDtmf({ digits: simDtmfDigits }),
                    )
                  }
                >
                  Fire DTMF
                </Button>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={!emuActive}
                loading={busy === "sim-gmail"}
                onClick={() =>
                  void runInboundSim("sim-gmail", `Injected Gmail inbox message from ${simGmailFrom}`, () =>
                    marketingStore.api.simulateGmailInject({
                      from: simGmailFrom,
                      fromEmail: simGmailFrom,
                      subject: simGmailSubject,
                      snippet: simGmailBody,
                      body: simGmailBody,
                    }),
                  )
                }
              >
                Inject Gmail Row
              </Button>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                {`Manifest Coverage (${manifestServices.length} services)`}
              </h3>
            </div>
            <div className="max-h-72 overflow-y-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "service", label: "Service" },
                  { key: "tier", label: "Tier" },
                  { key: "status", label: "Status" },
                ]}
                empty={manifestServices.length === 0 ? "Emulator manifest unavailable." : undefined}
              >
                {manifestServices.slice(0, 40).map((entry) => (
                  <TableRow key={entry.key}>
                    <DataCell className="font-mono text-xs">{entry.key}</DataCell>
                    <DataCell muted>{entry.tier ?? "twin"}</DataCell>
                    <DataCell>
                      <StatusMark
                        tone={emuActive ? "ok" : "neutral"}
                        label={emuActive ? "Emulated" : (entry.status ?? "Defined")}
                        showLabel
                      />
                    </DataCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          </div>

          <div className="flex flex-col gap-2 lg:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                {`Live Twin Request Inspector (${trafficRows.length} shown)`}
              </h3>
              <div className="w-44">
                <Select
                  aria-label="Filter emulator requests by service"
                  value={emuServiceFilter}
                  onValueChange={(svc) => {
                    marketingStore.setEmulatorServiceFilter(svc);
                  }}
                  className="h-8 text-xs"
                >
                  <SelectItem value="all">All Services</SelectItem>
                  {emulatorServiceOptions
                    .filter((svc) => svc !== "*")
                    .map((svc) => (
                      <SelectItem key={svc} value={svc}>{svc}</SelectItem>
                    ))}
                </Select>
              </div>
            </div>
            <div className="max-h-72 overflow-y-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "svc", label: "Service" },
                  { key: "req", label: "Request" },
                  { key: "code", label: "Status", numeric: true },
                  { key: "ms", label: "Latency", numeric: true },
                ]}
                empty={trafficRows.length === 0 ? "Trigger an outbound action or inbound simulator to inspect twin HTTP traffic." : undefined}
              >
                {trafficRows.slice(-40).reverse().map((entry, idx) => {
                  const pathSegs = (entry.path || "").split("/").filter(Boolean);
                  const serviceName =
                    entry.service ||
                    (pathSegs[0] === "ops" && pathSegs[1]
                      ? pathSegs[1]
                      : pathSegs[0] === "wda" && pathSegs[1] === "adb"
                        ? "devices"
                        : (pathSegs[0] ?? "mock"));
                  const statusCode = typeof entry.status === "number" ? entry.status : 200;
                  return (
                    <TableRow key={entry.id ?? `${serviceName}-${entry.seq ?? idx}-${entry.path}`}>
                      <DataCell className="font-mono text-xs">{serviceName}</DataCell>
                      <DataCell className="font-mono text-xs">{`${entry.method} ${entry.path}`}</DataCell>
                      <DataCell numeric>
                        <span className={statusCode >= 400 ? "font-semibold text-destructive" : "text-ok"}>{statusCode}</span>
                      </DataCell>
                      <DataCell numeric muted>{`${entry.latencyMs ?? entry.durationMs ?? 0}ms`}</DataCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-2.5 rounded-md border border-border bg-card p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">
              {`Live External Citizens (${s.emulatorCitizensTotal || s.emulatorCitizens.length})`}
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                aria-label="Filter citizens by city"
                value={s.emulatorCitizenCityFilter}
                onValueChange={(city) => marketingStore.setEmulatorCitizenFilters({ city })}
                className="h-8 w-28 text-xs"
              >
                <SelectItem value="all">All Cities</SelectItem>
                <SelectItem value="nyc">NYC</SelectItem>
                <SelectItem value="sf">SF</SelectItem>
                <SelectItem value="la">LA</SelectItem>
                <SelectItem value="chicago">Chicago</SelectItem>
                <SelectItem value="miami">Miami</SelectItem>
              </Select>
              <Select
                aria-label="Filter citizens by archetype"
                value={s.emulatorCitizenArchetypeFilter}
                onValueChange={(archetype) => marketingStore.setEmulatorCitizenFilters({ archetype })}
                className="h-8 w-44 text-xs"
              >
                <SelectItem value="all">All Archetypes</SelectItem>
                {citizenArchetypes.map((a) => (
                  <SelectItem key={a} value={a}>{humanize(a)}</SelectItem>
                ))}
              </Select>
              <Button
                variant="primary"
                size="sm"
                disabled={!emuActive}
                loading={busy === "citizens-tick"}
                onClick={() =>
                  void runInboundSim("citizens-tick", "Ticked external citizens (+1h)", () =>
                    marketingStore.api.tickEmulatorCitizens({ advanceMs: 3_600_000 }),
                  )
                }
              >
                Tick Citizens
              </Button>
            </div>
          </div>
          <div className="max-h-72 min-w-0 overflow-x-auto overflow-y-auto rounded-md border border-border">
            <DataTable
              columns={[
                { key: "citizen", label: "Citizen" },
                { key: "city", label: "City" },
                { key: "archetype", label: "Archetype" },
                { key: "li", label: "LinkedIn" },
                { key: "email", label: "Email" },
                { key: "activity", label: "Touches / Replies", numeric: true },
                { key: "status", label: "Status" },
              ]}
              empty={s.emulatorCitizens.length === 0 ? "No external citizens available in emulator." : undefined}
            >
              {s.emulatorCitizens.slice(0, 50).map((c) => {
                const cid = c.citizenId ?? c.id ?? c.name;
                const li = c.state?.linkedinConnection ?? "none";
                const touches = c.state?.touchesReceived ?? 0;
                const replies = c.state?.repliesSent ?? 0;
                const memberId = c.state?.convertedMemberId;
                const tone = memberId
                  ? "ok"
                  : c.state?.stopped || c.state?.bounced || c.state?.spamReported
                    ? "destructive"
                    : replies > 0 || li === "1st"
                      ? "warn"
                      : "neutral";
                const statusLabel = memberId
                  ? memberId
                  : c.state?.stopped
                    ? "STOP"
                    : c.state?.bounced
                      ? "bounced"
                      : c.state?.spamReported
                        ? "spam"
                        : "active";
                return (
                  <TableRow
                    key={cid}
                    className={selectedCitizenId === cid ? "bg-accent" : "cursor-pointer"}
                    onClick={() => setSelectedCitizenId((prev) => (prev === cid ? null : cid))}
                  >
                    <DataCell className="font-medium text-xs">{c.name}</DataCell>
                    <DataCell muted className="text-xs">{c.city.toUpperCase()}</DataCell>
                    <DataCell className="font-mono text-xs">{c.archetype}</DataCell>
                    <DataCell muted className="text-xs">{li}</DataCell>
                    <DataCell className="font-mono text-xs">{c.identities?.emailStatus ?? "–"}</DataCell>
                    <DataCell numeric className="text-xs">{`${touches} / ${replies}`}</DataCell>
                    <DataCell>
                      <StatusMark tone={tone} label={statusLabel} showLabel />
                    </DataCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
          {(() => {
            const active = selectedCitizenId
              ? s.emulatorCitizens.find((c) => (c.citizenId ?? c.id ?? c.name) === selectedCitizenId)
              : s.emulatorCitizens[0];
            if (!active) return null;
            const cid = active.citizenId ?? active.id ?? active.name;
            return (
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-xs">
                <span className="truncate font-mono text-muted-foreground">
                  {`${active.name} (${cid}) · ${active.archetype}`}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {citizenQuickTriggers.map((btn) => (
                    <Button
                      key={btn.action}
                      variant="outline"
                      size="sm"
                      disabled={!emuActive}
                      loading={busy === `citizen-${cid}-${btn.action}`}
                      onClick={() =>
                        void runInboundSim(
                          `citizen-${cid}-${btn.action}`,
                          `Triggered ${btn.label} on ${active.name}`,
                          () => marketingStore.api.triggerEmulatorCitizen(cid, { action: btn.action }),
                        )
                      }
                    >
                      {btn.label}
                    </Button>
                  ))}
                </div>
              </div>
            );
          })()}
        </div>

        <FleetClockControls />
      </section>

      <Dialog open={deviceDialogOpen} onOpenChange={setDeviceDialogOpen}>
        <DialogContent>
          <DialogTitle>Register Device Node</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleRegisterDevice(e)}>
            <div className="flex flex-col gap-1">
              <Label htmlFor="dev-label" className="text-xs">Label</Label>
              <Input id="dev-label" placeholder="Pixel 9 Pro #1" value={devLabel} onChange={(e) => setDevLabel(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Platform</Label>
                <Select aria-label="Device platform" value={devPlatform} onValueChange={(v) => setDevPlatform(v as "macbook" | "android" | "ios")} className="h-8 text-xs">
                  <SelectItem value="android">Android (ADB)</SelectItem>
                  <SelectItem value="ios">iOS (WDA)</SelectItem>
                  <SelectItem value="macbook">MacBook Host</SelectItem>
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="dev-host" className="text-xs">Host Machine</Label>
                <Input id="dev-host" value={devHost} onChange={(e) => setDevHost(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="dev-serial" className="text-xs">Serial / UDID</Label>
              <Input id="dev-serial" placeholder="emulator-5586" value={devSerial} onChange={(e) => setDevSerial(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setDeviceDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "add-device"}>Register</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
