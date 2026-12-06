import { useCallback, useEffect, useState } from "react";
import {
  Alert, Button, Card, CardTitle, Checkbox, DataCell, DataTable, EmptyState, FactLine, Input, Kpi, KpiGrid, Label, MeterBars, Select, SelectItem, Spinner, StatusMark, TableRow,
  type DataColumn, type MeterRow,
} from "@thenetwork/ui";
import { store, useStore, type CorporationOverview } from "./store.ts";
import { humanize, num } from "./ui.tsx";

const usdCents = (cents: number): string => {
  const dollars = cents / 100;
  return dollars.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: Math.abs(dollars) >= 1000 ? 0 : 2 });
};

const bpsPct = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

const mapToRows = (counts: Record<string, number>, tone: MeterRow["tone"] = "primary"): MeterRow[] =>
  Object.entries(counts)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => ({ key: k, label: humanize(k.replace(/([a-z])([A-Z])/g, "$1_$2")), value: v, tone }));

const FLYWHEEL_KEY_COLUMNS: DataColumn[] = [
  { key: "member", label: "Adult member" },
  { key: "keyId", label: "Key ID" },
  { key: "records", label: "Records", numeric: true },
  { key: "status", label: "Erasure status" },
  { key: "action", label: "Action" },
];

const VOTE_COLUMNS: DataColumn[] = [
  { key: "proposal", label: "Proposal" },
  { key: "voter", label: "Adult voter" },
  { key: "choice", label: "Ballot" },
  { key: "bps", label: "Weight", numeric: true },
  { key: "tenure", label: "Tenure", numeric: true },
];

