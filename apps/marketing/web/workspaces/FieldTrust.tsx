import { type FormEvent, useState } from "react";
import {
  Button,
  Checkbox,
  DataCell,
  DataTable,
  Dialog,
  DialogContent,
  DialogTitle,
  Input,
  Label,
  Segments,
  Select,
  SelectItem,
  StatusMark,
  TableRow,
  Textarea,
} from "@thenetwork/ui";
import { isAppAllowedToReadExternalProspects } from "../../../../packages/core/src/externalMatchmaker.ts";
import { canPromoteOutOfNetworkCandidate, claimReviewAllowed, marketingAdultAge, workCompletionRecorded } from "../../../../packages/core/src/generated/marketingPolicy.ts";
import type { HumanPartner, MarketingTask } from "../../src/types.ts";
import { ApiError } from "../api.ts";
import { formatPct, formatUsdCents, humanize } from "../format.ts";
import { marketingStore, useMarketingStore } from "../store.ts";
import { FieldOperatorTools } from "./OperatorTools.tsx";
import type { HiringPacketDto } from "../types.ts";

type TrustTab = "ops" | "humans" | "compliance" | "intake";

const trustTabs: { value: TrustTab; label: string }[] = [
  { value: "ops", label: "Tasks, Proofs & Anti-Fraud" },
  { value: "humans", label: "Humans & STOP" },
  { value: "compliance", label: "Compliance & Audit Log" },
  { value: "intake", label: "Intake & Playbooks" },
];

const taskKinds = [
  "street_fliering",
  "event_activation",
  "creator_video",
  "agency_booking",
  "print_order",
  "digital_outreach",
  "oss_dev_bounty",
];

const vendorChannels = [
  "craigslist",
  "rentahuman",
  "agency_email",
  "creator_direct",
  "print_api",
  "internal",
];

const payoutRails = ["none", "fiat_stripe", "fiat_tremendous", "usdc_direct"];

const taskStatuses = [
  "drafted",
  "posted_or_emailed",
  "applicant_screened",
  "contract_sent",
  "hired",
  "shift_active",
  "proof_submitted",
  "proof_verified",
  "payout_queued",
  "paid",
  "disputed",
  "cancelled",
];

const proofKinds = ["street_shift", "creator_video", "event_checkin", "print_receipt", "oss_pr_merge"];
const humanRoles = ["applicant", "street_worker", "creator", "agency", "venue", "vip"];
const humanChannels = ["gmail_local", "email", "craigslist", "rentahuman", "x", "instagram", "tiktok", "venue"];
const datingIntakeSources = new Set(["tinder", "bumble", "hinge"]);
const intakePlatforms = ["reddit", "x", "instagram", "tiktok", "discord", "linkedin", "luma", "meetup", "tinder", "bumble", "hinge"];
const intakeApps = ["ntwrk", "slop", "peon", "friends"];

