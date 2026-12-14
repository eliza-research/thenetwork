import { useState, type FormEvent } from "react";
import {
  Button,
  DataCell,
  DataTable,
  Input,
  Label,
  Select,
  SelectItem,
  StatusMark,
  TableRow,
  Textarea,
} from "@thenetwork/ui";
import { formatUsdCents, humanize } from "../format.ts";
import { marketingStore, useMarketingStore } from "../store.ts";
import type { AdPlatform, DiscoveredLeadRecordDto, WeeklyCityDropPayload } from "../types.ts";

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** Adapter readiness and budget ledger controls for Command workspace. */
export function CommandOperatorTools() {
  const s = useMarketingStore();
  const [busy, setBusy] = useState<string | null>(null);
  const [adapters, setAdapters] = useState<Array<Record<string, unknown>>>([]);
  const [liveBilling, setLiveBilling] = useState<boolean | null>(null);
  const [ledger, setLedger] = useState<Array<Record<string, unknown>>>([]);
  const [adapterId, setAdapterId] = useState("manual_ops");
  const [amountCents, setAmountCents] = useState("500");

  const campaignId = s.selectedCampaignId || s.datasets.campaigns[0]?.id || "";

  async function refreshAdapters() {
    setBusy("adapters");
    try {
      const res = await marketingStore.api.getAdapters();
      setAdapters(res?.adapters ?? []);
      setLiveBilling(res?.liveBillingEnabled ?? false);
      marketingStore.pushToast("ok", `Loaded ${res?.adapters?.length ?? 0} adapter statuses`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to load adapters");
    } finally {
      setBusy(null);
    }
  }

  async function refreshLedger() {
    setBusy("ledger-load");
    try {
      const res = await marketingStore.api.getBudgetLedger({ campaignId: campaignId || undefined, limit: 20 });
      setLedger(res?.entries ?? []);
      marketingStore.pushToast("ok", `Loaded ${res?.entries?.length ?? 0} ledger entries`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to load budget ledger");
    } finally {
      setBusy(null);
    }
  }

  async function handleRecordSpend(e: FormEvent) {
    e.preventDefault();
    if (!campaignId) {
      marketingStore.pushToast("info", "Select or seed a campaign before recording spend.");
      return;
    }
    const cents = Math.max(1, Math.round(Number(amountCents) || 0));
    setBusy("ledger-spend");
    try {
      await marketingStore.api.recordBudgetSpend({
        campaignId,
        adapterId: adapterId.trim() || "manual_ops",
        tier: 3,
        amountCents: cents,
        entryType: "reserve",
        idempotencyKey: `ui-ledger:${campaignId}:${marketingStore.nowIso()}`,
      });
      marketingStore.pushToast("ok", `Reserved ${formatUsdCents(cents)} in budget ledger`);
      await refreshLedger();
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Budget spend authorization refused");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      aria-label="Adapters & Budget Ledger"
      data-operator-panel="command-tools"
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">Adapters & Budget Ledger</h2>
          {liveBilling !== null ? (
            <StatusMark tone={liveBilling ? "warn" : "neutral"} label={liveBilling ? "Live billing" : "Dry-run"} showLabel />
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" loading={busy === "adapters"} onClick={() => void refreshAdapters()}>
            Check Adapters
          </Button>
          <Button variant="outline" size="sm" loading={busy === "ledger-load"} onClick={() => void refreshLedger()}>
            Load Budget Ledger
          </Button>
        </div>
      </div>

      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-2">
          <h3 className="text-xs font-semibold text-foreground">{`Paid Adapters (${adapters.length})`}</h3>
          <div className="max-h-48 overflow-auto rounded-md border border-border">
            <DataTable
              columns={[
                { key: "id", label: "Adapter" },
                { key: "mode", label: "Readiness" },
              ]}
              empty={adapters.length === 0 ? "Click Check Adapters to query /api/adapters." : undefined}
            >
              {adapters.map((a, idx) => (
                <TableRow key={asStr(a.id, `adp-${idx}`)}>
                  <DataCell className="font-mono text-xs">{asStr(a.id || a.name, "adapter")}</DataCell>
                  <DataCell>
                    <StatusMark
                      tone={asStr(a.readiness) === "ready" ? "ok" : asStr(a.readiness) === "blocked" ? "destructive" : "neutral"}
                      label={humanize(asStr(a.readiness || a.mode, "dry_run"))}
                      showLabel
                    />
                  </DataCell>
                </TableRow>
              ))}
            </DataTable>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-2">
          <h3 className="text-xs font-semibold text-foreground">{`Budget Ledger (${ledger.length})`}</h3>
          <form className="flex min-w-0 flex-wrap items-end gap-2" onSubmit={(e) => void handleRecordSpend(e)}>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Label htmlFor="op-ledger-adapter" className="text-xs">Adapter</Label>
              <Input id="op-ledger-adapter" value={adapterId} onChange={(e) => setAdapterId(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
            </div>
            <div className="flex w-24 shrink-0 flex-col gap-1">
              <Label htmlFor="op-ledger-cents" className="text-xs">Cents</Label>
              <Input id="op-ledger-cents" type="number" min="1" value={amountCents} onChange={(e) => setAmountCents(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
            </div>
            <Button type="submit" variant="outline" size="sm" loading={busy === "ledger-spend"}>
              Reserve Spend
            </Button>
          </form>
          <div className="max-h-40 overflow-auto rounded-md border border-border">
            <DataTable
              columns={[
                { key: "type", label: "Entry" },
                { key: "adapter", label: "Adapter" },
                { key: "amount", label: "Amount", numeric: true },
              ]}
              empty={ledger.length === 0 ? "Click Load Budget Ledger to query /api/budget-ledger." : undefined}
            >
              {ledger.slice(0, 15).map((entry, idx) => (
                <TableRow key={asStr(entry.id, `led-${idx}`)}>
                  <DataCell>{humanize(asStr(entry.entryType, "entry"))}</DataCell>
                  <DataCell className="font-mono text-xs">{asStr(entry.adapterId, "–")}</DataCell>
                  <DataCell numeric>{formatUsdCents(asNum(entry.amountCents))}</DataCell>
                </TableRow>
              ))}
            </DataTable>
          </div>
        </div>
      </div>
    </section>
  );
}

/** Apollo, VIP Pipeline, Playbooks, Video Pacing, and Direct Ad Launch controls for OutreachPipelines. */
export function OutreachOperatorTools() {
  const s = useMarketingStore();
  const [busy, setBusy] = useState<string | null>(null);
  const [apolloQuery, setApolloQuery] = useState("community organizer");
  const [apolloEmail, setApolloEmail] = useState("");
  const [apolloSummary, setApolloSummary] = useState<string | null>(null);

  const [pbPlatform, setPbPlatform] = useState("reddit");
  const [pbContact, setPbContact] = useState("@local_host");
  const [pbText, setPbText] = useState("Saw your Brooklyn running group recap and thought you might enjoy our weekly meetup.");
  const [pbResult, setPbResult] = useState<string | null>(null);

  const [pacingText, setPacingText] = useState<string | null>(null);

  const [adPlatform, setAdPlatform] = useState<AdPlatform>("meta");
  const [adName, setAdName] = useState("NYC Friends Launch");
  const [adCopy, setAdCopy] = useState("Meet small public activity groups in New York City.");
  const [adBudgetCents, setAdBudgetCents] = useState("2500");

  const [dogfoodRole, setDogfoodRole] = useState<"venue_scout" | "event_host" | "flyer_captain" | "video_shooter">("venue_scout");
  const [dogfoodExchangeKind, setDogfoodExchangeKind] = useState<"cohost_dinner" | "venue_scouting" | "table_setup">("cohost_dinner");
  const [neighborhood, setNeighborhood] = useState("");
  const [peonOwner, setPeonOwner] = useState("");
  const [exchangeMember, setExchangeMember] = useState("");
  const [dogfoodEventTitle, setDogfoodEventTitle] = useState("Neighborhood Launch Mixer");
  const [dogfoodSummary, setDogfoodSummary] = useState<string | null>(null);

  const [leads, setLeads] = useState<DiscoveredLeadRecordDto[]>([]);
  const [weeklyDrop, setWeeklyDrop] = useState<WeeklyCityDropPayload["digest"] | null>(null);

  const [viralAppId, setViralAppId] = useState<"slop" | "friends">("friends");
  const [ambassadorLabel, setAmbassadorLabel] = useState("Campus Ambassador");
  const [viralSummary, setViralSummary] = useState<string | null>(null);

  const city = s.selectedCity && s.selectedCity !== "all" ? s.selectedCity : "nyc";
  const campaignId = s.selectedCampaignId || s.datasets.campaigns[0]?.id || undefined;

  async function runApolloCredits() {
    setBusy("apollo-credits");
    try {
      const res = await marketingStore.api.apolloCredits();
      const usage = asRecord(res?.usage);
      setApolloSummary(
        `Credits: spent ${asNum(usage?.creditsSpent)} · remaining ${asNum(usage?.remainingCredits)} · mode ${asStr(usage?.mode, "dry_run")}`,
      );
      marketingStore.pushToast("ok", "Checked Apollo credits");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to check Apollo credits");
    } finally {
      setBusy(null);
    }
  }

  async function runApolloSearch() {
    setBusy("apollo-search");
    try {
      const res = await marketingStore.api.apolloSearch({ city, query: apolloQuery.trim(), limit: 5, dryRun: true });
      const candidates = Array.isArray(res.candidates) ? res.candidates.length : 0;
      setApolloSummary(`Apollo search (${city}): ${candidates} candidate(s)`);
      marketingStore.pushToast("ok", `Apollo search returned ${candidates} candidates`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Apollo search failed");
    } finally {
      setBusy(null);
    }
  }

  async function runApolloEnrich() {
    setBusy("apollo-enrich");
    try {
      const res = await marketingStore.api.apolloEnrich({
        city,
        ...(apolloEmail.trim() ? { email: apolloEmail.trim() } : { name: apolloQuery.trim() || "Alex Rivera" }),
        dryRun: true,
      });
      setApolloSummary(`Enrich: ${res.ok ? "ok" : asStr(res.blockedReason, "blocked")} · cacheHit=${String(Boolean(res.cacheHit))}`);
      marketingStore.pushToast("ok", "Apollo enrichment completed");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Apollo enrich failed");
    } finally {
      setBusy(null);
    }
  }

  async function runVipPipeline() {
    setBusy("vip-pipeline");
    try {
      const res = await marketingStore.api.runVipPipeline({ campaignId, city, limit: 5, dryRun: true });
      const count = asNum(res.persistedCount);
      setApolloSummary(`VIP pipeline: persisted ${count} prospect(s)`);
      marketingStore.pushToast("ok", `VIP pipeline persisted ${count} prospect(s)`);
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "VIP pipeline failed");
    } finally {
      setBusy(null);
    }
  }

  async function runPlaybookLint() {
    setBusy("pb-lint");
    try {
      const res = await marketingStore.api.playbooksLint({
        platform: pbPlatform,
        text: pbText,
        isFirstTouch: true,
        hasRecipientSpecificReference: true,
      });
      const risk = asRecord(res.risk);
      setPbResult(`Lint ${res.ok ? "PASS" : "BLOCKED"} (score ${asNum(risk?.score)})`);
      marketingStore.pushToast(res.ok ? "ok" : "info", `Playbook lint: ${res.ok ? "pass" : "blocked"}`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Playbook lint failed");
    } finally {
      setBusy(null);
    }
  }

  async function runPlaybookDispatch() {
    setBusy("pb-dispatch");
    try {
      const res = await marketingStore.api.playbooksDispatch({
        platform: pbPlatform,
        city,
        contactIdentifier: pbContact.trim() || "@local_host",
        text: pbText,
        campaignId,
      });
      setPbResult(`Dispatch: ${asStr(res.mode || res.status, res.ok ? "dispatched" : "blocked")}`);
      marketingStore.pushToast("ok", "Playbook dispatch evaluated");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Playbook dispatch failed");
    } finally {
      setBusy(null);
    }
  }

  async function runPlaybookInteract() {
    setBusy("pb-interact");
    try {
      const res = await marketingStore.api.playbooksInteract({
        platform: pbPlatform,
        contactIdentifier: pbContact.trim() || "@local_host",
        interactionKind: "reply",
        direction: "outbound",
        text: pbText,
        campaignId,
      });
      setPbResult(`Interaction recorded (${asStr(asRecord(res.interaction)?.outcome, "logged")})`);
      marketingStore.pushToast("ok", "Platform interaction recorded");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Record interaction failed");
    } finally {
      setBusy(null);
    }
  }

  async function runVideosPacing() {
    setBusy("video-pacing");
    try {
      const res = await marketingStore.api.getVideosPacing(campaignId);
      const pacing = asRecord(res?.pacing);
      setPacingText(
        pacing
          ? `Published ${asNum(pacing.publishedThisWeek)} / target ${asNum(pacing.weeklyTarget)} · queued ${asNum(pacing.queuedCount)}`
          : "No pacing data yet.",
      );
      marketingStore.pushToast("ok", "Loaded weekly video pacing");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to load video pacing");
    } finally {
      setBusy(null);
    }
  }

  async function runLaunchAd(e: FormEvent) {
    e.preventDefault();
    setBusy("ads-launch");
    try {
      const res = await marketingStore.api.launchAdCampaign({
        campaignId,
        platform: adPlatform,
        city,
        campaignName: adName.trim() || "Launch Campaign",
        objective: "signups",
        dailyBudgetCents: Math.max(100, Math.round(Number(adBudgetCents) || 2500)),
        destinationUrl: "https://friends.help",
        adCopy: adCopy.trim() || "Meet local public groups.",
        tier: 3,
      });
      marketingStore.pushToast("ok", `Ad launch executed (${asStr(asRecord(res.receipt)?.mode, "dry_run")})`);
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Ad launch failed");
    } finally {
      setBusy(null);
    }
  }

  async function runDogfoodPeon() {
    setBusy("dogfood-peon");
    setDogfoodSummary(null);
    try {
      const res = await marketingStore.api.postDogfoodPeonRole({
        city,
        role: dogfoodRole,
        ownerId: peonOwner.trim() || undefined,
        neighborhood: neighborhood.trim(),
      });
      const w2Flag = asRecord(res.plan)?.requiresW2Agency ? " · W-2 agency required" : "";
      const summary = res.ok ? `Posted Peon ${humanize(dogfoodRole)} in ${neighborhood.trim()}${w2Flag}` : "Peon role not posted. Check the Network service connection.";
      setDogfoodSummary(summary);
      marketingStore.pushToast(res.ok === false ? "info" : "ok", summary);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Peon dogfood failed");
    } finally {
      setBusy(null);
    }
  }

  async function runDogfoodExchange() {
    setBusy("dogfood-exchange");
    setDogfoodSummary(null);
    try {
      const res = await marketingStore.api.postDogfoodExchangeTask({
        city,
        kind: dogfoodExchangeKind,
        memberId: exchangeMember.trim() || undefined,
        neighborhood: neighborhood.trim(),
      });
      const summary = res.ok ? `Posted Exchange ${humanize(dogfoodExchangeKind)} in ${neighborhood.trim()}` : "Exchange task not posted. Check the Network service connection.";
      setDogfoodSummary(summary);
      marketingStore.pushToast(res.ok ? "ok" : "info", summary);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Exchange dogfood failed");
    } finally {
      setBusy(null);
    }
  }

  async function runDogfoodEvent() {
    setBusy("dogfood-event");
    try {
      const res = await marketingStore.api.postDogfoodLaunchEvent({
        campaignId,
        city,
        title: dogfoodEventTitle.trim() || "Neighborhood Launch Mixer",
        description: "Adult public city launch gathering.",
        startIso: marketingStore.nowIso(),
      });
      const rec = asRecord(res.result) ?? res;
      const summary = `Launch event: ${asStr(rec.status, res.ok ? "posted" : "blocked")}`;
      setDogfoodSummary(summary);
      marketingStore.pushToast("ok", summary);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Launch event dogfood failed");
    } finally {
      setBusy(null);
    }
  }

  async function loadDiscoveredLeads() {
    setBusy("discovery-leads");
    try {
      const res = await marketingStore.api.getDiscoveredLeads(city, 12);
      const next = res?.leads ?? [];
      setLeads(next);
      marketingStore.pushToast("ok", `Loaded ${next.length} discovered lead(s) for ${city.toUpperCase()}`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to load discovered leads");
    } finally {
      setBusy(null);
    }
  }

  async function loadWeeklyDrop() {
    setBusy("weekly-drop");
    try {
      const res = await marketingStore.api.getWeeklyCityDrop(city);
      setWeeklyDrop(res?.digest ?? null);
      marketingStore.pushToast("ok", res?.digest ? `Loaded weekly drop (${res.digest.items.length} pockets)` : "No k≥5 weekly drop yet");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to load weekly city drop");
    } finally {
      setBusy(null);
    }
  }

  async function runBringAFriendQr() {
    if (!campaignId) {
      marketingStore.pushToast("info", "Select a campaign first");
      return;
    }
    setBusy("baf-qr");
    try {
      const res = await marketingStore.api.createBringAFriendQrBatch({
        campaignId,
        city,
        appId: viralAppId,
      });
      const batch = asRecord(res.batch);
      const code = asStr(batch?.batchCode ?? res.batchCode, "created");
      const url = asStr(batch?.destinationUrl ?? res.shortUrlPreview, "");
      setViralSummary(`Bring-a-Friend QR: ${code}${url ? ` · ${url}` : ""}`);
      marketingStore.pushToast("ok", `Created Bring-a-Friend QR batch (${code})`);
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to create Bring-a-Friend QR");
    } finally {
      setBusy(null);
    }
  }

  async function runAmbassadorPacket() {
    if (!campaignId) {
      marketingStore.pushToast("info", "Select a campaign first");
      return;
    }
    setBusy("ambassador-packet");
    try {
      const res = await marketingStore.api.createAmbassadorPacket({
        campaignId,
        city,
        appId: viralAppId,
        ambassadorLabel: ambassadorLabel.trim() || "City Ambassador",
      });
      const packet = asRecord(res.packet);
      const code = asStr(packet?.batchCode ?? res.batchCode, "ready");
      const link = asStr(packet?.shortUrlPreview ?? packet?.destinationUrl ?? res.shortUrlPreview, "");
      setViralSummary(`Ambassador packet (${code})${link ? ` · ${link}` : ""}`);
      marketingStore.pushToast("ok", `Generated ambassador packet (${code})`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to create ambassador packet");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      aria-label="Outreach Operator Tools"
      data-operator-panel="outreach-tools"
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">Apollo, Playbooks, Pacing & Direct Ad Launch</h2>
        <Button variant="outline" size="sm" loading={busy === "video-pacing"} onClick={() => void runVideosPacing()}>
          Check Video Pacing
        </Button>
      </div>
      {pacingText ? <p className="text-xs text-muted-foreground">{pacingText}</p> : null}

      <div className="grid min-w-0 gap-3 lg:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5">
          <h3 className="text-xs font-semibold text-foreground">Apollo & VIP Pipeline</h3>
          <Input aria-label="Apollo search query" value={apolloQuery} onChange={(e) => setApolloQuery(e.target.value)} className="h-8 w-full min-w-0 text-xs" placeholder="Search query or person name" />
          <Input aria-label="Apollo enrich email" value={apolloEmail} onChange={(e) => setApolloEmail(e.target.value)} className="h-8 w-full min-w-0 text-xs" placeholder="Optional email to enrich" />
          <div className="flex flex-wrap gap-1.5">
            <Button variant="outline" size="sm" loading={busy === "apollo-credits"} onClick={() => void runApolloCredits()}>Credits</Button>
            <Button variant="outline" size="sm" loading={busy === "apollo-search"} onClick={() => void runApolloSearch()}>Search</Button>
            <Button variant="outline" size="sm" loading={busy === "apollo-enrich"} onClick={() => void runApolloEnrich()}>Enrich</Button>
            <Button variant="primary" size="sm" loading={busy === "vip-pipeline"} onClick={() => void runVipPipeline()}>Run VIP Pipeline</Button>
          </div>
          {apolloSummary ? <p className="text-xs text-muted-foreground">{apolloSummary}</p> : null}
        </div>

        <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5">
          <h3 className="text-xs font-semibold text-foreground">Playbooks Lint, Dispatch & Interact</h3>
          <div className="grid min-w-0 grid-cols-2 gap-1.5">
            <Select aria-label="Playbook platform" value={pbPlatform} onValueChange={setPbPlatform} className="h-8 w-full min-w-0 text-xs">
              {["reddit", "x", "instagram", "tiktok", "linkedin", "discord"].map((pl) => (
                <SelectItem key={pl} value={pl}>{humanize(pl)}</SelectItem>
              ))}
            </Select>
            <Input aria-label="Playbook recipient" value={pbContact} onChange={(e) => setPbContact(e.target.value)} className="h-8 w-full min-w-0 text-xs" placeholder="@handle" />
          </div>
          <Textarea aria-label="Playbook message text" value={pbText} onChange={(e) => setPbText(e.target.value)} className="min-h-14 w-full min-w-0 text-xs" />
          <div className="flex flex-wrap gap-1.5">
            <Button variant="outline" size="sm" loading={busy === "pb-lint"} onClick={() => void runPlaybookLint()}>Lint</Button>
            <Button variant="outline" size="sm" loading={busy === "pb-dispatch"} onClick={() => void runPlaybookDispatch()}>Dispatch</Button>
            <Button variant="outline" size="sm" loading={busy === "pb-interact"} onClick={() => void runPlaybookInteract()}>Log Interact</Button>
          </div>
          {pbResult ? <p className="text-xs text-muted-foreground">{pbResult}</p> : null}
        </div>

        <form className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5" onSubmit={(e) => void runLaunchAd(e)}>
          <h3 className="text-xs font-semibold text-foreground">Direct Paid Ad Launch</h3>
          <div className="grid min-w-0 grid-cols-2 gap-1.5">
            <Select aria-label="Direct ad platform" value={adPlatform} onValueChange={(v) => setAdPlatform(v as AdPlatform)} className="h-8 w-full min-w-0 text-xs">
              {(["meta", "google", "tiktok", "reddit", "x"] as const).map((pl) => (
                <SelectItem key={pl} value={pl}>{humanize(`${pl}_ads`)}</SelectItem>
              ))}
            </Select>
            <Input aria-label="Direct ad daily budget cents" type="number" min="100" value={adBudgetCents} onChange={(e) => setAdBudgetCents(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
          </div>
          <Input aria-label="Direct ad campaign name" value={adName} onChange={(e) => setAdName(e.target.value)} className="h-8 w-full min-w-0 text-xs" placeholder="Campaign name" />
          <Input aria-label="Direct ad copy" value={adCopy} onChange={(e) => setAdCopy(e.target.value)} className="h-8 w-full min-w-0 text-xs" placeholder="Ad copy" />
          <Button type="submit" variant="outline" size="sm" loading={busy === "ads-launch"}>Launch Ad</Button>
        </form>
      </div>

      <div className="grid min-w-0 gap-3 lg:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5">
          <h3 className="text-xs font-semibold text-foreground">Self-Dogfooding (Peon, Exchange & Launch Event)</h3>
          <Label htmlFor="ops-neighborhood">Task neighborhood in {city.toUpperCase()}</Label>
          <Input id="ops-neighborhood" aria-label="Task neighborhood" required value={neighborhood} onChange={e => setNeighborhood(e.target.value)}
            className="h-8 w-full min-w-0 text-xs" />
          <p className="text-xs text-muted-foreground">Leave an ID blank to use the configured account for that app.</p>
          <div className="grid min-w-0 grid-cols-2 gap-1.5">
            <Input aria-label="Peon owner ID" placeholder="Peon owner ID" value={peonOwner} onChange={e => setPeonOwner(e.target.value)}
              className="h-8 w-full min-w-0 text-xs" />
            <Input aria-label="Exchange member ID" placeholder="Exchange member ID" value={exchangeMember} onChange={e => setExchangeMember(e.target.value)}
              className="h-8 w-full min-w-0 text-xs" />
          </div>
          <div className="grid min-w-0 grid-cols-2 gap-1.5">
            <Select
              aria-label="Dogfood Peon role"
              value={dogfoodRole}
              onValueChange={(v) => setDogfoodRole(v as typeof dogfoodRole)}
              className="h-8 w-full min-w-0 text-xs"
            >
              {(["venue_scout", "event_host", "flyer_captain", "video_shooter"] as const).map((r) => (
                <SelectItem key={r} value={r}>{humanize(r)}</SelectItem>
              ))}
            </Select>
            <Select
              aria-label="Dogfood Exchange kind"
              value={dogfoodExchangeKind}
              onValueChange={(v) => setDogfoodExchangeKind(v as typeof dogfoodExchangeKind)}
              className="h-8 w-full min-w-0 text-xs"
            >
              {(["cohost_dinner", "venue_scouting", "table_setup"] as const).map((k) => (
                <SelectItem key={k} value={k}>{humanize(k)}</SelectItem>
              ))}
            </Select>
          </div>
          <Input
            aria-label="Dogfood launch event title"
            value={dogfoodEventTitle}
            onChange={(e) => setDogfoodEventTitle(e.target.value)}
            className="h-8 w-full min-w-0 text-xs"
            placeholder="Launch event title"
          />
          <div className="flex flex-wrap gap-1.5">
            <Button variant="outline" size="sm" disabled={!neighborhood.trim() || !!busy} loading={busy === "dogfood-peon"} onClick={() => void runDogfoodPeon()}>Post Peon Role</Button>
            <Button variant="outline" size="sm" disabled={!neighborhood.trim() || !!busy} loading={busy === "dogfood-exchange"} onClick={() => void runDogfoodExchange()}>Post Exchange</Button>
            <Button variant="outline" size="sm" loading={busy === "dogfood-event"} onClick={() => void runDogfoodEvent()}>Post Event</Button>
          </div>
          {dogfoodSummary ? <p role="status" className="text-xs text-muted-foreground">{dogfoodSummary}</p> : null}
        </div>

        <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5">
          <h3 className="text-xs font-semibold text-foreground">Intent Leads & Weekly City Drop (k ≥ 5)</h3>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="outline" size="sm" loading={busy === "discovery-leads"} onClick={() => void loadDiscoveredLeads()}>Load Intent Leads</Button>
            <Button variant="outline" size="sm" loading={busy === "weekly-drop"} onClick={() => void loadWeeklyDrop()}>Weekly City Drop</Button>
          </div>
          {leads.length > 0 ? (
            <ul className="flex max-h-28 flex-col gap-1 overflow-y-auto text-xs">
              {leads.slice(0, 6).map((lead) => {
                const sig = lead.payload?.intentSignal;
                return (
                  <li key={lead.dedupeKey} className="flex min-w-0 flex-wrap items-center justify-between gap-1 rounded border border-border bg-card px-2 py-1">
                    <span className="truncate font-medium text-foreground">{lead.title}</span>
                    {sig?.kind ? <StatusMark tone="primary" label={humanize(sig.kind)} showLabel /> : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {weeklyDrop ? (
            <p className="line-clamp-4 whitespace-pre-line rounded border border-border bg-card p-2 text-xs text-muted-foreground">
              {weeklyDrop.digestText}
            </p>
          ) : null}
        </div>

        <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5">
          <h3 className="text-xs font-semibold text-foreground">Bring-a-Friend QR & Ambassador Kit</h3>
          <div className="grid min-w-0 grid-cols-2 gap-1.5">
            <Select
              aria-label="Viral kit app"
              value={viralAppId}
              onValueChange={(v) => setViralAppId(v as "slop" | "friends")}
              className="h-8 w-full min-w-0 text-xs"
            >
              <SelectItem value="friends">friends.help</SelectItem>
              <SelectItem value="slop">slop.date</SelectItem>
            </Select>
            <Input
              aria-label="Ambassador label"
              value={ambassadorLabel}
              onChange={(e) => setAmbassadorLabel(e.target.value)}
              className="h-8 w-full min-w-0 text-xs"
              placeholder="Ambassador label"
            />
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="outline" size="sm" loading={busy === "baf-qr"} onClick={() => void runBringAFriendQr()}>Bring-a-Friend QR</Button>
            <Button variant="outline" size="sm" loading={busy === "ambassador-packet"} onClick={() => void runAmbassadorPacket()}>Ambassador Packet</Button>
          </div>
          {viralSummary ? <p className="break-all text-xs text-muted-foreground">{viralSummary}</p> : null}
        </div>
      </div>
    </section>
  );
}

/** Luma Event Bridge and Print Flier order controls for FieldTrust workspace. */
export function FieldOperatorTools() {
  const s = useMarketingStore();
  const [busy, setBusy] = useState<string | null>(null);
  const [eventTitle, setEventTitle] = useState("Neighborhood Coffee Walk");
  const [eventDesc, setEventDesc] = useState("Small public weekend walk for local friends.");
  const [eventStartIso, setEventStartIso] = useState("2026-12-12T15:00:00.000Z");

  const [flierQty, setFlierQty] = useState("250");
  const [flierSpec, setFlierSpec] = useState("A6 matte fliers");
  const [shipName, setShipName] = useState("Field Lead");
  const [shipAddr, setShipAddr] = useState("100 Bedford Ave");
  const [shipCity, setShipCity] = useState("Brooklyn");
  const [shipState, setShipState] = useState("NY");
  const [shipZip, setShipZip] = useState("11249");

  const city = s.selectedCity && s.selectedCity !== "all" ? s.selectedCity : "nyc";
  const campaignId = s.selectedCampaignId || s.datasets.campaigns[0]?.id || undefined;

  async function handleCreateLuma(e: FormEvent) {
    e.preventDefault();
    setBusy("luma");
    try {
      const res = await marketingStore.api.createLumaEvent({
        campaignId,
        title: eventTitle.trim() || "Local Meetup",
        description: eventDesc.trim() || "Public local meetup.",
        city,
        startIso: eventStartIso.trim() || marketingStore.nowIso(),
      });
      marketingStore.pushToast("ok", `Luma event ${asStr(asRecord(res.receipt)?.mode, "created")}`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to create Luma event");
    } finally {
      setBusy(null);
    }
  }

  async function handlePrintFliers(e: FormEvent) {
    e.preventDefault();
    setBusy("fliers");
    try {
      const res = await marketingStore.api.printFliers({
        campaignId,
        quantity: Math.max(25, Math.round(Number(flierQty) || 250)),
        productSpec: flierSpec.trim() || "A6 fliers",
        shipToName: shipName.trim() || "Field Lead",
        shipToAddress: shipAddr.trim() || "100 Bedford Ave",
        shipToCity: shipCity.trim() || "Brooklyn",
        shipToState: shipState.trim() || "NY",
        shipToPostalCode: shipZip.trim() || "11249",
      });
      marketingStore.pushToast("ok", `Print order ${asStr(asRecord(res.receipt)?.mode, "queued")}`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to submit print fliers order");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      aria-label="Luma Events & Print Fliers"
      data-operator-panel="field-tools"
      className="grid min-w-0 gap-3 rounded-lg border border-border bg-card p-3 lg:grid-cols-2"
    >
      <form className="flex min-w-0 flex-col gap-2" onSubmit={(e) => void handleCreateLuma(e)}>
        <h2 className="text-sm font-semibold text-foreground">Luma Event Bridge</h2>
        <Input aria-label="Luma event title" value={eventTitle} onChange={(e) => setEventTitle(e.target.value)} className="h-8 w-full min-w-0 text-xs" placeholder="Event title" />
        <Input aria-label="Luma event start ISO" value={eventStartIso} onChange={(e) => setEventStartIso(e.target.value)} className="h-8 w-full min-w-0 font-mono text-xs" placeholder="YYYY-MM-DDTHH:mm:ss.000Z" />
        <Textarea aria-label="Luma event description" value={eventDesc} onChange={(e) => setEventDesc(e.target.value)} className="min-h-14 w-full min-w-0 text-xs" />
        <Button type="submit" variant="outline" size="sm" className="self-start" loading={busy === "luma"}>
          Create Luma Event
        </Button>
      </form>

      <form className="flex min-w-0 flex-col gap-2" onSubmit={(e) => void handlePrintFliers(e)}>
        <h2 className="text-sm font-semibold text-foreground">Print Fliers & QR Kit</h2>
        <div className="grid min-w-0 grid-cols-2 gap-1.5">
          <Input aria-label="Flier quantity" type="number" min="25" value={flierQty} onChange={(e) => setFlierQty(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
          <Input aria-label="Flier spec" value={flierSpec} onChange={(e) => setFlierSpec(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-1.5">
          <Input aria-label="Recipient name" value={shipName} onChange={(e) => setShipName(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
          <Input aria-label="Street address" value={shipAddr} onChange={(e) => setShipAddr(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
        </div>
        <div className="grid min-w-0 grid-cols-3 gap-1.5">
          <Input aria-label="Ship city" value={shipCity} onChange={(e) => setShipCity(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
          <Input aria-label="Ship state" value={shipState} onChange={(e) => setShipState(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
          <Input aria-label="Ship postal code" value={shipZip} onChange={(e) => setShipZip(e.target.value)} className="h-8 w-full min-w-0 text-xs" />
        </div>
        <Button type="submit" variant="outline" size="sm" className="self-start" loading={busy === "fliers"}>
          Order Print Fliers
        </Button>
      </form>
    </section>
  );
}

/** Emulator SimClock advance/reset controls for FleetOps workspace. */
export function FleetClockControls() {
  const [busy, setBusy] = useState<string | null>(null);
  const [lastClock, setLastClock] = useState<string | null>(null);

  async function stepClock(label: string, payload: { advanceMs?: number; reset?: boolean }) {
    setBusy(label);
    try {
      const res = await marketingStore.api.simulateClock(payload);
      const iso = asStr(res.nowIso || res.clockIso, marketingStore.nowIso());
      setLastClock(iso);
      marketingStore.pushToast("ok", `Emulator clock ${label}: ${iso}`);
      await marketingStore.loadEmulators();
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to update emulator clock");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      data-operator-panel="fleet-clock"
      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2"
    >
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-foreground">Emulator SimClock</span>
        <span className="font-mono text-muted-foreground">{lastClock ?? marketingStore.nowIso()}</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Button variant="outline" size="sm" loading={busy === "+1h"} onClick={() => void stepClock("+1h", { advanceMs: 3_600_000 })}>
          +1h
        </Button>
        <Button variant="outline" size="sm" loading={busy === "+6h"} onClick={() => void stepClock("+6h", { advanceMs: 6 * 3_600_000 })}>
          +6h
        </Button>
        <Button variant="outline" size="sm" loading={busy === "+24h"} onClick={() => void stepClock("+24h", { advanceMs: 24 * 3_600_000 })}>
          +24h
        </Button>
        <Button variant="outline" size="sm" loading={busy === "reset"} onClick={() => void stepClock("reset", { reset: true })}>
          Reset Clock
        </Button>
      </div>
    </div>
  );
}