export function CorporationWorkspace({ onClose }: { onClose?: () => void }) {
  const s = useStore();
  const [overview, setOverview] = useState<CorporationOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // F71 Self-Evolution Tier-2 sign-off per-proposal reason state
  const [signoffReasons, setSignoffReasons] = useState<Record<string, string>>({});
  const [signoffFeedback, setSignoffFeedback] = useState<{ tone: "ok" | "destructive"; text: string } | null>(null);

  // F72 GDPR Key-Erasure Shred state
  const [shredMemberId, setShredMemberId] = useState("");
  const [shredFeedback, setShredFeedback] = useState<{ tone: "ok" | "destructive"; text: string } | null>(null);

  // F65 Digital Member Assembly ballot state
  const [voteProposalId, setVoteProposalId] = useState("asm_prop_q4_treasury");
  const [voteVoterId, setVoteVoterId] = useState("");
  const [voteAge, setVoteAge] = useState("30");
  const [voteTenureDays, setVoteTenureDays] = useState("90");
  const [voteBps, setVoteBps] = useState("25");
  const [voteVerifiedIrl, setVoteVerifiedIrl] = useState(true);
  const [voteChoice, setVoteChoice] = useState<"for" | "against" | "abstain">("for");
  const [voteFeedback, setVoteFeedback] = useState<{ tone: "ok" | "destructive"; text: string } | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    const r = await store.corporationOverview(signal);
    if (signal?.aborted) return;
    setLoading(false);
    if (r.data) {
      setOverview(r.data);
      setError(null);
    } else {
      setError(r.status === 403 ? "Your staff role cannot inspect the Corporation workspace (needs analyst, safety, or admin)." : r.error);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => { controller.abort(); };
  }, [load, s.mode]);

  const isAdmin = s.isAdmin();
  const canShred = s.can("safety");
  const canVote = s.can("analyst", "safety");

  const runAdvanceDay = async () => {
    setBusyAction("cycle");
    const r = await store.corporationCycle({});
    setBusyAction(null);
    if (r.data?.ok && r.data.overview) {
      setOverview(r.data.overview);
      setError(null);
      store.toast(`Advanced to Day ${r.data.overview.dayCount} (${r.data.day?.dayKey ?? r.data.overview.dayKey}) · MAU ${num(r.data.overview.domains.treasury.activeMau)}`, "good");
    } else {
      const msg = r.data?.error ?? r.error ?? "Could not advance autonomous day.";
      setError(msg);
      store.toast(msg, "bad");
    }
  };

  const runSignoff = async (proposalId: string, decision: "approve" | "reject") => {
    const reason = (signoffReasons[proposalId] ?? "").trim();
    if (reason.length < 5) {
      setSignoffFeedback({ tone: "destructive", text: "Enter a recorded reason of at least 5 characters before signing off." });
      return;
    }
    setBusyAction(`signoff:${proposalId}`);
    setSignoffFeedback(null);
    const r = await store.corporationEvolutionSignoff({ proposalId, decision, reason });
    setBusyAction(null);
    if (r.data?.ok && r.data.overview) {
      setOverview(r.data.overview);
      setSignoffReasons(prev => ({ ...prev, [proposalId]: "" }));
      const label = decision === "approve" ? "Approved and merged" : "Rejected";
      setSignoffFeedback({ tone: "ok", text: `${label} ${proposalId} with recorded audit reason.` });
      store.toast(`${label} ${proposalId}`, "good");
    } else {
      const msg = r.data?.error ?? r.error ?? "Tier-2 sign-off refused.";
      if (r.data?.overview) setOverview(r.data.overview);
      setSignoffFeedback({ tone: "destructive", text: msg });
      store.toast(msg, "bad");
    }
  };

  const runShred = async (targetMemberId: string) => {
    const trimmed = targetMemberId.trim();
    if (!trimmed) {
      setShredFeedback({ tone: "destructive", text: "Specify an adult member ID to key-erasure shred." });
      return;
    }
    setBusyAction(`shred:${trimmed}`);
    setShredFeedback(null);
    const r = await store.corporationFlywheelShred({ memberId: trimmed, reason: "observatory_gdpr_erasure" });
    setBusyAction(null);
    if (r.data?.ok && r.data.overview) {
      setOverview(r.data.overview);
      setShredMemberId("");
      const text = `Shredded key ${r.data.keyId} for ${r.data.memberId} (${r.data.purgedRecords ?? 0} encrypted records purged).`;
      setShredFeedback({ tone: "ok", text });
      store.toast(text, "good");
    } else {
      const msg = r.data?.error ?? r.error ?? "GDPR key-erasure shred refused.";
      if (r.data?.overview) setOverview(r.data.overview);
      setShredFeedback({ tone: "destructive", text: msg });
      store.toast(msg, "bad");
    }
  };

  const runCastVote = async () => {
    setBusyAction("vote");
    setVoteFeedback(null);
    const r = await store.corporationTreasuryVote({
      proposalId: voteProposalId.trim(),
      voterId: voteVoterId.trim(),
      voterAge: Number(voteAge),
      tenureDays: Number(voteTenureDays),
      hasVerifiedIrlOrWork: voteVerifiedIrl,
      delegatedVoteBps: Number(voteBps),
      choice: voteChoice,
    });
    setBusyAction(null);
    if (r.data?.ok && r.data.overview) {
      setOverview(r.data.overview);
      setVoteVoterId("");
      const text = `Recorded ${voteChoice} ballot (${r.data.vote?.voteId ?? "verified"}) for ${r.data.vote?.voterId ?? "voter"}.`;
      setVoteFeedback({ tone: "ok", text });
      store.toast(text, "good");
    } else {
      const msg = r.data?.error ?? r.error ?? "Assembly ballot rejected.";
      if (r.data?.overview) setOverview(r.data.overview);
      setVoteFeedback({ tone: "destructive", text: msg });
      store.toast(msg, "bad");
    }
  };

  if (loading && !overview) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner label="Loading autonomous corporation state" />
      </div>
    );
  }

  if (!overview) {
    return (
      <div className="flex flex-col gap-3">
        {error ? <Alert variant="destructive">{error}</Alert> : <EmptyState title="Corporation state unavailable." />}
        {onClose && (
          <div>
            <Button variant="outline" size="sm" onClick={onClose}>Back to workspace</Button>
          </div>
        )}
      </div>
    );
  }

  const d = overview.domains;
  const pt = d.treasury.purposeTrustClauses;
  const clausesIntactCount = [pt.freeConsumerBelonging, pt.zeroPayToRank, pt.minorCommercialWallIntact, pt.zeroRawPiiSale].filter(Boolean).length;

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">Autonomous Corporation</h2>
            <StatusMark tone={overview.allInvariantsHold ? "ok" : "destructive"} label={overview.allInvariantsHold ? "All 8 domain invariants hold" : "Invariant breach"} showLabel />
            <StatusMark tone="primary" label={`Day ${overview.dayCount} · ${overview.dayKey}`} showLabel />
          </div>
          <p className="text-muted-foreground">Minimal-Crypto Fiat-First runtime across Treasury, Sponsorships, Demand Exchange, Compute Pool, Missions, Video Outreach, Self-Evolution, and Model Flywheel.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={busyAction !== null} onClick={() => void load()}>Refresh</Button>
          {isAdmin && (
            <Button size="sm" disabled={busyAction !== null} onClick={() => void runAdvanceDay()}>
              {busyAction === "cycle" ? "Advancing…" : "Advance 1 Autonomous Day"}
            </Button>
          )}
          {onClose && <Button variant="outline" size="sm" onClick={onClose}>Back to map</Button>}
        </div>
      </div>

      {error && <Alert variant="destructive">{error}</Alert>}

      <KpiGrid compact>
        <Kpi label="Treasury cash" value={usdCents(d.treasury.cashCents)} tone={d.treasury.invariantsHold ? "ok" : "destructive"} />
        <Kpi label="Surplus / MAU" value={usdCents(d.treasury.surplusPerMauCents)} />
        <Kpi
          label="Active MAU"
          value={num(d.treasury.activeMau)}
          tone={d.modelFlywheel.crossoverReached ? "ok" : undefined}
          title={`Self-host crossover requires strictly > ${num(d.modelFlywheel.selfHostMauCrossover)} MAU`}
        />
        <Kpi
          label="Tier-2 sign-off queue"
          value={num(d.selfEvolution.tier2PendingSignOffCount)}
          tone={d.selfEvolution.tier2PendingSignOffCount > 0 ? "warn" : "ok"}
        />
        <Kpi
          label="Quarantined merchants"
          value={num(d.demandExchange.quarantinedMerchants)}
          tone={d.demandExchange.quarantinedMerchants > 0 ? "warn" : "ok"}
        />
        <Kpi
          label="Minor / DM leaks"
          value={`${d.modelFlywheel.minorRecordsIncluded} / ${d.modelFlywheel.privateDmRecordsIncluded}`}
          tone={d.modelFlywheel.minorRecordsIncluded === 0 && d.modelFlywheel.privateDmRecordsIncluded === 0 ? "ok" : "destructive"}
        />
      </KpiGrid>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {/* F65: Treasury & Purpose Trust + Assembly Vote */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>F65 · Treasury 50/50 & Purpose Trust</CardTitle>
            <StatusMark tone={pt.allIntact && d.treasury.invariantsHold ? "ok" : "destructive"} label={`Purpose Trust ${clausesIntactCount}/4 intact`} showLabel />
          </div>
          <KpiGrid compact>
            <Kpi label="Patron pool" value={`${bpsPct(d.treasury.patronPoolBps)} / ${bpsPct(d.treasury.maxPoolShareBps)}`} />
            <Kpi label="Capital pool" value={`${bpsPct(d.treasury.capitalPoolBps)} / ${bpsPct(d.treasury.maxPoolShareBps)}`} />
            <Kpi label="Fiat payouts" value={num(d.treasury.fiatPayoutsCount)} title="StripeConnect / ACH / Tremendous default" />
            <Kpi label="Intl OSS opt-in" value={num(d.treasury.intlOssOptInPayoutsCount)} />
          </KpiGrid>
          <FactLine
            parts={[
              `Holders ${num(d.treasury.holderCount)}`,
              `Offering ${d.treasury.offering}`,
              `Rule 152 cooldown (${d.treasury.rule152CooldownDays}d) ${d.treasury.cooldownClear ? "clear" : "active"}`,
              `Assembly votes ${num(d.treasury.assemblyVotesCount)}`,
            ]}
          />
          <div className="flex flex-wrap gap-2">
            <StatusMark tone={pt.freeConsumerBelonging ? "ok" : "destructive"} label="Free consumer belonging" showLabel />
            <StatusMark tone={pt.zeroPayToRank ? "ok" : "destructive"} label="Zero pay-to-rank" showLabel />
            <StatusMark tone={pt.minorCommercialWallIntact ? "ok" : "destructive"} label="Minor commercial wall" showLabel />
            <StatusMark tone={pt.zeroRawPiiSale ? "ok" : "destructive"} label="Zero raw PII sale" showLabel />
          </div>

          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <span className="font-medium">Digital Member Assembly Ballot (1-adult-1-vote · ≥{d.treasury.assemblyMinTenureDays}d tenure · ≤{d.treasury.assemblyMaxVoteBps} bps)</span>
            <form
              className="grid grid-cols-1 gap-2 sm:grid-cols-3"
              onSubmit={e => {
                e.preventDefault();
                void runCastVote();
              }}
            >
              <Input aria-label="Assembly proposal ID" placeholder="Proposal ID" value={voteProposalId} onChange={e => setVoteProposalId(e.target.value)} />
              <Input aria-label="Adult voter ID" placeholder="Adult voter ID" value={voteVoterId} onChange={e => setVoteVoterId(e.target.value)} />
              <Select aria-label="Ballot choice" value={voteChoice} onValueChange={v => setVoteChoice(v as "for" | "against" | "abstain")}>
                <SelectItem value="for">For</SelectItem>
                <SelectItem value="against">Against</SelectItem>
                <SelectItem value="abstain">Abstain</SelectItem>
              </Select>
              <Input aria-label="Voter age" placeholder="Age (≥18)" type="number" value={voteAge} onChange={e => setVoteAge(e.target.value)} />
              <Input aria-label="Tenure days" placeholder="Tenure days (≥60)" type="number" value={voteTenureDays} onChange={e => setVoteTenureDays(e.target.value)} />
              <Input aria-label="Delegated vote bps" placeholder="Vote bps (≤50)" type="number" value={voteBps} onChange={e => setVoteBps(e.target.value)} />
              <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-3">
                <Label className="font-normal">
                  <Checkbox checked={voteVerifiedIrl} onCheckedChange={v => setVoteVerifiedIrl(v === true)} />
                  Verified IRL check-in or contributor work
                </Label>
                <Button type="submit" size="sm" variant="outline" disabled={!canVote || busyAction !== null || !voteVoterId.trim()}>
                  {busyAction === "vote" ? "Recording…" : "Cast Assembly Ballot"}
                </Button>
              </div>
            </form>
            {voteFeedback && <Alert variant={voteFeedback.tone}>{voteFeedback.text}</Alert>}
            {d.treasury.recentAssemblyVotes.length > 0 && (
              <DataTable columns={VOTE_COLUMNS}>
                {d.treasury.recentAssemblyVotes.slice(0, 5).map(v => (
                  <TableRow key={v.voteId}>
                    <DataCell>{v.proposalId}</DataCell>
                    <DataCell>{v.voterId}</DataCell>
                    <DataCell>{v.choice}</DataCell>
                    <DataCell numeric>{v.delegatedVoteBps} bps</DataCell>
                    <DataCell numeric>{v.tenureDays}d</DataCell>
                  </TableRow>
                ))}
              </DataTable>
            )}
          </div>
        </Card>

        {/* F71: Self-Evolution Tier-2 Sign-Off Queue */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>F71 · Self-Evolution Tier-2 Sign-Off Queue</CardTitle>
            <StatusMark
              tone={d.selfEvolution.tier2PendingSignOffCount > 0 ? "warn" : "ok"}
              label={`${d.selfEvolution.tier2PendingSignOffCount} pending · k≥${d.selfEvolution.minClusterWantK}`}
              showLabel
            />
          </div>
          <KpiGrid compact>
            <Kpi label="Total proposals" value={num(d.selfEvolution.totalProposals)} />
            <Kpi label="Tier-1 routine" value={num(d.selfEvolution.tier1Proposals)} />
            <Kpi label="Tier-2 protected" value={num(d.selfEvolution.tier2Proposals)} />
            <Kpi label="Tier-2 rejected" value={num(d.selfEvolution.tier2RejectedCount)} />
          </KpiGrid>
          {signoffFeedback && <Alert variant={signoffFeedback.tone}>{signoffFeedback.text}</Alert>}
          {d.selfEvolution.tier2PendingSignOff.length === 0 ? (
            <EmptyState title="No Tier-2 protected proposals awaiting admin sign-off." />
          ) : (
            <div className="flex flex-col gap-3">
              {d.selfEvolution.tier2PendingSignOff.map(p => {
                const reasonVal = signoffReasons[p.proposalId] ?? "";
                const ready = isAdmin && reasonVal.trim().length >= 5 && busyAction === null;
                return (
                  <div key={p.proposalId} className="flex flex-col gap-2 rounded-md border border-border bg-muted p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold">{p.topic}</span>
                      <StatusMark tone="warn" label={`${p.pathClass} · ${p.canaryTrafficPct}% canary`} showLabel />
                    </div>
                    <p className="text-muted-foreground">{p.summary}</p>
                    <FactLine parts={[p.proposalId, p.phase, p.protectedPaths.join(", ")]} />
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        className="min-w-44 flex-1"
                        aria-label={`Sign-off reason for ${p.proposalId}`}
                        placeholder="Mandatory recorded reason (min 5 chars)"
                        value={reasonVal}
                        onChange={e => setSignoffReasons(prev => ({ ...prev, [p.proposalId]: e.target.value }))}
                      />
                      <Button size="sm" disabled={!ready} onClick={() => void runSignoff(p.proposalId, "approve")}>Approve</Button>
                      <Button size="sm" variant="destructive" disabled={!ready} onClick={() => void runSignoff(p.proposalId, "reject")}>Reject</Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {d.selfEvolution.recentDecisions.length > 0 && (
            <div className="flex flex-col gap-1 border-t border-border pt-2">
              <span className="font-medium text-muted-foreground">Recent Tier-2 decisions</span>
              {d.selfEvolution.recentDecisions.slice(0, 4).map(dec => (
                <FactLine key={`${dec.proposalId}-${dec.decidedAtMs}`} parts={[dec.proposalId, dec.decision, dec.reviewer, dec.reason]} />
              ))}
            </div>
          )}
        </Card>

        {/* F72: Model Flywheel & GDPR Key-Erasure Shredding */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>F72 · Model Flywheel & GDPR Key-Erasure</CardTitle>
            <StatusMark
              tone={d.modelFlywheel.frontierMinorJudgeLocked ? "ok" : "destructive"}
              label={d.modelFlywheel.frontierMinorJudgeLocked ? "Minor judge: Frontier locked" : "Minor judge lock broken"}
              showLabel
            />
          </div>
          <KpiGrid compact>
            <Kpi
              label="MAU crossover (>60k)"
              value={`${num(d.modelFlywheel.mauCount)} / ${num(d.modelFlywheel.selfHostMauCrossover)}`}
              tone={d.modelFlywheel.crossoverReached ? "ok" : undefined}
            />
            <Kpi label="General route" value={d.modelFlywheel.generalInferenceRoute} />
            <Kpi label="Adult records" value={num(d.modelFlywheel.activeAdultRecords)} />
            <Kpi label="Key shreds" value={num(d.modelFlywheel.keyErasureShredCount)} />
          </KpiGrid>
          <FactLine
            parts={[
              `DP exports ${num(d.modelFlywheel.dpExportsCount)}`,
              `Epsilon ${d.modelFlywheel.dpEpsilonUsed.toFixed(2)} / ${d.modelFlywheel.maxDpEpsilon.toFixed(2)}`,
              `Minor records ${d.modelFlywheel.minorRecordsIncluded}`,
              `Private DM records ${d.modelFlywheel.privateDmRecordsIncluded}`,
            ]}
          />
          <form
            className="flex flex-wrap items-center gap-2 border-t border-border pt-3"
            onSubmit={e => {
              e.preventDefault();
              void runShred(shredMemberId);
            }}
          >
            <Input
              className="min-w-44 flex-1"
              aria-label="Adult member ID to key-erasure shred"
              placeholder="Adult member ID (e.g. adult_maya_01)"
              value={shredMemberId}
              onChange={e => setShredMemberId(e.target.value)}
            />
            <Button type="submit" size="sm" variant="destructive" disabled={!canShred || busyAction !== null || !shredMemberId.trim()}>
              Key-Erasure Shred
            </Button>
          </form>
          {shredFeedback && <Alert variant={shredFeedback.tone}>{shredFeedback.text}</Alert>}
          <DataTable columns={FLYWHEEL_KEY_COLUMNS} empty={d.modelFlywheel.trackedKeys.length ? undefined : "No tracked adult flywheel keys."}>
            {d.modelFlywheel.trackedKeys.slice(0, 6).map(k => (
              <TableRow key={k.keyId}>
                <DataCell>{k.memberId}</DataCell>
                <DataCell className="font-mono text-muted-foreground">{k.keyId}</DataCell>
                <DataCell numeric>{k.recordCount}</DataCell>
                <DataCell>
                  <StatusMark tone={k.status === "KeyActive" ? "ok" : "warn"} label={k.status === "KeyActive" ? "Active" : "Shredded"} showLabel />
                </DataCell>
                <DataCell>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canShred || k.status !== "KeyActive" || busyAction !== null}
                    onClick={() => void runShred(k.memberId)}
                  >
                    Shred
                  </Button>
                </DataCell>
              </TableRow>
            ))}
          </DataTable>
        </Card>

        {/* F67: Demand Exchange */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>F67 · Demand Exchange (10% Holdout & Quarantine)</CardTitle>
            <StatusMark tone={d.demandExchange.invariantsHold ? "ok" : "destructive"} label={`${d.demandExchange.holdoutPct}% holdout active`} showLabel />
          </div>
          <KpiGrid compact>
            <Kpi label="Active merchants" value={num(d.demandExchange.activeMerchants)} />
            <Kpi label="Quarantined" value={num(d.demandExchange.quarantinedMerchants)} tone={d.demandExchange.quarantinedMerchants > 0 ? "warn" : "ok"} />
            <Kpi label="Cleared bids" value={usdCents(d.demandExchange.totalBidsClearedCents)} />
            <Kpi label="Organic holdouts" value={num(d.demandExchange.holdoutRoutedCount)} />
          </KpiGrid>
          <FactLine
            parts={[
              `Min organic utility ≥${d.demandExchange.minOrganicUtility}`,
              `Min satisfaction ≥${d.demandExchange.minSatisfactionPct}%`,
              `Max dispute ≤${d.demandExchange.maxDisputePct}%`,
              `Calibration samples ${num(d.demandExchange.calibrationSampleCount)} (mean |drift| ${d.demandExchange.meanAbsDriftPct}%)`,
            ]}
          />
        </Card>

        {/* F66: Sponsorships */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>F66 · Sponsorships (k≥{d.sponsorship.minCohortK} Anonymity)</CardTitle>
            <StatusMark tone={d.sponsorship.invariantsHold ? "ok" : "destructive"} label="Zero pay-to-rank · Zero PII" showLabel />
          </div>
          <KpiGrid compact>
            <Kpi label="Total deals" value={num(d.sponsorship.totalDeals)} />
            <Kpi label="Active escrow" value={usdCents(d.sponsorship.activeEscrowCents)} />
            <Kpi label="Settled fiat" value={usdCents(d.sponsorship.settledCents)} />
            <Kpi label="Cohort floor" value={`k ≥ ${d.sponsorship.minCohortK}`} />
          </KpiGrid>
          {Object.keys(d.sponsorship.byPhase).length > 0 && (
            <MeterBars aria-label="Sponsorship deals by phase" rows={mapToRows(d.sponsorship.byPhase, "ok")} format={num} />
          )}
        </Card>

        {/* F68: Compute Pool */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>F68 · Distributed Compute Pool (4 Fiat Tiers)</CardTitle>
            <StatusMark tone={d.computePool.invariantsHold ? "ok" : "destructive"} label="Fiat-first PoW verified" showLabel />
          </div>
          <KpiGrid compact>
            <Kpi label="Total batches" value={num(d.computePool.totalBatches)} />
            <Kpi label="Total paid" value={usdCents(d.computePool.totalPaidCents)} />
            <Kpi label="Allowed tiers" value={num(d.computePool.allowedTiers.length)} />
            <Kpi label="Blocked tiers" value={d.computePool.blockedTiers.join(", ")} tone="warn" />
          </KpiGrid>
          <FactLine parts={[`Tiers: ${d.computePool.allowedTiers.join(" · ")}`]} />
          {Object.keys(d.computePool.byTier).length > 0 && (
            <MeterBars aria-label="Compute batches by tier" rows={mapToRows(d.computePool.byTier, "primary")} format={num} />
          )}
        </Card>

        {/* F69: Growth Missions */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>F69 · Growth Missions (4-Tier Vesting)</CardTitle>
            <StatusMark tone={d.missions.invariantsHold ? "ok" : "destructive"} label="FTC Part 465 enforced" showLabel />
          </div>
          <KpiGrid compact>
            <Kpi label="Campaigns" value={num(d.missions.totalCampaigns)} />
            <Kpi label="Tier-1 instant cash" value={usdCents(d.missions.tier1InstantCashCents)} tone="ok" />
            <Kpi label="Boost spend" value={`${usdCents(d.missions.totalBoostSpentCents)} / ${usdCents(d.missions.dailyBoostCapCents)}`} />
            <Kpi label="Lifetime cap" value={usdCents(d.missions.lifetimeCapCents)} />
          </KpiGrid>
          <FactLine
            parts={[
              "Tier-1: $0 instant cash",
              `Tier-2: D${d.missions.d7RetentionDays}`,
              `Tier-3: D${d.missions.d14RetentionDays}`,
              `Tier-4: D${d.missions.d30RetentionDays} sustained`,
            ]}
          />
        </Card>

        {/* F70: Disclosed AI Video Outreach */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>F70 · Disclosed AI Video Outreach</CardTitle>
            <StatusMark tone={d.videoOutreach.regD506bHumanOnlyLocked && d.videoOutreach.invariantsHold ? "ok" : "destructive"} label="506(b) Human-Only Locked" showLabel />
          </div>
          <KpiGrid compact>
            <Kpi label="Total calls" value={num(d.videoOutreach.totalCalls)} />
            <Kpi label="AI disclosed" value={num(d.videoOutreach.disclosedCalls)} />
            <Kpi label="2-party consent" value={num(d.videoOutreach.twoPartyRecordedCalls)} />
            <Kpi label="Spent / cap" value={`${usdCents(d.videoOutreach.totalSpentCents)} / ${usdCents(d.videoOutreach.maxCallBudgetCents)}`} />
          </KpiGrid>
          <FactLine parts={["EU AI Act Art. 50 / CA SB 1001 upfront disclosure", "506(b) AI outreach blocked", "506(c) requires verified accreditation"]} />
        </Card>
      </div>
    </div>
  );
}