function extractOpsClickwrapUrls(text: string | undefined): string[] {
  if (!text) return [];
  const matches = text.match(/https:\/\/[^\s)"']+/g) ?? [];
  return [...new Set(matches.filter((u) => u.includes("/release") || u.includes("/contractor-terms") || u.includes("/proofs/upload")))];
}

export function FieldTrustWorkspace() {
  const s = useMarketingStore();
  const [tab, setTab] = useState<TrustTab>("ops");
  const [busy, setBusy] = useState<string | null>(null);
  const [sybilClusters, setSybilClusters] = useState<Array<{ clusterId: string; claimIds: string[]; reasons: string[] }>>([]);
  const [proofNotes, setProofNotes] = useState<Record<string, string>>({});

  const [taskDialogOpen, setTaskDialogOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<MarketingTask | null>(null);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskKind, setTaskKind] = useState("street_fliering");
  const [taskVendor, setTaskVendor] = useState("craigslist");
  const [taskRail, setTaskRail] = useState("fiat_stripe");
  const [taskAmountUsd, setTaskAmountUsd] = useState("150");
  const [taskStatus, setTaskStatus] = useState("drafted");
  const [taskAssigneeId, setTaskAssigneeId] = useState("unassigned");
  const [taskBrief, setTaskBrief] = useState("");

  const [packetDialogOpen, setPacketDialogOpen] = useState(false);
  const [packetRole, setPacketRole] = useState("street_fliering");
  const [packetBudgetUsd, setPacketBudgetUsd] = useState("250");
  const [packetNeighborhood, setPacketNeighborhood] = useState("SoHo");
  const [packetData, setPacketData] = useState<HiringPacketDto | null>(null);

  const [proofDialogOpen, setProofDialogOpen] = useState(false);
  const [proofTarget, setProofTarget] = useState<MarketingTask | null>(null);
  const [proofKind, setProofKind] = useState("street_shift");
  const [proofUrl, setProofUrl] = useState("");
  const [proofScans, setProofScans] = useState("0");
  const [proofSignups, setProofSignups] = useState("0");
  const [proofShiftDone, setProofShiftDone] = useState(false);
  const [proofFtc, setProofFtc] = useState(false);
  const [proofGeo, setProofGeo] = useState(false);
  const [proofRelease, setProofRelease] = useState(false);
  const [proofNativeCommercial, setProofNativeCommercial] = useState(false);
  const [proofVisualAdTag, setProofVisualAdTag] = useState(false);
  const [proofSpokenDisclosure, setProofSpokenDisclosure] = useState(false);
  const [proofCaptionText, setProofCaptionText] = useState("");

  const [humanDialogOpen, setHumanDialogOpen] = useState(false);
  const [humanName, setHumanName] = useState("");
  const [humanEmail, setHumanEmail] = useState("");
  const [humanPhone, setHumanPhone] = useState("");
  const [humanRole, setHumanRole] = useState("street_worker");
  const [humanChannel, setHumanChannel] = useState("gmail_local");
  const [humanAge, setHumanAge] = useState("");

  const [screenHumanTarget, setScreenHumanTarget] = useState<HumanPartner | null>(null);
  const [screenReplyText, setScreenReplyText] = useState("");
  const [screenStatedAge, setScreenStatedAge] = useState("");

  const [supEmail, setSupEmail] = useState("");
  const [supPhone, setSupPhone] = useState("");
  const [supReason, setSupReason] = useState("operator_stop");
  const [supMinor, setSupMinor] = useState(false);

  const [scoreDialogOpen, setScoreDialogOpen] = useState(false);
  const [scorePlatform, setScorePlatform] = useState("reddit");
  const [scoreAppId, setScoreAppId] = useState("ntwrk");
  const [scoreContact, setScoreContact] = useState("");
  const [scoreAge, setScoreAge] = useState("");
  const [scoreBio, setScoreBio] = useState("");

  const { campaigns, tasks, proofs, claims, humans, suppressions, intakeCandidates, playbookHealth } = s.datasets;
  const activeCampaignId = s.selectedCampaignId || campaigns[0]?.id || "";
  const compliance = s.compliance ?? s.summary?.overview.compliance ?? s.summary?.compliance;
  const gateEntries = Object.entries(compliance?.gates ?? {});
  const breakerEntries = Object.entries(compliance?.breakers ?? {});
  const auditEntries = compliance?.audit ?? compliance?.auditRecent ?? [];
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const humanById = new Map(humans.map(h => [h.id, h]));
  const suppressionByHash = new Map(suppressions.map(item => [item.contactHash, item]));
  const minorBlocked = (hash: string, age: number | null) =>
    (age !== null && age < marketingAdultAge) || suppressionByHash.get(hash)?.isMinor === true;

  const proofTasks = tasks.filter(t => !["paid", "payout_queued", "pending_settlement", "cancelled"].includes(t.status));
  const selectedProofTask = proofTasks.find(t => t.id === proofTarget?.id && t.assigneeHumanId === proofTarget.assigneeHumanId);
  const verifiedSignupsCount = Number(proofSignups);
  const proofReady = selectedProofTask && /^https:\/\//i.test(proofUrl.trim()) && proofFtc && proofGeo
    && workCompletionRecorded(verifiedSignupsCount, proofShiftDone)
    && (proofKind !== "creator_video" || (proofRelease && proofNativeCommercial && proofVisualAdTag && proofSpokenDisclosure));
  const resetProof = (target: MarketingTask | null, kind?: string) => {
    setProofTarget(target);
    setProofKind(kind ?? (target?.taskKind === "creator_video" ? "creator_video" : "street_shift"));
    setProofUrl("");
    setProofScans("0");
    setProofSignups("0");
    setProofShiftDone(false);
    setProofFtc(false);
    setProofGeo(false);
    setProofRelease(false);
    setProofNativeCommercial(false);
    setProofVisualAdTag(false);
    setProofSpokenDisclosure(false);
    setProofCaptionText("");
  };

  const openCreateTask = () => {
    setEditingTask(null);
    setTaskTitle("");
    setTaskKind("street_fliering");
    setTaskVendor("craigslist");
    setTaskRail("fiat_stripe");
    setTaskAmountUsd("150");
    setTaskStatus("drafted");
    setTaskAssigneeId("unassigned");
    setTaskBrief("");
    setTaskDialogOpen(true);
  };

  const openEditTask = (task: MarketingTask) => {
    setEditingTask(task);
    setTaskTitle(task.title);
    setTaskKind(task.taskKind);
    setTaskVendor(task.vendorChannel);
    setTaskRail(task.payoutRail);
    setTaskAmountUsd(String(task.amountCents / 100));
    setTaskStatus(task.status);
    setTaskAssigneeId(task.assigneeHumanId ?? "unassigned");
    setTaskBrief(task.briefText);
    setTaskDialogOpen(true);
  };

  const handleSaveTask = async (event: FormEvent) => {
    event.preventDefault();
    if (!taskTitle.trim() || !activeCampaignId) {
      marketingStore.pushToast("destructive", "Task title and active campaign are required.");
      return;
    }
    setBusy("save-task");
    try {
      const amountCents = Math.max(0, Math.round((Number.parseFloat(taskAmountUsd) || 0) * 100));
      const assigneeHumanId = taskAssigneeId === "unassigned" ? null : taskAssigneeId;
      const assignee = humans.find((h) => h.id === assigneeHumanId);
      if (editingTask) {
        await marketingStore.api.updateTask(editingTask.id, {
          title: taskTitle.trim(),
          status: taskStatus,
          assigneeHumanId,
          assigneeAgeYears: assignee?.lowestAge ?? (assigneeHumanId === editingTask.assigneeHumanId ? editingTask.assigneeAgeYears : null),
          amountCents,
          payoutRail: taskRail,
          briefText: taskBrief.trim() || editingTask.briefText,
        });
        marketingStore.pushToast("ok", `Updated task "${taskTitle.trim()}"`);
      } else {
        await marketingStore.api.createTask({
          campaignId: activeCampaignId,
          tier: 4,
          taskKind,
          city: s.selectedCity,
          title: taskTitle.trim(),
          briefText: taskBrief.trim() || `Field activation task for ${s.selectedCity.toUpperCase()}.`,
          vendorChannel: taskVendor,
          assigneeHumanId,
          assigneeAgeYears: assignee?.lowestAge ?? null,
          amountCents,
          payoutRail: taskRail,
        });
        marketingStore.pushToast("ok", `Created task "${taskTitle.trim()}"`);
      }
      setTaskDialogOpen(false);
      await marketingStore.loadWorkspaceData("trust");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to save task");
    } finally {
      setBusy(null);
    }
  };

  const handlePayTask = async (task: MarketingTask) => {
    setBusy(`pay-${task.id}`);
    try {
      const result = await marketingStore.api.payTask(task.id);
      if (result.payoutAuthorized) marketingStore.pushToast("ok", `Recorded payout for "${task.title}"`);
      else marketingStore.pushToast("info", `Payment pending for "${task.title}"`);
      await Promise.all([marketingStore.loadCore(), marketingStore.loadWorkspaceData("trust")]);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Task payout blocked");
    } finally {
      setBusy(null);
    }
  };

  const handleBuildPacket = async (event: FormEvent) => {
    event.preventDefault();
    setBusy("hiring-packet");
    try {
      const budgetCents = Math.max(1000, Math.round((Number.parseFloat(packetBudgetUsd) || 250) * 100));
      const res = await marketingStore.api.buildHiringPacket({
        role: packetRole,
        city: s.selectedCity,
        budgetCents,
        neighborhood: packetNeighborhood.trim() || undefined,
      });
      setPacketData(res.packet);
      marketingStore.pushToast("ok", "Generated compliant hiring packet");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Hiring packet failed");
    } finally {
      setBusy(null);
    }
  };

  const handleSubmitProof = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedProofTask || !proofReady || busy) return;
    setBusy("submit-proof");
    try {
      await marketingStore.api.submitProof({
        taskId: selectedProofTask.id,
        expectedHumanId: selectedProofTask.assigneeHumanId,
        proofKind,
        evidenceUrl: proofUrl.trim() || null,
        qrScansCount: Number(proofScans),
        verifiedSignupsCount,
        ftcDisclosed: proofFtc,
        geoTimeValid: proofGeo,
        likenessReleaseOk: proofRelease,
        shiftDone: proofShiftDone,
        authorizePayout: false,
        ...(proofKind === "creator_video"
          ? {
              tripleFtc: {
                nativeCommercialToggle: proofNativeCommercial,
                visualOverlayAdTag: proofVisualAdTag,
                spokenDisclosure: proofSpokenDisclosure,
                captionOrTranscript: proofCaptionText.trim() || null,
              },
            }
          : {}),
      });
      setProofDialogOpen(false);
      resetProof(null);
      marketingStore.pushToast("ok", "Proof verified. No payment requested.");
      await marketingStore.loadWorkspaceData("trust");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Proof submission failed");
    } finally {
      setBusy(null);
    }
  };

  const handleReviewProof = async (proofId: string, verdict: "verified" | "rejected") => {
    setBusy(`proof-${proofId}-${verdict}`);
    try {
      const notes = proofNotes[proofId]?.trim() || undefined;
      const res = await marketingStore.api.reviewProof(proofId, verdict, notes);
      if (res.approved !== (verdict === "verified")) {
        const reason = res.reason ?? res.reasons?.join("; ") ?? "Policy check blocked verification";
        marketingStore.pushToast("destructive", reason);
      } else {
        marketingStore.pushToast("ok", `Proof marked ${verdict}`);
      }
      await marketingStore.loadWorkspaceData("trust");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Proof review failed");
    } finally {
      setBusy(null);
    }
  };

  const handleSybilScan = async () => {
    setBusy("sybil");
    try {
      const res = await marketingStore.api.scanSybilRings(s.selectedCampaignId || undefined);
      const clusters = res.scan?.clusters ?? [];
      setSybilClusters(clusters);
      marketingStore.pushToast(
        clusters.length > 0 ? "destructive" : "ok",
        clusters.length > 0
          ? `Quarantined ${res.quarantinedClaimIds?.length ?? 0} claims across ${clusters.length} Sybil rings`
          : "No Sybil rings detected",
      );
      await marketingStore.loadWorkspaceData("trust");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Sybil scan failed");
    } finally {
      setBusy(null);
    }
  };

  const handleCreateHuman = async (event: FormEvent) => {
    event.preventDefault();
    if (!humanName.trim()) {
      marketingStore.pushToast("destructive", "Enter partner display label.");
      return;
    }
    setBusy("create-human");
    try {
      const email = humanEmail.trim() || null;
      const phone = humanPhone.trim() || undefined;
      const ageNum = humanAge.trim() ? Number(humanAge) : null;
      const slug = humanName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
      await marketingStore.api.createHuman({
        ...(email ? {} : { handleOrEmailHmac: `partner:${slug}-${s.selectedCity}` }),
        displayLabel: humanName.trim(),
        channel: humanChannel,
        role: humanRole,
        city: s.selectedCity,
        contactEmail: email,
        ...(phone ? { phoneE164: phone } : {}),
        lowestAge: ageNum !== null && Number.isFinite(ageNum) ? ageNum : null,
        requireAdult: humanRole === "street_worker" || humanRole === "creator",
      });
      setHumanDialogOpen(false);
      setHumanName("");
      setHumanEmail("");
      setHumanPhone("");
      marketingStore.pushToast("ok", `Registered partner "${humanName.trim()}"`);
      await marketingStore.loadWorkspaceData("trust");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to register human");
    } finally {
      setBusy(null);
    }
  };

  const handleScreenHuman = async (event: FormEvent) => {
    event.preventDefault();
    if (!screenHumanTarget || !screenReplyText.trim()) return;
    setBusy("screen-human");
    try {
      const ageNum = screenStatedAge.trim() ? Number(screenStatedAge) : null;
      await marketingStore.api.screenHuman(screenHumanTarget.id, {
        replyText: screenReplyText.trim(),
        statedAge: ageNum !== null && Number.isFinite(ageNum) ? ageNum : null,
      });
      marketingStore.pushToast("ok", `Screened ${screenHumanTarget.displayLabel}`);
      setScreenHumanTarget(null);
      setScreenReplyText("");
      await marketingStore.loadWorkspaceData("trust");
    } catch (err) {
      const screen = err instanceof ApiError && err.status === 400 ? err.data.screen : null;
      if (screen && typeof screen === "object" && "decision" in screen && screen.decision === "rejected_underage") {
        setScreenHumanTarget(null);
        marketingStore.pushToast("destructive", "The applicant did not pass the 18+ check.");
        await marketingStore.loadWorkspaceData("trust");
      } else {
        marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Screening failed");
      }
    } finally {
      setBusy(null);
    }
  };

  const handleAddSuppression = async (event: FormEvent) => {
    event.preventDefault();
    const primary = supEmail.trim();
    const secondary = supPhone.trim();
    if (!primary && !secondary) return;
    setBusy("add-sup");
    try {
      let email: string | undefined;
      let phone: string | undefined;
      let contactHash: string | undefined;
      const parseToken = (val: string) => {
        if (!val) return;
        const compact = val.replace(/[\s()-]/g, "");
        if (/^[a-f0-9]{16,128}$/i.test(val)) {
          contactHash = val;
        } else if (/^\+?[1-9]\d{6,14}$/.test(compact)) {
          phone = compact;
        } else {
          email = val;
        }
      };
      parseToken(primary);
      parseToken(secondary);
      const res = await marketingStore.api.addSuppression({
        ...(email ? { email } : {}),
        ...(phone ? { phone } : {}),
        ...(contactHash ? { contactHash } : {}),
        reason: supReason.trim() || "operator_stop",
        sourceChannel: phone && !email ? "sms_opted_in" : "email",
        isMinor: supMinor,
      });
      setSupEmail("");
      setSupPhone("");
      setSupMinor(false);
      if (res.platformSuppression === "unavailable") {
        marketingStore.pushToast("destructive", "Recorded local STOP, but Platform suppression forwarding is unavailable.");
      } else {
        marketingStore.pushToast("ok", "Added to global STOP suppression registry");
      }
      await marketingStore.loadWorkspaceData("trust");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Suppression failed");
    } finally {
      setBusy(null);
    }
  };

  const handleScoreIntake = async (event: FormEvent) => {
    event.preventDefault();
    if (!scoreContact.trim() || !scoreBio.trim()) {
      marketingStore.pushToast("destructive", "Contact identifier and bio/reply text are required.");
      return;
    }
    setBusy("score-intake");
    try {
      const parsedAge = scoreAge.trim() ? Number(scoreAge) : null;
      await marketingStore.api.scoreIntakeCandidate({
        ...(activeCampaignId ? { campaignId: activeCampaignId } : {}),
        city: s.selectedCity,
        targetAppId: scoreAppId,
        sourcePlatform: scorePlatform,
        contactIdentifier: scoreContact.trim(),
        statedAge: parsedAge !== null && Number.isFinite(parsedAge) ? parsedAge : null,
        replyOrBioText: scoreBio.trim(),
        persist: true,
      });
      setScoreDialogOpen(false);
      setScoreContact("");
      setScoreBio("");
      marketingStore.pushToast("ok", "Scored and recorded intake candidate");
      await marketingStore.loadWorkspaceData("trust");
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.data.isMinorSignal === true) {
        setScoreDialogOpen(false);
        marketingStore.pushToast("destructive", "Contact blocked because of a minor signal.");
      } else {
        marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Intake scoring blocked");
      }
      await marketingStore.loadWorkspaceData("trust");
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteSuppression = async (contactHash: string) => {
    setBusy(`unsup-${contactHash}`);
    try {
      await marketingStore.api.deleteSuppression(contactHash);
      marketingStore.pushToast("ok", "Removed non-minor suppression entry");
      await marketingStore.loadWorkspaceData("trust");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Unsuppress failed");
    } finally {
      setBusy(null);
    }
  };

  const handleResetBreaker = async (scope: string) => {
    setBusy(`breaker-${scope}`);
    try {
      await marketingStore.api.resetBreaker(scope);
      marketingStore.pushToast("ok", `Reset circuit breaker ${scope}`);
      await Promise.all([marketingStore.loadCore(), marketingStore.loadWorkspaceData("trust")]);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Breaker reset failed");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments aria-label="Field and Trust section" value={tab} onValueChange={(v) => setTab(v as TrustTab)} options={trustTabs} />
      </div>

      {tab === "ops" ? (
        <div className="flex flex-col gap-5">
          <section className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">Crowdsourcing Tasks</h2>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => setPacketDialogOpen(true)}>
                  Hiring Packet
                </Button>
                <Button variant="primary" size="sm" onClick={openCreateTask}>
                  New Task
                </Button>
              </div>
            </div>
            <div className="overflow-x-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "title", label: "Task" },
                  { key: "kind", label: "Kind & Channel" },
                  { key: "rail", label: "Payout Rail" },
                  { key: "amount", label: "Budget", numeric: true },
                  { key: "status", label: "Status" },
                  { key: "actions", label: "Actions" },
                ]}
                empty={tasks.length === 0 ? "No field tasks scheduled." : undefined}
              >
                {tasks.map((task) => {
                  const assignee = task.assigneeHumanId ? humanById.get(task.assigneeHumanId) : undefined;
                  return (
                    <TableRow key={task.id}>
                      <DataCell>
                        <div className="font-medium text-foreground">{task.title}</div>
                        <div className="text-xs text-muted-foreground">
                          {assignee ? `Assigned: ${assignee.displayLabel}` : "Unassigned"}
                        </div>
                      </DataCell>
                      <DataCell muted>{`${humanize(task.taskKind)} · ${humanize(task.vendorChannel)}`}</DataCell>
                      <DataCell muted>
                        <div className="flex flex-col gap-1">
                          <span>{humanize(task.payoutRail)}</span>
                          {task.payoutRail !== "none" && assignee ? (
                            <StatusMark
                              tone={assignee.w9Verified ? "ok" : "neutral"}
                              label={assignee.w9Verified ? "W-9 on file" : "No W-9 on file"}
                              showLabel
                            />
                          ) : null}
                        </div>
                      </DataCell>
                      <DataCell numeric>{formatUsdCents(task.amountCents)}</DataCell>
                      <DataCell>
                        <StatusMark
                          tone={task.status === "paid" || task.status === "proof_verified" ? "ok" : task.status === "disputed" || task.status === "cancelled" ? "destructive" : "neutral"}
                          label={humanize(task.status)}
                          showLabel
                        />
                      </DataCell>
                      <DataCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button variant="outline" size="sm" onClick={() => openEditTask(task)}>
                            Edit / Hire
                          </Button>
                          {task.proofVerified && task.status === "proof_verified" && task.amountCents > 0 && task.payoutRail !== "none" ? (
                            <Button variant="primary" size="sm" loading={busy === `pay-${task.id}`} onClick={() => void handlePayTask(task)}>
                              Pay
                            </Button>
                          ) : null}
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
              <h2 className="text-sm font-semibold text-foreground">Proof Review Queue</h2>
              <Button
                variant="outline"
                size="sm"
                disabled={tasks.length === 0}
                onClick={() => {
                  resetProof(null);
                  setProofDialogOpen(true);
                }}
              >
                Submit Proof
              </Button>
            </div>
            <div className="overflow-x-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "kind", label: "Task & Proof" },
                  { key: "checks", label: "FTC / Geo / Release" },
                  { key: "signups", label: "Verified 18+", numeric: true },
                  { key: "verdict", label: "Verdict" },
                  { key: "notes", label: "Verifier Notes" },
                  { key: "actions", label: "Decision" },
                ]}
                empty={proofs.length === 0 ? "No submitted proofs awaiting review." : undefined}
              >
                {proofs.map((proof) => {
                  const task = taskById.get(proof.taskId);
                  const canReview = proofTasks.some(t => t.id === proof.taskId && t.assigneeHumanId === proof.humanId);
                  const evidenceMissing = !proof.evidenceUrl || !proof.ftcDisclosed || !proof.geoTimeValid
                    || !workCompletionRecorded(proof.verifiedSignupsCount, proof.shiftDone)
                    || (task?.taskKind === "creator_video" && proof.proofKind !== "creator_video")
                    || (proof.proofKind === "creator_video" && !proof.likenessReleaseOk);
                  return (
                    <TableRow key={proof.id}>
                      <DataCell>
                        <div className="font-medium text-foreground">{task?.title ?? proof.taskId.slice(0, 12)}</div>
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <span>{humanize(proof.proofKind)}</span>
                          {proof.evidenceUrl ? (
                            <a href={proof.evidenceUrl} target="_blank" rel="noreferrer" className="underline text-primary">
                              Evidence
                            </a>
                          ) : null}
                        </div>
                      </DataCell>
                      <DataCell>
                        <div className="flex items-center gap-2">
                          <StatusMark tone={proof.ftcDisclosed ? "ok" : "destructive"} label="FTC" showLabel />
                          <StatusMark tone={proof.geoTimeValid ? "ok" : "warn"} label="Geo" showLabel />
                          {proof.proofKind === "creator_video" ? <StatusMark tone={proof.likenessReleaseOk ? "ok" : "warn"} label="Release" showLabel /> : null}
                          {proof.shiftDone ? <StatusMark tone="ok" label="Completed shift" showLabel /> : null}
                        </div>
                      </DataCell>
                      <DataCell numeric>{proof.verifiedSignupsCount}</DataCell>
                      <DataCell>
                        <StatusMark
                          tone={proof.verdict === "verified" ? "ok" : proof.verdict === "rejected" ? "destructive" : "warn"}
                          label={humanize(proof.verdict)}
                          showLabel
                        />
                      </DataCell>
                      <DataCell>
                        <div className="flex flex-col gap-1">
                          {proof.verifierNotes ? (
                            <span className="max-w-44 truncate text-xs text-foreground" title={proof.verifierNotes}>
                              {proof.verifierNotes}
                            </span>
                          ) : null}
                          <Input
                            aria-label={`Verifier notes for proof ${proof.id}`}
                            placeholder="Review note…"
                            value={proofNotes[proof.id] ?? ""}
                            onChange={(e) => setProofNotes((prev) => ({ ...prev, [proof.id]: e.target.value }))}
                            className="h-7 w-36 text-xs"
                          />
                        </div>
                      </DataCell>
                      <DataCell>
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={!canReview || proof.verdict !== "pending" || evidenceMissing || !!busy}
                              loading={busy === `proof-${proof.id}-verified`}
                              title={!proof.ftcDisclosed ? "FTC disclosure required before approval" : undefined}
                              onClick={() => void handleReviewProof(proof.id, "verified")}
                            >
                              Approve
                            </Button>
                            <Button
                              variant="destructive"
                              size="sm"
                              disabled={!canReview || proof.verdict === "rejected" || !!busy}
                              loading={busy === `proof-${proof.id}-rejected`}
                              onClick={() => void handleReviewProof(proof.id, "rejected")}
                            >
                              Reject
                            </Button>
                          </div>
                          {proof.verdict === "pending" && evidenceMissing ? (
                            <span className="text-xs text-destructive">{!proof.ftcDisclosed ? "FTC disclosure required before approval" : "Incomplete proof. Submit a correction."}</span>
                          ) : null}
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
              <h2 className="text-sm font-semibold text-foreground">Anti-Fraud & Sybil Ring Detection</h2>
              <Button variant="primary" size="sm" loading={busy === "sybil"} onClick={() => void handleSybilScan()}>
                Scan Sybil Rings
              </Button>
            </div>
            {sybilClusters.length > 0 ? (
              <div className="grid gap-2 sm:grid-cols-2">
                {sybilClusters.map((cluster) => (
                  <div key={cluster.clusterId} className="flex flex-col gap-1 rounded-md border border-destructive bg-card p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-semibold text-destructive">{cluster.clusterId}</span>
                      <span className="tabular-nums text-muted-foreground">{`${cluster.claimIds.length} claims`}</span>
                    </div>
                    <div className="text-muted-foreground">{cluster.reasons.join(", ")}</div>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="overflow-x-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "person", label: "Claimant" },
                  { key: "line", label: "Phone Line" },
                  { key: "cluster", label: "Cluster" },
                  { key: "amount", label: "Amount", numeric: true },
                  { key: "status", label: "Status" },
                  { key: "actions", label: "Actions" },
                ]}
                empty={claims.length === 0 ? "No anti-fraud claims recorded." : undefined}
              >
                {claims.map((claim) => {
                  const verified = !!claim.workerId && humanById.get(claim.workerId)?.w9Verified === true;
                  const w9Hold = claim.reason === "w9_required_over_50000c";
                  const vesting = claim.status === "vesting";
                  const quarantined = claim.status === "quarantined";
                  return (
                  <TableRow key={claim.id}>
                    <DataCell>{claim.personKey}</DataCell>
                    <DataCell muted>{humanize(claim.phoneLineType)}</DataCell>
                    <DataCell muted>{claim.clusterId ?? "—"}</DataCell>
                    <DataCell numeric>{formatUsdCents(claim.amountCents)}</DataCell>
                    <DataCell>
                      <div className="flex flex-col gap-1">
                        <StatusMark
                          tone={claim.status === "approved" ? "ok" : claim.status === "quarantined" || claim.status === "rejected" ? "destructive" : "warn"}
                          label={humanize(claim.status)}
                          showLabel
                        />
                        {verified ? <StatusMark tone="ok" label="W-9 on file" showLabel /> : null}
                        {quarantined && w9Hold && !verified ? <StatusMark tone="warn" label="W-9 required" showLabel /> : null}
                        {claim.reason && !w9Hold ? <span>{humanize(claim.reason)}</span> : null}
                      </div>
                    </DataCell>
                    <DataCell>
                      <div className="flex items-center gap-1">
                        {claimReviewAllowed(vesting, quarantined, w9Hold && verified, true, false, false, true) ? (
                          <Button
                            variant="outline"
                            size="sm"
                            loading={busy === `claim-${claim.id}`}
                            onClick={() => {
                              void (async () => {
                                setBusy(`claim-${claim.id}`);
                                try {
                                  await marketingStore.api.updateAntiFraudClaim(claim.id, { status: "approved" });
                                  marketingStore.pushToast("ok", "Claim approved");
                                  await marketingStore.loadWorkspaceData("trust");
                                } catch (err) {
                                  marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Update failed");
                                } finally {
                                  setBusy(null);
                                }
                              })();
                            }}
                          >
                            Recheck and approve
                          </Button>
                        ) : null}
                        {claimReviewAllowed(vesting, quarantined, false, false, true, false, false) ? (
                          <Button
                            variant="destructive"
                            size="sm"
                            loading={busy === `claim-${claim.id}`}
                            onClick={() => {
                              void (async () => {
                                setBusy(`claim-${claim.id}`);
                                try {
                                  await marketingStore.api.updateAntiFraudClaim(claim.id, { status: "rejected", reason: "operator_rejected" });
                                  marketingStore.pushToast("ok", "Claim rejected");
                                  await marketingStore.loadWorkspaceData("trust");
                                } catch (err) {
                                  marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Update failed");
                                } finally {
                                  setBusy(null);
                                }
                              })();
                            }}
                          >
                            Reject
                          </Button>
                        ) : null}
                      </div>
                    </DataCell>
                  </TableRow>
                  );
                })}
              </DataTable>
            </div>
          </section>
        </div>
      ) : null}

      {tab === "humans" ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">Human Partners</h2>
              <Button variant="primary" size="sm" onClick={() => {
                setHumanName("");
                setHumanEmail("");
                setHumanPhone("");
                setHumanAge("");
                setHumanDialogOpen(true);
              }}>
                Add Human
              </Button>
            </div>
            <div className="overflow-x-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "label", label: "Partner" },
                  { key: "role", label: "Role" },
                  { key: "age", label: "Age", numeric: true },
                  { key: "status", label: "Fence & Actions" },
                ]}
                empty={humans.length === 0 ? "No human partners registered." : undefined}
              >
                {humans.map((human) => (
                  <TableRow key={human.id}>
                    <DataCell>
                      <div className="font-medium text-foreground">{human.displayLabel}</div>
                      <div className="text-xs text-muted-foreground">{human.contactEmail ?? humanize(human.channel)}</div>
                    </DataCell>
                    <DataCell muted>{humanize(human.role)}</DataCell>
                    <DataCell numeric>{human.lowestAge ?? "—"}</DataCell>
                    <DataCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {minorBlocked(human.handleOrEmailHmac, human.lowestAge) ? (
                          <StatusMark tone="destructive" label="Minor blocked" showLabel />
                        ) : human.banned ? (
                          <StatusMark tone="destructive" label="Banned" showLabel />
                        ) : human.stopped ? (
                          <StatusMark tone="destructive" label="STOP" showLabel />
                        ) : (
                          <>
                            <StatusMark
                              tone={human.w9Verified === true ? "ok" : "warn"}
                              label={human.w9Verified === true ? "W-9" : "No W-9"}
                              showLabel
                            />
                            <Button
                              variant="outline"
                              size="sm"
                              loading={busy === `w9-${human.id}`}
                              onClick={() => {
                                void (async () => {
                                  const nextVerified = human.w9Verified !== true;
                                  setBusy(`w9-${human.id}`);
                                  try {
                                    await marketingStore.api.setHumanW9(human.id, nextVerified);
                                    marketingStore.pushToast(
                                      "ok",
                                      nextVerified
                                        ? `Verified W-9 for ${human.displayLabel}`
                                        : `Revoked W-9 for ${human.displayLabel}`,
                                    );
                                    await marketingStore.loadWorkspaceData("trust");
                                  } catch (err) {
                                    marketingStore.pushToast("destructive", err instanceof Error ? err.message : "W-9 update failed");
                                  } finally {
                                    setBusy(null);
                                  }
                                })();
                              }}
                            >
                              {human.w9Verified === true ? "Revoke W-9" : "Verify W-9"}
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setScreenHumanTarget(human);
                                setScreenReplyText("");
                                setScreenStatedAge(String(human.lowestAge ?? ""));
                              }}
                            >
                              Screen
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              loading={busy === `stop-${human.id}`}
                              onClick={() => {
                                void (async () => {
                                  setBusy(`stop-${human.id}`);
                                  try {
                                    const res = await marketingStore.api.stopHuman(human.id, "operator_stop");
                                    if (res.platformSuppression === "unavailable") {
                                      marketingStore.pushToast("destructive", `Marked STOP for ${human.displayLabel}, but Platform suppression is unavailable.`);
                                    } else {
                                      marketingStore.pushToast("ok", `Marked STOP for ${human.displayLabel}`);
                                    }
                                    await marketingStore.loadWorkspaceData("trust");
                                  } catch (err) {
                                    marketingStore.pushToast("destructive", err instanceof Error ? err.message : "STOP failed");
                                  } finally {
                                    setBusy(null);
                                  }
                                })();
                              }}
                            >
                              STOP
                            </Button>
                            <Button
                              variant="destructive"
                              size="sm"
                              loading={busy === `ban-${human.id}`}
                              onClick={() => {
                                void (async () => {
                                  setBusy(`ban-${human.id}`);
                                  try {
                                    await marketingStore.api.banHuman(human.id, "operator_ban");
                                    marketingStore.pushToast("ok", `Banned ${human.displayLabel}`);
                                    await marketingStore.loadWorkspaceData("trust");
                                  } catch (err) {
                                    marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Ban failed");
                                  } finally {
                                    setBusy(null);
                                  }
                                })();
                              }}
                            >
                              Ban
                            </Button>
                          </>
                        )}
                      </div>
                    </DataCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-semibold text-foreground">Global STOP Suppression Registry</h2>
            <form
              className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card p-3"
              onSubmit={(e) => void handleAddSuppression(e)}
            >
              <Input
                aria-label="Email or contact hash to suppress"
                placeholder="Email, E.164 phone, or hex hash"
                value={supEmail}
                onChange={(e) => setSupEmail(e.target.value)}
                className="h-8 flex-1 text-xs"
              />
              <Input
                aria-label="Additional phone or alias to suppress"
                placeholder="Phone (+1..., optional alias)"
                value={supPhone}
                onChange={(e) => setSupPhone(e.target.value)}
                className="h-8 w-40 text-xs"
              />
              <Input
                aria-label="Suppression reason"
                placeholder="Reason"
                value={supReason}
                onChange={(e) => setSupReason(e.target.value)}
                className="h-8 w-36 text-xs"
              />
              <Label className="text-xs">
                <Checkbox id="sup-minor" checked={supMinor} onCheckedChange={(v) => setSupMinor(v === true)} />
                Minor
              </Label>
              <Button type="submit" variant="destructive" size="sm" loading={busy === "add-sup"}>
                Suppress
              </Button>
            </form>
            <div className="overflow-x-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "hash", label: "Contact Hash" },
                  { key: "channel", label: "Channel" },
                  { key: "reason", label: "Reason" },
                  { key: "minor", label: "Age Flag" },
                  { key: "actions", label: "Action" },
                ]}
                empty={suppressions.length === 0 ? "No global suppressions recorded." : undefined}
              >
                {suppressions.map((item) => (
                  <TableRow key={item.contactHash}>
                    <DataCell className="font-mono text-xs">{item.contactHash.slice(0, 16)}</DataCell>
                    <DataCell muted>{humanize(item.sourceChannel)}</DataCell>
                    <DataCell muted>{item.reason}</DataCell>
                    <DataCell>
                      <StatusMark tone={item.isMinor ? "destructive" : "neutral"} label={item.isMinor ? "Minor blocked" : "Adult STOP"} showLabel />
                    </DataCell>
                    <DataCell>
                      {!item.isMinor ? (
                        <Button
                          variant="outline"
                          size="sm"
                          loading={busy === `unsup-${item.contactHash}`}
                          onClick={() => void handleDeleteSuppression(item.contactHash)}
                        >
                          Unsuppress
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">Permanent</span>
                      )}
                    </DataCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          </section>
        </div>
      ) : null}

      {tab === "compliance" ? (
        <div className="flex flex-col gap-5">
          <section className="flex flex-col gap-2 rounded-md border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">Fail-Closed ComplianceGate & Circuit Breakers</h2>
              <span className="text-xs text-muted-foreground">
                {`${compliance?.env ?? "local"} · ${compliance?.liveBillingEnabled ? "Live billing" : "Dry-run"}`}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {gateEntries.length > 0 ? (
                gateEntries.map(([mode, gate]) => {
                  const status = gate.status ?? gate.tier ?? (gate.allowed === false ? "RED" : "GREEN");
                  return (
                    <div
                      key={mode}
                      title={gate.reason ?? gate.reasons?.join("; ") ?? mode}
                      className="flex items-center gap-2 rounded-sm border border-border bg-background px-2.5 py-1.5 text-xs"
                    >
                      <StatusMark
                        tone={status === "RED" || gate.allowed === false ? "destructive" : status === "AMBER" ? "warn" : "ok"}
                        label={status}
                      />
                      <span className="font-medium text-foreground">{humanize(mode)}</span>
                    </div>
                  );
                })
              ) : (
                <StatusMark tone="ok" label="All default compliance gates armed (fail-closed in prod)" showLabel />
              )}
              {breakerEntries.map(([name, breaker]) => (
                <div key={name} className="flex items-center gap-2 rounded-sm border border-border bg-background px-2.5 py-1.5 text-xs">
                  <StatusMark tone={breaker.state === "open" ? "destructive" : breaker.state === "half_open" ? "warn" : "ok"} label={breaker.state ?? "closed"} />
                  <span className="font-mono text-muted-foreground">{`${name}${breaker.trips ? ` (${breaker.trips})` : ""}`}</span>
                  <Button variant="outline" size="sm" loading={busy === `breaker-${name}`} onClick={() => void handleResetBreaker(name)}>
                    Reset
                  </Button>
                </div>
              ))}
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-semibold text-foreground">Operator Audit Log</h2>
            <div className="overflow-x-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "time", label: "Timestamp" },
                  { key: "actor", label: "Actor" },
                  { key: "action", label: "Action" },
                  { key: "target", label: "Target" },
                  { key: "detail", label: "Detail" },
                ]}
                empty={auditEntries.length === 0 ? "No operator audit actions recorded yet." : undefined}
              >
                {auditEntries.map((entry) => {
                  const detailRaw = typeof entry.detail === "string" ? entry.detail : JSON.stringify(entry.detail ?? {});
                  const detailFormatted =
                    typeof entry.detail === "string"
                      ? entry.detail
                      : entry.detail && typeof entry.detail === "object"
                        ? Object.entries(entry.detail)
                            .filter(([, v]) => v !== null && v !== undefined && v !== "")
                            .map(([k, v]) => `${k}=${typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v)}`)
                            .join(" · ") || "—"
                        : "—";
                  return (
                    <TableRow key={entry.id ?? `${entry.action ?? "audit"}-${entry.createdAt ?? entry.at ?? ""}-${entry.targetId ?? ""}`}>
                      <DataCell className="font-mono text-xs" muted>
                        {(entry.createdAt ?? entry.at ?? "").slice(0, 19).replace("T", " ")}
                      </DataCell>
                      <DataCell>{entry.actor ?? "operator"}</DataCell>
                      <DataCell>{humanize(entry.action ?? "event")}</DataCell>
                      <DataCell muted>
                        {entry.targetType || entry.targetId ? `${entry.targetType ?? ""}:${entry.targetId ?? ""}` : "—"}
                      </DataCell>
                      <DataCell className="max-w-xs truncate font-mono text-xs" muted title={detailRaw}>
                        {detailFormatted}
                      </DataCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          </section>
        </div>
      ) : null}

      {tab === "intake" ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <section className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">Quality Intake Bridge</h2>
              <Button variant="primary" size="sm" onClick={() => {
                setScoreContact("");
                setScoreBio("");
                setScoreAge("");
                setScoreDialogOpen(true);
              }}>
                Score Candidate
              </Button>
            </div>
            <div className="overflow-x-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "source", label: "Platform & City" },
                  { key: "app", label: "Target App & Lane" },
                  { key: "age", label: "Age", numeric: true },
                  { key: "score", label: "Score", numeric: true },
                  { key: "status", label: "Status" },
                  { key: "actions", label: "Action" },
                ]}
                empty={intakeCandidates.length === 0 ? "No intake candidates scored yet." : undefined}
              >
                {intakeCandidates.map((cand) => {
                  const isDatingSource = datingIntakeSources.has(cand.sourcePlatform.toLowerCase());
                  const blockedForAge = minorBlocked(cand.contactHash, cand.statedAge);
                  const suppressed = blockedForAge || suppressionByHash.has(cand.contactHash) || cand.status === "suppressed";
                  const queue = `${cand.city.trim().toLowerCase()}:${cand.targetAppId}`;
                  const canPromote = cand.status === "qualified"
                    && (!isDatingSource || isAppAllowedToReadExternalProspects(cand.targetAppId))
                    && canPromoteOutOfNetworkCandidate(
                      cand.statedAge ?? 0,
                      cand.qualityScore,
                      cand.valueDelivered,
                      cand.explicitPositiveSignal,
                      !suppressed && campaigns.find(c => c.id === cand.campaignId)?.riskDial !== "lockdown",
                      s.summary?.corePressure.pausedQueues.includes(queue) ?? true,
                      cand.inviteAttempts,
                    );
                  return (
                    <TableRow key={cand.id}>
                      <DataCell>
                        <div className="font-medium text-foreground">{`${humanize(cand.sourcePlatform)} · ${cand.city.toUpperCase()}`}</div>
                        {isDatingSource ? (
                          <StatusMark tone="primary" label="Dating provenance" showLabel />
                        ) : null}
                      </DataCell>
                      <DataCell muted>
                        <div>{cand.targetAppId}</div>
                        {cand.desireLane ? <div className="text-xs">{humanize(cand.desireLane)}</div> : null}
                      </DataCell>
                      <DataCell numeric>{cand.statedAge ?? "—"}</DataCell>
                      <DataCell numeric>{cand.qualityScore}</DataCell>
                      <DataCell>
                        <StatusMark
                          tone={suppressed ? "destructive" : cand.status === "qualified" ? "ok" : "neutral"}
                          label={blockedForAge ? "Minor blocked" : suppressed ? "Suppressed" : humanize(cand.status)}
                          showLabel
                        />
                      </DataCell>
                      <DataCell>
                        {canPromote ? (
                          <Button
                            variant="outline"
                            size="sm"
                            loading={busy === `promote-${cand.id}`}
                            onClick={() => {
                              void (async () => {
                                setBusy(`promote-${cand.id}`);
                                try {
                                  await marketingStore.api.promoteIntakeCandidate(cand.id);
                                  marketingStore.pushToast("ok", "Promoted intake candidate");
                                } catch (err) {
                                  marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Promote blocked");
                                } finally {
                                  await marketingStore.loadWorkspaceData("trust");
                                  setBusy(null);
                                }
                              })();
                            }}
                          >
                            Promote
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </DataCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-semibold text-foreground">10-Platform Playbooks Health</h2>
            <div className="overflow-x-auto rounded-md border border-border bg-card">
              <DataTable
                columns={[
                  { key: "platform", label: "Platform" },
                  { key: "sent", label: "Sent", numeric: true },
                  { key: "reply", label: "Reply %", numeric: true },
                  { key: "stop", label: "STOP %", numeric: true },
                  { key: "health", label: "Status" },
                ]}
                empty={playbookHealth.length === 0 ? "No platform playbook health reported." : undefined}
              >
                {playbookHealth.map((pb) => {
                  const ok = pb.healthy !== false && !pb.breakerOpen && pb.status !== "paused";
                  return (
                    <TableRow key={pb.platform}>
                      <DataCell>{humanize(pb.platform)}</DataCell>
                      <DataCell numeric>{pb.totalInteractions ?? pb.sent ?? 0}</DataCell>
                      <DataCell numeric>{formatPct(pb.replyRate ?? 0)}</DataCell>
                      <DataCell numeric>{formatPct(pb.stopRate ?? 0)}</DataCell>
                      <DataCell>
                        <StatusMark
                          tone={pb.breakerOpen ? "destructive" : ok ? "ok" : "warn"}
                          label={pb.breakerOpen ? "Breaker open" : humanize(pb.status ?? (ok ? "healthy" : "degraded"))}
                          showLabel
                        />
                      </DataCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          </section>
        </div>
      ) : null}

      <Dialog open={taskDialogOpen} onOpenChange={setTaskDialogOpen}>
        <DialogContent>
          <DialogTitle>{editingTask ? `Edit Task: ${editingTask.title}` : "Create Crowdsourcing Task"}</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleSaveTask(e)}>
            <div className="flex flex-col gap-1">
              <Label htmlFor="t-title" className="text-xs">Title</Label>
              <Input id="t-title" placeholder="SoHo Street Flier Shift" value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Task Kind</Label>
                <Select aria-label="Task kind" value={taskKind} onValueChange={setTaskKind} className="h-8 text-xs">
                  {taskKinds.map((k) => <SelectItem key={k} value={k}>{humanize(k)}</SelectItem>)}
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Vendor Channel</Label>
                <Select aria-label="Vendor channel" value={taskVendor} onValueChange={setTaskVendor} className="h-8 text-xs">
                  {vendorChannels.map((v) => <SelectItem key={v} value={v}>{humanize(v)}</SelectItem>)}
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Payout Rail</Label>
                <Select aria-label="Payout rail" value={taskRail} onValueChange={setTaskRail} className="h-8 text-xs">
                  {payoutRails.map((r) => <SelectItem key={r} value={r}>{humanize(r)}</SelectItem>)}
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="t-amt" className="text-xs">Budget ($)</Label>
                <Input id="t-amt" type="number" min="0" step="0.01" value={taskAmountUsd} onChange={(e) => setTaskAmountUsd(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Hire / Assign Partner</Label>
                <Select aria-label="Assignee" value={taskAssigneeId} onValueChange={setTaskAssigneeId} className="h-8 text-xs">
                  <SelectItem value="unassigned">Unassigned</SelectItem>
                  {humans.map((h) => <SelectItem key={h.id} value={h.id}>{`${h.displayLabel} (${h.role})`}</SelectItem>)}
                </Select>
              </div>
              {editingTask ? (
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Status</Label>
                  <Select aria-label="Task status" value={taskStatus} onValueChange={setTaskStatus} className="h-8 text-xs">
                    {taskStatuses.map((st) => <SelectItem key={st} value={st}>{humanize(st)}</SelectItem>)}
                  </Select>
                </div>
              ) : null}
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="t-brief" className="text-xs">Brief</Label>
              <Textarea id="t-brief" value={taskBrief} onChange={(e) => setTaskBrief(e.target.value)} />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setTaskDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "save-task"}>Save Task</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={packetDialogOpen} onOpenChange={setPacketDialogOpen}>
        <DialogContent>
          <DialogTitle>Generate Compliant Hiring Packet</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleBuildPacket(e)}>
            <div className="grid grid-cols-3 gap-2">
              <Select aria-label="Hiring role" value={packetRole} onValueChange={setPacketRole} className="h-8 text-xs">
                <SelectItem value="street_fliering">Street Fliering</SelectItem>
                <SelectItem value="event_activation">Event Activation</SelectItem>
                <SelectItem value="creator_video">Creator Video</SelectItem>
                <SelectItem value="agency_booking">Agency Booking</SelectItem>
                <SelectItem value="rentahuman_courier">RentAHuman Courier</SelectItem>
              </Select>
              <Input aria-label="Neighborhood" placeholder="SoHo" value={packetNeighborhood} onChange={(e) => setPacketNeighborhood(e.target.value)} className="h-8 text-xs" />
              <Input aria-label="Budget USD" type="number" min="50" value={packetBudgetUsd} onChange={(e) => setPacketBudgetUsd(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="flex justify-end">
              <Button type="submit" variant="primary" size="sm" loading={busy === "hiring-packet"}>Generate Packet</Button>
            </div>
          </form>
          {packetData ? (() => {
            const clTitle = packetData.craigslistPost?.title ?? packetData.craigslistTitle;
            const clBody = packetData.craigslistPost?.body ?? packetData.craigslistBody;
            const clickwrapLinks = extractOpsClickwrapUrls(
              [clBody, packetData.creatorBrief?.body, packetData.agencyRfpEmail?.body].filter(Boolean).join("\n"),
            );
            return (
              <div className="flex max-h-80 flex-col gap-2.5 overflow-y-auto text-xs">
                {clickwrapLinks.length > 0 ? (
                  <div className="flex flex-col gap-1 rounded-sm border border-border bg-muted/40 p-2">
                    <div className="font-semibold text-foreground">Ops Clickwrap & Proof URLs</div>
                    {clickwrapLinks.map((url) => (
                      <a key={url} href={url} target="_blank" rel="noreferrer" className="break-all font-mono text-primary underline">
                        {url}
                      </a>
                    ))}
                  </div>
                ) : null}
                {clTitle || clBody ? (
                  <div className="flex flex-col gap-1">
                    {clTitle ? <div className="font-semibold text-foreground">{clTitle}</div> : null}
                    {packetData.craigslistPost?.filterToken ? (
                      <div className="font-mono text-muted-foreground">{`Filter token: ${packetData.craigslistPost.filterToken}`}</div>
                    ) : null}
                    {clBody ? (
                      <pre className="rounded-sm border border-border bg-muted/40 p-2 font-mono whitespace-pre-wrap text-foreground">
                        {clBody}
                      </pre>
                    ) : null}
                  </div>
                ) : null}
                {packetData.creatorBrief?.body ? (
                  <div className="flex flex-col gap-1">
                    <div className="font-semibold text-foreground">
                      {`Creator Brief${packetData.creatorBrief.subject ? `: ${packetData.creatorBrief.subject}` : ""}`}
                    </div>
                    <pre className="rounded-sm border border-border bg-muted/40 p-2 font-mono whitespace-pre-wrap text-foreground">
                      {packetData.creatorBrief.body}
                    </pre>
                  </div>
                ) : null}
                {packetData.agencyRfpEmail?.body ? (
                  <div className="flex flex-col gap-1">
                    <div className="font-semibold text-foreground">
                      {`Agency RFP${packetData.agencyRfpEmail.subject ? `: ${packetData.agencyRfpEmail.subject}` : ""}`}
                    </div>
                    <pre className="rounded-sm border border-border bg-muted/40 p-2 font-mono whitespace-pre-wrap text-foreground">
                      {packetData.agencyRfpEmail.body}
                    </pre>
                  </div>
                ) : null}
                {packetData.compliance ? (
                  <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                    <StatusMark tone="ok" label={`${packetData.compliance.adultAgeFloor ?? 18}+ only`} showLabel />
                    {packetData.compliance.ftcDisclosureRequired ? <StatusMark tone="ok" label="FTC #Ad" showLabel /> : null}
                    {packetData.compliance.nyll191dClickwrapIncluded ? <StatusMark tone="ok" label="NYLL 191-d clickwrap" showLabel /> : null}
                  </div>
                ) : null}
              </div>
            );
          })() : null}
        </DialogContent>
      </Dialog>

      <Dialog open={proofDialogOpen} onOpenChange={setProofDialogOpen}>
        <DialogContent>
          <DialogTitle>Submit Task Proof</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleSubmitProof(e)}>
            <div className="grid grid-cols-2 gap-2">
              <Select aria-label="Task" placeholder="Select task" value={selectedProofTask?.id ?? ""} onValueChange={(id) => resetProof(taskById.get(id) ?? null)} className="h-8 text-xs">
                {proofTasks.map((t) => <SelectItem key={t.id} value={t.id}>{t.title}</SelectItem>)}
              </Select>
              <Select aria-label="Proof kind" value={proofKind} disabled={!selectedProofTask || selectedProofTask.taskKind === "creator_video"} onValueChange={kind => resetProof(proofTarget, kind)} className="h-8 text-xs">
                {proofKinds.map((pk) => <SelectItem key={pk} value={pk}>{humanize(pk)}</SelectItem>)}
              </Select>
            </div>
            <p className="text-xs text-muted-foreground">Enter verified signups or confirm the completed shift. Submitting proof does not pay the worker.</p>
            <Input type="url" required aria-label="Evidence HTTPS URL" placeholder="https://example.com/proof.jpg" value={proofUrl} onChange={(e) => setProofUrl(e.target.value)} className="h-8 text-xs" />
            <div className="grid grid-cols-2 gap-2">
              <Label className="flex flex-col items-start gap-1 text-xs">QR scans count
                <Input aria-label="QR scans count" type="number" min="0" max="1000000" placeholder="QR scans" value={proofScans} onChange={(e) => setProofScans(e.target.value)} className="h-8 text-xs" />
              </Label>
              <Label className="flex flex-col items-start gap-1 text-xs">Verified signups
                <Input aria-label="Verified signups" type="number" min="0" max="1000000" placeholder="Verified 18+" value={proofSignups} onChange={(e) => setProofSignups(e.target.value)} className="h-8 text-xs" />
              </Label>
            </div>
            <div className="flex flex-wrap gap-3">
              <Label className="text-xs"><Checkbox checked={proofShiftDone} onCheckedChange={(v) => setProofShiftDone(v === true)} />Completed shift</Label>
              <Label className="text-xs"><Checkbox checked={proofFtc} onCheckedChange={(v) => setProofFtc(v === true)} />FTC #Ad</Label>
              <Label className="text-xs"><Checkbox checked={proofGeo} onCheckedChange={(v) => setProofGeo(v === true)} />Geo/Time Valid</Label>
              {proofKind === "creator_video" ? <Label className="text-xs"><Checkbox checked={proofRelease} onCheckedChange={(v) => setProofRelease(v === true)} />Likeness Release</Label> : null}
            </div>
            {proofKind === "creator_video" ? (
              <div className="flex flex-col gap-2 rounded-sm border border-border bg-muted/30 p-2.5">
                <div className="text-xs font-semibold text-foreground">Structured Creator Disclosure (Triple-FTC)</div>
                <div className="flex flex-wrap gap-3">
                  <Label className="text-xs">
                    <Checkbox checked={proofNativeCommercial} onCheckedChange={(v) => setProofNativeCommercial(v === true)} />
                    Native Commercial Toggle
                  </Label>
                  <Label className="text-xs">
                    <Checkbox checked={proofVisualAdTag} onCheckedChange={(v) => setProofVisualAdTag(v === true)} />
                    Visual #Ad Overlay
                  </Label>
                  <Label className="text-xs">
                    <Checkbox checked={proofSpokenDisclosure} onCheckedChange={(v) => setProofSpokenDisclosure(v === true)} />
                    Spoken Disclosure
                  </Label>
                </div>
                <Input
                  aria-label="Creator caption or transcript"
                  placeholder="#Ad Paid partnership with The Network"
                  value={proofCaptionText}
                  onChange={(e) => setProofCaptionText(e.target.value)}
                  className="h-8 text-xs"
                />
              </div>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setProofDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" disabled={!proofReady || !!busy} loading={busy === "submit-proof"}>Submit Proof</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={humanDialogOpen} onOpenChange={setHumanDialogOpen}>
        <DialogContent>
          <DialogTitle>Register Human Partner</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleCreateHuman(e)}>
            <Input aria-label="Display name" placeholder="Alex Rivera" value={humanName} onChange={(e) => setHumanName(e.target.value)} className="h-8 text-xs" />
            <div className="grid grid-cols-2 gap-2">
              <Input aria-label="Contact email" placeholder="alex@example.com" value={humanEmail} onChange={(e) => setHumanEmail(e.target.value)} className="h-8 text-xs" />
              <Input aria-label="Phone E.164 (optional)" placeholder="+12125550199" value={humanPhone} onChange={(e) => setHumanPhone(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <Select aria-label="Partner role" value={humanRole} onValueChange={setHumanRole} className="h-8 text-xs">
                {humanRoles.map((r) => <SelectItem key={r} value={r}>{humanize(r)}</SelectItem>)}
              </Select>
              <Select aria-label="Channel" value={humanChannel} onValueChange={setHumanChannel} className="h-8 text-xs">
                {humanChannels.map((ch) => <SelectItem key={ch} value={ch}>{humanize(ch)}</SelectItem>)}
              </Select>
              <Input aria-label="Verified age" required={humanRole === "street_worker" || humanRole === "creator"} type="number" min="18" max="120" placeholder="Age (18+)" value={humanAge} onChange={(e) => setHumanAge(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setHumanDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "create-human"}>Register</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={scoreDialogOpen} onOpenChange={setScoreDialogOpen}>
        <DialogContent>
          <DialogTitle>Score Quality Intake Candidate</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleScoreIntake(e)}>
            <div className="grid grid-cols-3 gap-2">
              <Select aria-label="Source platform" value={scorePlatform} onValueChange={setScorePlatform} className="h-8 text-xs">
                {intakePlatforms.map((pl) => <SelectItem key={pl} value={pl}>{humanize(pl)}</SelectItem>)}
              </Select>
              <Select aria-label="Target app" value={scoreAppId} onValueChange={setScoreAppId} className="h-8 text-xs">
                {intakeApps.map((app) => <SelectItem key={app} value={app}>{app}</SelectItem>)}
              </Select>
              <Input aria-label="Stated age" type="number" min="0" max="120" placeholder="Age" value={scoreAge} onChange={(e) => setScoreAge(e.target.value)} className="h-8 text-xs" />
            </div>
            <Input
              aria-label="Contact identifier"
              placeholder="Email, phone, or handle"
              value={scoreContact}
              onChange={(e) => setScoreContact(e.target.value)}
              className="h-8 text-xs"
            />
            <Textarea
              aria-label="Candidate bio or reply text"
              placeholder="Paste public bio or reply text (checked for 18+ age, dating provenance, and intake quality)..."
              value={scoreBio}
              onChange={(e) => setScoreBio(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setScoreDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "score-intake"}>Score Candidate</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <FieldOperatorTools />

      <Dialog open={screenHumanTarget !== null} onOpenChange={(open) => !open && setScreenHumanTarget(null)}>
        <DialogContent>
          <DialogTitle>{screenHumanTarget ? `Screen Applicant: ${screenHumanTarget.displayLabel}` : "Screen Applicant"}</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleScreenHuman(e)}>
            <Textarea
              aria-label="Applicant reply text"
              placeholder="Paste applicant reply text (checked for filter token, age, opt-out)..."
              value={screenReplyText}
              onChange={(e) => setScreenReplyText(e.target.value)}
            />
            <Input aria-label="Stated age" type="number" min="0" max="120" value={screenStatedAge} onChange={(e) => setScreenStatedAge(e.target.value)} className="h-8 text-xs" />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setScreenHumanTarget(null)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "screen-human"}>Run Screening</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
